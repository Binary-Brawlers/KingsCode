//! Durable assignment scheduling. Each transition reloads the assignment under its own lock.
use crate::{
    DaemonState,
    automation_hub::HubEvent,
    bot_rpc,
    bot_runner::{self, BotRunRequest, Checkpoint},
};
use kingscode_core::{
    NewBotAssignment, NewBotAssignmentArtifact, NewBotAssignmentStep, NewBotMessage,
};
use kingscode_protocol::{
    Bot, BotArtifactKind, BotAssignment, BotAssignmentArtifact, BotAssignmentArtifactInput,
    BotAssignmentCancelInput, BotAssignmentCreateInput, BotAssignmentMode as Mode,
    BotAssignmentReadArtifactResult, BotAssignmentRetryStepInput, BotAssignmentStatus as Status,
    BotAssignmentSteerInput, BotAssignmentStep as Step, BotAssignmentStepStatus as Phase,
    BotDeliveryState, BotMessageKind, BotResultsTo, BotRun, BotRunStatus, BotRunsIn, RpcError,
};
use std::{collections::BTreeMap, fmt::Write, sync::Arc};

macro_rules! attempt {
    ($expr:expr) => {
        match $expr {
            Ok(v) => v,
            Err(e) => return Err(e.to_string()),
        }
    };
}
mod artifacts;
pub(crate) use artifacts::{
    ArtifactScope, display_path, ensure_assignment_workspace, prepare_artifact,
    read_artifact_preview,
};

fn changed(state: &DaemonState) {
    state
        .automation_hub
        .publish(HubEvent::BotAssignmentsChanged)
}

async fn knight(state: &Arc<DaemonState>, id: &str, project: Option<&str>) -> Result<Bot, String> {
    let b = attempt!(bot_rpc::get_bot(state, id).await.map_err(|e| e.message));
    if b.paused || project.is_some_and(|p| !bot_rpc::works_in(&b, p)) {
        return Err(format!(
            "{} is paused or not assigned to this project",
            b.name
        ));
    }
    Ok(b)
}

pub(crate) fn visible(a: &BotAssignmentArtifact, bot: &Bot, project: Option<&str>) -> bool {
    a.intended_for_bot_id
        .as_ref()
        .is_none_or(|id| id == &bot.id)
        && (a.path.is_none() || project.is_none_or(|id| bot_rpc::works_in(bot, id)))
}

async fn report(state: &DaemonState, s: &Step) -> String {
    if let Some(run) = &s.run_id
        && let Ok(Some(text)) = state.store.bot_run_report(run).await
        && !text.trim().is_empty()
    {
        return text;
    }
    match s.report_summary.clone().or_else(|| s.error.clone()) {
        Some(v) => v,
        None => String::new(),
    }
}

async fn build_step_prompt(
    state: &Arc<DaemonState>,
    a: &BotAssignment,
    s: &Step,
    bot: &Bot,
) -> String {
    let mut prompt = format!(
        "<kingscode-assignment>\nID: {}\nTitle: {}\nMode: {:?}\nStep {}: {}\nLead Knight: {}\nAcceptance criteria: {}\nStep criteria: {}\nTeam roster:\n",
        a.id,
        a.title,
        a.mode,
        s.seq,
        match s.role_label.as_deref() {
            Some(v) => v,
            None => &bot.name,
        },
        match a.lead_bot_name.as_deref() {
            Some(v) => v,
            None => "none",
        },
        a.acceptance_criteria.as_deref().map_or("", |v| v),
        s.acceptance_criteria.as_deref().map_or("", |v| v)
    );
    for member in &a.steps {
        let _ = writeln!(
            prompt,
            "- {} (@{}) {}",
            member.bot_name,
            member.bot_slug,
            member.role_label.as_deref().map_or("", |v| v)
        );
    }
    let is_lead = a.mode == Mode::Lead && a.lead_bot_id.as_deref() == Some(bot.id.as_str());
    if is_lead {
        let home_root = crate::bot_home::bots_root(state.store.data_dir());
        if let Ok(all_bots) = state.store.list_bots(&home_root).await {
            let mut available = Vec::new();
            let mut paused = Vec::new();
            for candidate in all_bots {
                if candidate.id == bot.id {
                    continue;
                }
                let allowed = a
                    .project_id
                    .as_deref()
                    .is_none_or(|p| bot_rpc::works_in(&candidate, p));
                if !allowed {
                    continue;
                }
                if candidate.paused {
                    paused.push(candidate);
                } else {
                    let active_run = state
                        .store
                        .latest_active_run_for_bot(&candidate.id)
                        .await
                        .ok()
                        .flatten();
                    let status = if active_run.is_some() {
                        "working"
                    } else {
                        "idle"
                    };
                    available.push((candidate, status));
                }
            }
            prompt.push_str("\nAvailable Knights for this project:\n");
            if available.is_empty() {
                prompt.push_str(
                    "- (No other active Knights are available for this project; you may propose creating a specialist with `bot_propose_knight`, ask to unpause a paused Knight with `bot_request_unpause`, or do the work yourself.)\n",
                );
            } else {
                for (peer, status) in &available {
                    let _ = writeln!(
                        prompt,
                        "- @{} — {} ({}) [{status}]",
                        peer.slug, peer.name, peer.purpose
                    );
                }
            }
            if !paused.is_empty() {
                prompt.push_str("\nPaused Knights (can request unpause via `bot_request_unpause`):\n");
                for peer in &paused {
                    let _ = writeln!(
                        prompt,
                        "- @{} — {} ({}) [paused]",
                        peer.slug, peer.name, peer.purpose
                    );
                }
            }
        }
    }
    if let Ok(dir) = ensure_assignment_workspace(state, &a.id).await {
        let _ = writeln!(prompt, "Shared workspace: {}", display_path(&dir));
    }
    let _ = writeln!(prompt, "</kingscode-assignment>");
    if is_lead {
        prompt.push_str(
            "\n<kingscode-lead-protocol>\n\
             - You may delegate to any eligible Knight listed under \"Available Knights for this project\" (not just those initially tagged) when the brief calls for relevant specialists.\n\
             - `bot_assign_step` starts a Knight asynchronously and does not block.\n\
             - To stage downstream work (such as an independent reviewer or QA waiting on workers), either pass `depends_on: [stepId, ...]` when calling `bot_assign_step` (KingsCode holds that step until all upstream steps finish and attaches their reports), or dispatch Wave 1 and end your turn so KingsCode wakes you in this thread with Wave 1's reports before you dispatch Wave 2.\n\
             - After dispatching a parallel wave, end your turn promptly instead of doing long blocking work yourself, so KingsCode wakes you cleanly in this same thread when all steps finish.\n\
             - Pass `worktree: true` on `bot_assign_step` when delegating parallel code edits so teammates do not overwrite each other's files.\n\
             - Instruct delegated Knights to save large outputs, reports, or screenshots in the shared workspace and register them with `bot_artifact_attach`.\n\
             </kingscode-lead-protocol>\n",
        );
    }
    let _ = writeln!(prompt, "\n## Task Instructions\n{}", s.instructions);
    if s.instructions != a.brief {
        let _ = writeln!(prompt, "\nOriginal brief:\n{}", a.brief);
    }
    prompt.push_str("\n<kingscode-artifacts>\n");
    for file in a
        .artifacts
        .iter()
        .filter(|f| visible(f, bot, a.project_id.as_deref()))
    {
        let hash = file
            .sha256
            .as_deref()
            .and_then(|v| v.get(..12))
            .map_or_else(String::new, |v| format!(" [sha256:{v}]"));
        let _ = writeln!(
            prompt,
            "[v{}] {} ({}) — {}{} — by {} — {}",
            file.version,
            file.title,
            format!("{:?}", file.kind).to_lowercase(),
            file.path
                .as_deref()
                .or(file.url.as_deref())
                .map_or("", |v| v),
            hash,
            match file.produced_by_bot_name.as_deref() {
                Some(v) => v,
                None => "owner",
            },
            file.note.as_deref().map_or("", |v| v)
        );
    }
    prompt.push_str("</kingscode-artifacts>\nWrite shared drafts, specs, logs, or screenshots to the shared workspace when available. Use bot_artifact_attach to register deliverables, bot_assign_step for delegation and bot_item_add only for owner approval or a blocker.\n");
    let reuses_lead_thread = a.lead_bot_id.as_deref() == Some(bot.id.as_str())
        && a.lead_thread_id.is_some()
        && a.steps
            .iter()
            .any(|p| p.id != s.id && p.bot_id == bot.id && p.status == Phase::Done);
    let last_done_lead_seq = if reuses_lead_thread {
        match a
            .steps
            .iter()
            .filter(|p| p.id != s.id && p.bot_id == bot.id && p.status == Phase::Done)
            .map(|p| p.seq)
            .max()
        {
            Some(seq) => seq,
            None => 0,
        }
    } else {
        0
    };
    let deps = effective_deps(s);
    let reports: Vec<&Step> = if !deps.is_empty() && !reuses_lead_thread {
        a.steps
            .iter()
            .filter(|p| {
                matches!(p.status, Phase::Done | Phase::Failed)
                    && deps.iter().any(|id| id == &p.id)
            })
            .collect()
    } else if reuses_lead_thread {
        a.steps
            .iter()
            .filter(|p| {
                matches!(p.status, Phase::Done | Phase::Failed) && p.seq > last_done_lead_seq
            })
            .collect()
    } else {
        a.steps
            .iter()
            .filter(|p| matches!(p.status, Phase::Done | Phase::Failed))
            .collect()
    };
    for prev in reports {
        let home = match bot_rpc::get_bot(state, &prev.bot_id).await {
            Ok(b) => b.home_path,
            Err(_) => String::new(),
        };
        let worktree_note = if prev.use_worktree
            && let Some(tid) = prev.thread_id.as_deref()
            && let Ok(thread) = state.store.get_thread(tid).await
        {
            match (thread.worktree_path.as_deref(), thread.branch.as_deref()) {
                (Some(path), Some(branch)) => {
                    format!(" [worktree: {path}, branch: {branch}]")
                }
                (Some(path), None) => format!(" [worktree: {path}]"),
                (None, Some(branch)) => format!(" [branch: {branch}]"),
                (None, None) => String::new(),
            }
        } else {
            String::new()
        };
        let role = match prev.role_label.as_deref() {
            Some(role) => role,
            None => "teammate",
        };
        let status_label = match prev.status {
            Phase::Done => "done",
            Phase::Failed => "failed",
            Phase::Cancelled => "cancelled",
            _ => "other",
        };
        let label = format!(
            "Step #{} — {} ({role}, {status_label}){worktree_note}",
            prev.seq, prev.bot_name
        );
        prompt.push_str(&crate::bot_preamble::finished_report(
            &label,
            &home,
            &report(state, prev).await,
        ));
    }
    prompt
}

pub(crate) fn effective_deps(s: &Step) -> Vec<String> {
    if !s.depends_on_step_ids.is_empty() {
        return s.depends_on_step_ids.clone();
    }
    s.depends_on_step_id.clone().into_iter().collect()
}

async fn resolve_bot_model_override(
    state: &Arc<DaemonState>,
    a: &BotAssignment,
    bot_id: &str,
) -> Option<kingscode_protocol::TaskModelSelection> {
    if let Some(found) = a
        .model_overrides
        .as_ref()
        .and_then(|map| map.get(bot_id))
        .cloned()
    {
        return Some(found);
    }
    for prev in a.steps.iter().rev().filter(|s| s.bot_id == bot_id) {
        if let Ok(Some(sel)) = state.store.get_step_model_override(&prev.id).await {
            return Some(sel);
        }
    }
    None
}

pub(crate) async fn start_step(
    state: &Arc<DaemonState>,
    id: &str,
    step_id: &str,
    from: Option<String>,
    depth: i64,
) -> Result<BotRun, String> {
    let result = admit_step(state, id, step_id, from, depth).await;
    if let Err(e) = &result
        && !state
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
    {
        attempt!(
            state
                .store
                .fail_unstarted_assignment_step(id, step_id, e)
                .await
        );
        attempt!(
            state
                .store
                .fail_pending_dependent_steps(id, "Previous step did not finish.")
                .await
        );
        changed(state);
        advance_later(state, id);
    }
    result
}

/// No run exists to move an assignment on when a step could not start. This waits for the
/// assignment's lock, which whoever tried to start the step still holds.
fn advance_later(state: &Arc<DaemonState>, id: &str) {
    let state = Arc::clone(state);
    let id = id.to_owned();
    tokio::spawn(async move {
        if let Err(e) = advance_assignment(&state, &id).await {
            tracing::warn!("Cannot advance assignment {id}: {e}");
        }
    });
}

async fn admit_step(
    state: &Arc<DaemonState>,
    id: &str,
    step_id: &str,
    from: Option<String>,
    depth: i64,
) -> Result<BotRun, String> {
    let a = attempt!(state.store.get_bot_assignment(id).await);
    let Some(s) = a
        .steps
        .iter()
        .find(|s| s.id == step_id && s.status == Phase::Pending)
    else {
        return Err("Step is no longer pending".into());
    };
    let bot = attempt!(knight(state, &s.bot_id, a.project_id.as_deref()).await);
    let project_context = if let Some(p) = &a.project_id {
        let project = attempt!(state.store.get_project(p).await);
        Some((project.name, project.root_path))
    } else {
        None
    };
    let available = |tid: &str| {
        !a.steps.iter().any(|p| {
            p.id != s.id
                && matches!(p.status, Phase::Running | Phase::NeedsYou)
                && p.thread_id.as_deref() == Some(tid)
        })
    };
    let target_thread_id = if s.use_worktree {
        a.steps
            .iter()
            .rev()
            .filter(|p| {
                p.seq < s.seq
                    && p.bot_id == s.bot_id
                    && p.use_worktree
                    && !matches!(p.status, Phase::Running | Phase::NeedsYou)
            })
            .filter_map(|p| p.thread_id.as_deref())
            .find(|tid| available(tid))
            .map(str::to_owned)
    } else {
        a.lead_thread_id
            .as_deref()
            .filter(|tid| a.lead_bot_id.as_ref() == Some(&s.bot_id) && available(tid))
            .or_else(|| {
                a.steps
                    .iter()
                    .rev()
                    .filter(|p| {
                        p.seq < s.seq
                            && p.bot_id == s.bot_id
                            && !matches!(p.status, Phase::Running | Phase::NeedsYou)
                    })
                    .filter_map(|p| p.thread_id.as_deref())
                    .find(|tid| available(tid))
            })
            .map(str::to_owned)
    };
    // In a new project chat the first Knight hosts the rest of the team.
    let source = a.source_thread_id.as_deref().or_else(|| {
        a.steps
            .first()
            .filter(|first| first.bot_id != s.bot_id && a.project_id.is_some())
            .and_then(|first| first.thread_id.as_deref())
    });
    let mut place = bot_rpc::run_place(
        state,
        source,
        a.project_id.as_deref(),
        project_context.as_ref(),
    )
    .await;
    if s.use_worktree
        && let Some(ref mut p) = place
        && p.folder.is_some()
    {
        p.use_worktree = true;
        if let Some(src_tid) = source
            && let Ok(src_thread) = state.store.get_thread(src_tid).await
        {
            p.base_ref = src_thread.branch.or(src_thread.base_ref);
        }
    }
    if let Some(place) = &place
        && !bot_rpc::works_at(state, &bot, place).await
    {
        return Err("Knight cannot work in this project".into());
    }
    let step_override = match attempt!(state.store.get_step_model_override(step_id).await) {
        Some(sel) => Some(sel),
        None => a
            .model_overrides
            .as_ref()
            .and_then(|m| m.get(&s.bot_id))
            .cloned(),
    };
    let request = BotRunRequest {
        place,
        asked: Some(a.brief.clone()),
        target_thread_id,
        assignment_id: Some(id.into()),
        assignment_step_id: Some(step_id.into()),
        bot_id: s.bot_id.clone(),
        prompt: build_step_prompt(state, &a, s, &bot).await,
        runs_in: BotRunsIn::NewChat,
        results_to: BotResultsTo::Chat,
        automation_id: None,
        event: None,
        subject: Some(a.title.clone()),
        summoned_by_bot_id: from,
        collab_depth: depth,
        project_context,
        model_override: step_override,
    };
    // The store links the step in the same transaction that inserts the checkpoint.
    let run = attempt!(
        Box::pin(bot_runner::admit_with_options(
            state,
            Checkpoint {
                request,
                project: a.project_id.clone(),
                remaining: vec![],
                reports: String::new(),
            },
            None,
            true,
        ))
        .await
    );
    warm_next(state, &a, s);
    Ok(run)
}

fn warm_next(state: &Arc<DaemonState>, a: &BotAssignment, s: &Step) {
    if state
        .shutting_down
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return;
    }
    let (target, step) = if let Some(next) = a.steps.iter().find(|p| {
        p.status == Phase::Pending && effective_deps(p).iter().any(|dep| dep == &s.id)
    }) {
        (&next.bot_id, Some(next.id.clone()))
    } else if a.auto_resume_lead
        && let Some(lead) = &a.lead_bot_id
        && lead != &s.bot_id
        && !a.steps.iter().any(|p| {
            p.id != s.id && matches!(p.status, Phase::Pending | Phase::Running | Phase::Queued)
        })
    {
        (lead, None)
    } else {
        return;
    };
    let thread = a
        .lead_thread_id
        .clone()
        .filter(|_| a.lead_bot_id.as_ref() == Some(target));
    let target = target.clone();
    let project = a.project_id.clone();
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let Ok(bot) = bot_rpc::get_bot(&state, &target).await else {
            return;
        };
        if bot.paused {
            return;
        }
        let selection = match step {
            Some(id) => match state.store.get_step_model_override(&id).await {
                Ok(Some(selection)) => selection,
                Ok(None) => bot.model_selection,
                Err(_) => return,
            },
            None => bot.model_selection,
        };
        let agent_id = selection.resolved_agent_id();
        if agent_id.trim().is_empty() {
            return;
        }
        if let Some(tid) = thread {
            state
                .agent_manager
                .warm_thread(&tid, selection.model, Some(agent_id))
                .await;
        } else {
            state
                .agent_manager
                .warm_agent(&agent_id, project.as_deref())
                .await;
        }
    });
}

pub(crate) async fn create_and_start_assignment(
    state: &Arc<DaemonState>,
    input: BotAssignmentCreateInput,
) -> Result<BotAssignment, String> {
    let mut steps = Vec::new();
    let mut model_overrides = match input.model_overrides {
        Some(map) => map,
        None => BTreeMap::new(),
    };
    if input.brief.trim().is_empty() || input.steps.len() > 24 {
        return Err("Provide a brief and up to 24 steps".into());
    }
    if let Some(id) = &input.lead_bot_id {
        attempt!(knight(state, id, input.project_id.as_deref()).await);
        // Nothing would ever start the other steps: in this mode the lead hands out the work.
        if input.mode == Mode::Lead
            && (input.steps.len() > 1 || input.steps.iter().any(|s| &s.bot_id != id))
        {
            return Err("In lead mode only the lead Knight starts. It assigns the rest.".into());
        }
        if input.mode == Mode::Lead && input.steps.is_empty() {
            steps.push(NewBotAssignmentStep {
                bot_id: id.clone(),
                instructions: input.brief.clone(),
                model_override: model_overrides.get(id).cloned(),
                ..Default::default()
            });
        }
    } else if input.mode == Mode::Lead {
        return Err("Choose a lead Knight".into());
    }
    if let Some(p) = &input.project_id {
        attempt!(state.store.get_project(p).await);
    }
    for s in input.steps {
        attempt!(knight(state, &s.bot_id, input.project_id.as_deref()).await);
        if let Some(ref ov) = s.model_override {
            model_overrides.entry(s.bot_id.clone()).or_insert_with(|| ov.clone());
        }
        steps.push(NewBotAssignmentStep {
            bot_id: s.bot_id,
            role_label: s.role_label,
            instructions: match s.instructions {
                Some(v) => v,
                None => input.brief.clone(),
            },
            acceptance_criteria: s.acceptance_criteria,
            depends_on_step_ids: s.depends_on_step_ids,
            use_worktree: matches!(s.use_worktree, Some(true)),
            model_override: s.model_override,
            ..Default::default()
        });
    }
    if steps.is_empty() {
        return Err("Choose at least one Knight".into());
    }
    let assignment_id = uuid::Uuid::new_v4().to_string();
    let mut artifacts = vec![];
    for f in input.artifacts {
        artifacts.push(attempt!(
            prepare_artifact(
                state,
                ArtifactScope {
                    assignment_id: &assignment_id,
                    step_id: None,
                    project: input.project_id.as_deref(),
                    producer: None,
                    run: None,
                    extra_root: None,
                },
                f
            )
            .await
        ));
    }
    let a = attempt!(
        state
            .store
            .create_bot_assignment(NewBotAssignment {
                id: Some(assignment_id),
                title: match input.title {
                    Some(v) => v,
                    None => input.brief.trim().chars().take(120).collect(),
                },
                brief: input.brief,
                acceptance_criteria: input.acceptance_criteria,
                mode: input.mode,
                auto_resume_lead: match input.auto_resume_lead {
                    Some(v) => v,
                    None => input.lead_bot_id.is_some(),
                },
                lead_bot_id: input.lead_bot_id,
                lead_thread_id: None,
                project_id: input.project_id,
                source_thread_id: input.source_thread_id,
                source_scope_key: input.source_scope_key,
                model_overrides: (!model_overrides.is_empty()).then_some(model_overrides),
                steps,
                artifacts
            })
            .await
    );
    let _guard = state
        .request_locks
        .lock(&format!("bot-assignment:{}", a.id))
        .await;
    for s in &a.steps {
        if a.mode == Mode::Parallel && !effective_deps(s).is_empty() {
            continue;
        }
        if let Err(e) = Box::pin(start_step(state, &a.id, &s.id, None, 0)).await {
            tracing::warn!("Assignment {} could not start step {}: {e}", a.id, s.id);
        }
        if a.mode != Mode::Parallel {
            break;
        }
    }
    changed(state);
    state
        .store
        .get_bot_assignment(&a.id)
        .await
        .map_err(|e| e.to_string())
}

pub(crate) async fn on_run_finished(
    state: &Arc<DaemonState>,
    run: &BotRun,
    status: BotRunStatus,
    summary: Option<&str>,
    error: Option<&str>,
) {
    let Some(id) = &run.assignment_id else { return };
    let Ok(Some(step)) = state.store.get_bot_assignment_step_by_run(&run.id).await else {
        return;
    };
    let text = report(state, &step).await;
    let body: String = if text.is_empty() {
        summary.map_or("", |v| v)
    } else {
        &text
    }
    .chars()
    .take(2000)
    .collect();
    if matches!(status, BotRunStatus::Done | BotRunStatus::Quiet)
        && matches!(
            state
                .store
                .has_open_needs_you_item_for_step(&step.id)
                .await,
            Ok(true)
        )
    {
        if let Err(e) = state
            .store
            .pause_bot_assignment_step_needs_you(&run.id, Some(&body))
            .await
        {
            tracing::warn!("Step pause failed: {e}");
        }
        changed(state);
        state.automation_hub.publish(HubEvent::BotMessagesChanged);
        return;
    }
    if let Err(e) = state
        .store
        .finish_bot_assignment_step_by_run(&run.id, status, Some(&body), error)
        .await
    {
        tracing::warn!("Step completion failed: {e}");
        return;
    }
    changed(state);
    state.automation_hub.publish(HubEvent::BotMessagesChanged);
    if let Err(e) = advance_assignment(state, id).await {
        tracing::warn!("Cannot advance assignment {id}: {e}")
    }
}

pub(crate) async fn resume_step_after_answer(
    state: &Arc<DaemonState>,
    assignment_id: &str,
    step_id: &str,
    answer_prompt: &str,
) -> Result<bool, String> {
    let _guard = state
        .request_locks
        .lock(&format!("bot-assignment:{assignment_id}"))
        .await;
    let a = attempt!(state.store.get_bot_assignment(assignment_id).await);
    if a.status == Status::Cancelled {
        return Ok(false);
    }
    let Some(s) = a.steps.iter().find(|s| s.id == step_id) else {
        return Ok(false);
    };
    if s.status != Phase::NeedsYou {
        return Ok(false);
    }
    if !matches!(
        state.store.has_open_needs_you_item_for_step(step_id).await,
        Ok(false)
    ) {
        return Ok(false);
    }
    let _bot = attempt!(knight(state, &s.bot_id, a.project_id.as_deref()).await);
    let project_context = if let Some(p) = &a.project_id {
        let project = attempt!(state.store.get_project(p).await);
        Some((project.name, project.root_path))
    } else {
        None
    };
    let existing_thread = match s.thread_id.as_deref() {
        Some(tid) => state.store.get_thread(tid).await.ok(),
        None => None,
    };
    let mut place = bot_rpc::run_place(
        state,
        // The paused chat is the destination. Treating it as its own parent
        // makes open_run_chat reject it for assignments started in the Hall.
        a.source_thread_id.as_deref().or_else(|| {
            existing_thread.as_ref().and_then(|t| t.asked_from_thread_id())
        }),
        a.project_id.as_deref(),
        project_context.as_ref(),
    )
    .await;
    if let (Some(p), Some(t)) = (place.as_mut(), existing_thread.as_ref())
        && s.use_worktree
    {
        p.use_worktree = true;
        if let Some(wt) = t.worktree_path.as_deref() {
            p.folder = Some(wt.to_string());
        }
        p.base_ref = t.branch.clone().or_else(|| t.base_ref.clone());
    }
    let step_override = match attempt!(state.store.get_step_model_override(step_id).await) {
        Some(sel) => Some(sel),
        None => resolve_bot_model_override(state, &a, &s.bot_id).await,
    };
    let request = BotRunRequest {
        place,
        asked: None,
        target_thread_id: s.thread_id.clone(),
        assignment_id: Some(assignment_id.into()),
        assignment_step_id: Some(step_id.into()),
        bot_id: s.bot_id.clone(),
        prompt: answer_prompt.to_string(),
        runs_in: BotRunsIn::NewChat,
        results_to: BotResultsTo::Chat,
        automation_id: None,
        event: Some(crate::bot_preamble::BotEvent {
            source: "user".to_string(),
            kind: "item_answered".to_string(),
            subject: Some(a.title.clone()),
            facts: Vec::new(),
            untrusted: None,
        }),
        subject: Some(a.title.clone()),
        summoned_by_bot_id: None,
        collab_depth: 0,
        project_context,
        model_override: step_override,
    };
    let _ = attempt!(
        Box::pin(bot_runner::admit_with_options(
            state,
            Checkpoint {
                request,
                project: a.project_id.clone(),
                remaining: vec![],
                reports: String::new(),
            },
            None,
            true,
        ))
        .await
    );
    changed(state);
    Ok(true)
}

pub(crate) async fn on_thread_settled(state: &Arc<DaemonState>, thread_id: &str) {
    let Ok(thread) = state.store.get_thread(thread_id).await else {
        return;
    };
    if thread.bot_id.is_none() {
        return;
    }
    let Ok(ids) = state
        .store
        .list_open_assignment_ids_for_lead_thread(thread_id)
        .await
    else {
        return;
    };
    for id in ids {
        if let Err(e) = advance_assignment(state, &id).await {
            tracing::warn!("Cannot advance assignment {id} on settled thread: {e}");
        }
    }
}

fn active(s: &Step) -> bool {
    matches!(
        s.status,
        Phase::Pending | Phase::Queued | Phase::Running | Phase::NeedsYou
    )
}

/// Whether `step`'s prompt could include the finished work of every Knight but its own. That is
/// so for work it waited for, and for work that ended before the step was added.
fn read_all_reports(a: &BotAssignment, step: &Step) -> bool {
    let mut waited_for: Vec<String> = Vec::new();
    let mut pending: Vec<String> = effective_deps(step);
    while let Some(id) = pending.pop() {
        if waited_for.contains(&id) {
            continue;
        }
        waited_for.push(id.clone());
        if let Some(dep_step) = a.steps.iter().find(|s| s.id == id) {
            pending.extend(effective_deps(dep_step));
        }
    }
    let time = |at: &str| at.parse::<jiff::Timestamp>().ok();
    a.steps
        .iter()
        .filter(|s| s.bot_id != step.bot_id && matches!(s.status, Phase::Done | Phase::Failed))
        .all(|s| {
            waited_for.iter().any(|id| id == &s.id)
                || s.finished_at
                    .as_deref()
                    .and_then(time)
                    .zip(time(&step.created_at))
                    .is_some_and(|(finished, added)| finished <= added)
        })
}

async fn deliver(
    state: &Arc<DaemonState>,
    a: &BotAssignment,
    from: &Step,
    to: &Step,
    kind: BotMessageKind,
    sources: &[&Step],
) -> Result<(), String> {
    let run = attempt!(
        Box::pin(start_step(state, &a.id, &to.id, Some(from.bot_id.clone()), 0)).await
    );
    // Wake the recipient once. Attribute each report and file to its actual sender.
    let mut senders: BTreeMap<&str, Vec<&Step>> = BTreeMap::new();
    for source in sources {
        if source.bot_id != to.bot_id {
            senders.entry(&source.bot_id).or_default().push(source);
        }
    }
    for reports in senders.values() {
        let Some(sender) = reports.last() else {
            continue;
        };
        let artifact_ids = a
            .artifacts
            .iter()
            .filter(|f| {
                reports.iter().any(|s| Some(&s.id) == f.step_id.as_ref())
                    && f.intended_for_bot_id
                        .as_ref()
                        .is_none_or(|id| id == &to.bot_id)
            })
            .map(|f| f.id.clone())
            .collect();
        let body = reports
            .iter()
            .map(|s| {
                format!(
                    "{}: {}",
                    s.bot_name,
                    match s.error.as_deref().or(s.report_summary.as_deref()) {
                        Some(v) => v,
                        None => "Step completed",
                    }
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let message = attempt!(
            state
                .store
                .record_bot_message(NewBotMessage {
                    assignment_id: Some(a.id.clone()),
                    step_id: Some(to.id.clone()),
                    delivery_state: Some(if run.status == BotRunStatus::Queued {
                        BotDeliveryState::QueuedBusy
                    } else {
                        BotDeliveryState::Delivered
                    }),
                    artifact_ids,
                    from_bot_id: sender.bot_id.clone(),
                    to_bot_id: to.bot_id.clone(),
                    kind,
                    subject: Some(a.title.clone()),
                    body: body.chars().take(4000).collect(),
                    from_thread_id: sender.thread_id.clone(),
                    to_thread_id: run.thread_id.clone(),
                    to_run_id: Some(run.id.clone()),
                    depth: 0
                })
                .await
        );
        attempt!(
            state
                .store
                .set_bot_message_run(&message.id, &run.id, None)
                .await
        );
    }
    state.automation_hub.publish(HubEvent::BotMessagesChanged);
    changed(state);
    Ok(())
}

async fn advance_assignment(state: &Arc<DaemonState>, id: &str) -> Result<(), String> {
    let _guard = state
        .request_locks
        .lock(&format!("bot-assignment:{id}"))
        .await;
    let mut a = attempt!(state.store.get_bot_assignment(id).await);
    if a.status == Status::Cancelled {
        return Ok(());
    }
    if a.steps.iter().any(|s| {
        s.status == Phase::Pending
            && effective_deps(s).iter().any(|dep_id| {
                a.steps.iter().any(|p| {
                    &p.id == dep_id && matches!(p.status, Phase::Failed | Phase::Cancelled)
                })
            })
    }) {
        attempt!(
            state
                .store
                .fail_pending_dependent_steps(id, "Previous step did not finish.")
                .await
        );
        a = attempt!(state.store.get_bot_assignment(id).await);
        changed(state);
    }
    let mut started_dep = false;
    let pending_ready: Vec<(String, Vec<String>)> = a
        .steps
        .iter()
        .filter(|s| s.status == Phase::Pending)
        .filter_map(|s| {
            let deps = effective_deps(s);
            if deps.is_empty() {
                return None;
            }
            let all_done = deps
                .iter()
                .all(|dep_id| a.steps.iter().any(|p| &p.id == dep_id && p.status == Phase::Done));
            all_done.then(|| (s.id.clone(), deps))
        })
        .collect();
    for (step_id, deps) in pending_ready {
        let Some(target) = a.steps.iter().find(|s| s.id == step_id) else {
            continue;
        };
        let dep_steps: Vec<&Step> = a
            .steps
            .iter()
            .filter(|p| deps.iter().any(|d| d == &p.id))
            .collect();
        if let Some(from) = dep_steps.last() {
            match deliver(state, &a, from, target, BotMessageKind::Handoff, &dep_steps).await {
                Ok(()) => started_dep = true,
                Err(e) => tracing::warn!(
                    "Assignment {id} could not start ready dependent step {step_id}: {e}"
                ),
            }
        }
    }
    if started_dep {
        a = attempt!(state.store.get_bot_assignment(id).await);
    }
    let finished = attempt!(state.store.list_unnotified_finished_steps(id).await);
    let mut groups = BTreeMap::new();
    for child in &finished {
        if let Some(parent) = child.assigned_by_bot_id.as_ref().or(a.lead_bot_id.as_ref()) {
            groups.entry(parent).or_insert_with(Vec::new).push(child);
        }
    }
    let mut started_parent = false;
    for (parent, children) in groups {
        if a.steps.iter().any(|s| {
            active(s)
                && (s.assigned_by_bot_id.as_ref() == Some(parent)
                    || (s.notify_parent_on_complete
                        && s.assigned_by_bot_id.is_none()
                        && a.lead_bot_id.as_ref() == Some(parent)))
        }) {
            continue;
        }
        // Wait for the parent's own active step to finish so its review resumes the same thread.
        if a.steps.iter().any(|s| s.bot_id == *parent && active(s)) {
            continue;
        }
        if a.lead_bot_id.as_deref() == Some(parent.as_str())
            && let Some(tid) = a.lead_thread_id.as_deref()
            && state.agent_manager.is_thread_session_busy(tid).await
        {
            continue;
        }
        let ids: Vec<_> = children.iter().map(|s| s.id.as_str()).collect();
        let review_override = resolve_bot_model_override(state, &a, parent).await;
        let review = NewBotAssignmentStep {
            bot_id: parent.clone(),
            role_label: Some("Review results".into()),
            instructions: "Review the reports and artifacts against the acceptance criteria."
                .into(),
            model_override: review_override,
            ..Default::default()
        };
        if let Some(last) = children.last()
            && let Some(step) = attempt!(
                state
                    .store
                    .add_claimed_assignment_step(id, review, &ids, None)
                    .await
            )
        {
            match deliver(state, &a, last, &step, BotMessageKind::Reply, &children).await {
                Ok(()) => started_parent = true,
                Err(e) => tracing::warn!(
                    "Assignment {id} could not wake parent {parent} for review: {e}"
                ),
            }
        }
    }
    if started_dep || started_parent {
        return Ok(());
    }
    if a.steps.iter().any(active) {
        return Ok(());
    }
    let Some(last) = a.steps.last() else {
        return Ok(());
    };
    // Retrying earlier work rewinds the claim behind the previous synthesis.
    let resumed_seq = attempt!(state.store.get_bot_assignment_lead_resumed_seq(id).await);
    let is_synthesis = last.role_label.as_deref() == Some("Lead synthesis");
    if a.auto_resume_lead
        && let Some(lead) = &a.lead_bot_id
        && !(is_synthesis && resumed_seq >= last.seq)
        && !(last.bot_id == *lead
            && !is_synthesis
            && last.status == Phase::Done
            && read_all_reports(&a, last))
        && let Some(source) = a
            .steps
            .iter()
            .rev()
            .find(|s| s.bot_id != *lead && matches!(s.status, Phase::Done | Phase::Failed))
    {
        if let Some(tid) = a.lead_thread_id.as_deref()
            && state.agent_manager.is_thread_session_busy(tid).await
        {
            return Ok(());
        }
        let synth_override = resolve_bot_model_override(state, &a, lead).await;
        let synthesis = NewBotAssignmentStep {
            bot_id: lead.clone(),
            role_label: Some("Lead synthesis".into()),
            instructions: "Consolidate reports and artifacts or delegate corrections.".into(),
            model_override: synth_override,
            ..Default::default()
        };
        let Some(step) = attempt!(
            state
                .store
                .add_claimed_assignment_step(id, synthesis, &[], Some(last.seq))
                .await
        ) else {
            return Ok(());
        };
        return deliver(
            state,
            &a,
            source,
            &step,
            BotMessageKind::Reply,
            &a.steps.iter().collect::<Vec<_>>(),
        )
        .await;
    }
    let failed = last.status == Phase::Failed
        || (a.steps.iter().any(|s| s.status == Phase::Failed)
            && !(last.status == Phase::Done && Some(&last.bot_id) == a.lead_bot_id.as_ref()));
    let summary = last
        .error
        .as_deref()
        .or(last.report_summary.as_deref())
        .map_or("", |v| v);
    attempt!(
        state
            .store
            .set_bot_assignment_final_summary(
                id,
                summary,
                if failed { Status::Failed } else { Status::Done }
            )
            .await
    );
    changed(state);
    Ok(())
}

pub(crate) async fn steer_assignment(
    state: &Arc<DaemonState>,
    input: BotAssignmentSteerInput,
) -> Result<BotAssignment, String> {
    let id = &input.id;
    let _guard = state
        .request_locks
        .lock(&format!("bot-assignment:{id}"))
        .await;
    let a = attempt!(state.store.get_bot_assignment(id).await);
    if input.message.trim().is_empty() || a.status == Status::Cancelled {
        return Err("Cannot steer this assignment".into());
    }
    let Some(target) = a
        .steps
        .iter()
        .rev()
        .find(|s| {
            input.step_id.as_ref().is_none_or(|v| v == &s.id)
                && input.bot_id.as_ref().is_none_or(|v| v == &s.bot_id)
                && (input.step_id.is_some() || input.bot_id.is_some() || s.status == Phase::Running)
        })
        .or_else(|| {
            if input.step_id.is_none() && input.bot_id.is_none() {
                a.steps.last()
            } else {
                None
            }
        })
    else {
        return Err("Unknown target step".into());
    };
    if target.status == Phase::Running
        && let Some(t) = &target.thread_id
    {
        // An agent that takes no input mid-turn is interrupted, and the message starts a new
        // turn. The run has to follow it there instead of ending with the interrupted one.
        let (steered, outcome) = tokio::sync::oneshot::channel();
        state
            .steered_bot_turns
            .lock()
            .entry(t.clone())
            .or_default()
            .push(outcome);
        let result = attempt!(
            state
                .agent_manager
                .steer(
                    t,
                    kingscode_core::queue::NewQueuedMessage {
                        text: input.message,
                        attachments: vec![],
                        message_id: None,
                        model: None,
                        config_values: vec![],
                        provider_text: None,
                        context_json: None,
                        provider_agent_id: None,
                        scheduled_delivery_id: None,
                        can_operate_computer: false
                    }
                )
                .await
        );
        let _ = steered.send(result);
        changed(state);
    } else {
        let step = attempt!(
            state
                .store
                .add_bot_assignment_step(
                    id,
                    NewBotAssignmentStep {
                        bot_id: target.bot_id.clone(),
                        instructions: input.message,
                        ..Default::default()
                    }
                )
                .await
        );
        attempt!(start_step(state, id, &step.id, None, 0).await);
    }
    state
        .store
        .get_bot_assignment(id)
        .await
        .map_err(|e| e.to_string())
}

pub(crate) async fn retry_assignment_step(
    state: &Arc<DaemonState>,
    input: BotAssignmentRetryStepInput,
) -> Result<BotAssignment, String> {
    let _guard = state
        .request_locks
        .lock(&format!("bot-assignment:{}", input.id))
        .await;
    let a = attempt!(
        state
            .store
            .retry_bot_assignment_step(&input.id, &input.step_id)
            .await
    );
    let ready = a.steps.iter().any(|s| {
        s.id == input.step_id
            && effective_deps(s).iter().all(|dep| {
                a.steps
                    .iter()
                    .any(|p| &p.id == dep && p.status == Phase::Done)
            })
    });
    if ready && let Err(err) = start_step(state, &input.id, &input.step_id, None, 0).await {
        changed(state);
        return Err(err);
    }
    changed(state);
    Ok(attempt!(state.store.get_bot_assignment(&input.id).await))
}

pub(crate) async fn cancel_assignment(
    state: &Arc<DaemonState>,
    input: BotAssignmentCancelInput,
) -> Result<BotAssignment, String> {
    let guard = state
        .request_locks
        .lock(&format!("bot-assignment:{}", input.id))
        .await;
    let (a, runs) = attempt!(
        state
            .store
            .cancel_bot_assignment(&input.id, input.reason.as_deref())
            .await
    );
    drop(guard);
    for active in runs {
        if let Some(t) = active.thread_id {
            let _ = state.agent_manager.interrupt_turn(&t).await;
        }
        if let Ok(run) = state.store.get_bot_run(&active.run_id).await
            && run.status == BotRunStatus::Running
        {
            let _ = state
                .store
                .finish_bot_run(
                    &active.run_id,
                    BotRunStatus::Cancelled,
                    None,
                    input.reason.as_deref(),
                )
                .await;
            bot_runner::publish_finished(state, &run, BotRunStatus::Cancelled);
        }
        let _ = state.store.clear_knight_checkpoint(&active.run_id).await;
        bot_runner::drain_bot_queue(state, &active.bot_id).await;
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    state.automation_hub.publish(HubEvent::BotMessagesChanged);
    changed(state);
    Ok(a)
}

pub(crate) async fn recover_assignments(state: &Arc<DaemonState>) {
    let Ok(open) = state.store.list_open_bot_assignments().await else {
        return;
    };
    for a in open {
        for s in a.steps.iter().filter(|s| active(s)) {
            if s.status == Phase::NeedsYou
                && matches!(
                    state.store.has_open_needs_you_item_for_step(&s.id).await,
                    Ok(true)
                )
            {
                continue;
            }
            if let Some(id) = &s.run_id
                && let Ok(run) = state.store.get_bot_run(id).await
                && !matches!(run.status, BotRunStatus::Running | BotRunStatus::Queued)
            {
                on_run_finished(
                    state,
                    &run,
                    run.status,
                    run.summary.as_deref(),
                    run.error.as_deref(),
                )
                .await;
            } else if s.status == Phase::Pending
                && effective_deps(s).is_empty()
                && (a.mode != Mode::Lead
                    || s.seq == 1
                    || s.assigned_by_bot_id.is_some()
                    || matches!(
                        s.role_label.as_deref(),
                        Some("Lead synthesis" | "Review results")
                    ))
            {
                let _guard = state
                    .request_locks
                    .lock(&format!("bot-assignment:{}", a.id))
                    .await;
                if let Err(e) =
                    start_step(state, &a.id, &s.id, s.assigned_by_bot_id.clone(), 0).await
                {
                    tracing::warn!("Step recovery: {e}")
                }
            }
        }
        if let Err(e) = advance_assignment(state, &a.id).await {
            tracing::warn!("Assignment recovery: {e}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn step(id: &str, bot: &str, after: Option<&str>, added: &str, finished: &str) -> Value {
        json!({
            "id": id, "assignmentId": "a", "seq": 0, "botId": bot, "botName": bot, "botSlug": bot,
            "instructions": "", "status": "done", "deliveryState": "completed",
            "dependsOnStepId": after, "notifyParentOnComplete": false,
            "createdAt": format!("2027-01-01T00:00:{added}Z"), "updatedAt": "2027-01-01T00:01:00Z",
            "finishedAt": format!("2027-01-01T00:00:{finished}Z"),
        })
    }

    /// Whether the last of `steps` could read what the others reported.
    fn last_read_all(steps: &[Value]) -> bool {
        let steps: Vec<Step> = match serde_json::from_value(json!(steps)) {
            Ok(steps) => steps,
            Err(err) => panic!("steps: {err}"),
        };
        let Some(last) = steps.last().cloned() else {
            panic!("no steps")
        };
        let assignment: BotAssignment = match serde_json::from_value(json!({
            "id": "a", "title": "", "brief": "", "mode": "parallel", "status": "running",
            "autoResumeLead": true, "steps": steps, "artifacts": [],
            "createdAt": "2027-01-01T00:00:00Z", "updatedAt": "2027-01-01T00:00:00Z",
        })) {
            Ok(assignment) => assignment,
            Err(err) => panic!("assignment: {err}"),
        };
        read_all_reports(&assignment, &last)
    }

    #[test]
    fn a_lead_that_ran_beside_the_others_has_not_read_their_reports() {
        let writer = step("1", "writer", None, "00", "20");
        assert!(!last_read_all(&[
            writer.clone(),
            step("2", "lead", None, "00", "30")
        ]));
        assert!(last_read_all(&[
            writer.clone(),
            step("2", "lead", Some("1"), "00", "30")
        ]));
        assert!(last_read_all(&[
            writer,
            step("2", "lead", None, "25", "30")
        ]));
    }

    #[test]
    fn read_all_reports_traverses_multiple_dependencies() {
        let writer_a = step("1", "writer-a", None, "00", "20");
        let writer_b = step("2", "writer-b", None, "00", "22");
        let mut lead_all = step("3", "lead", None, "00", "30");
        if let Some(obj) = lead_all.as_object_mut() {
            obj.insert("dependsOnStepIds".into(), json!(["1", "2"]));
        }
        assert!(last_read_all(&[
            writer_a.clone(),
            writer_b.clone(),
            lead_all
        ]));

        let mut lead_partial = step("3", "lead", None, "00", "30");
        if let Some(obj) = lead_partial.as_object_mut() {
            obj.insert("dependsOnStepIds".into(), json!(["1"]));
        }
        assert!(!last_read_all(&[writer_a, writer_b, lead_partial]));
    }
}
