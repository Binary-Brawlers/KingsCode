//! Integration tests for bot and notification persistence in `kingscode-core`.

use std::fmt::Debug;

use kingscode_core::bots::bot_slug_from_name;
use kingscode_core::rules::RuleVerdict;
use kingscode_core::{
    BotChatShown, BotItemPatch, BotPatch, CoreDb, CoreError, CoreStore, NewBot, NewBotItem,
    NewBotMessage, NewNotification, UncertainAction, UncertainStatus, reconcile_on_startup,
};
use kingscode_protocol::{
    AegisHelmet, AegisLook, AegisRoom, Bot, BotAvatar, BotAvatarFinish, BotAvatarShape,
    BotAvatarStyle, BotFallback, BotItemLink, BotItemQuestion, BotItemStatus, BotMessageKind,
    BotNotificationTone, BotRunStatus, BotTools, DurableEvent, NotificationAction,
    NotificationLevel, NotificationSourceKind, Project, ProjectAddParams, RuntimeMode,
    TaskModelSelection, Thread, ThreadCreateParams,
};

fn ok_or_panic<T, E: Debug>(res: Result<T, E>, ctx: &str) -> T {
    match res {
        Ok(val) => val,
        Err(err) => panic!("{ctx}: {err:?}"),
    }
}

fn new_bot(name: &str, home_root: &std::path::Path) -> NewBot {
    NewBot {
        name: name.to_string(),
        purpose: "Reviews pull requests".to_string(),
        avatar: None,
        template_id: None,
        project_ids: Vec::new(),
        model_selection: TaskModelSelection {
            agent_id: "opencode".to_string(),
            instance_id: None,
            model: None,
            options: None,
        },
        fallback: BotFallback::default(),
        runtime_mode: RuntimeMode::Auto,
        home_root: home_root.to_path_buf(),
    }
}

fn new_item(title: &str) -> NewBotItem {
    NewBotItem {
        title: title.to_string(),
        done_means: None,
        status: BotItemStatus::Planned,
        question: None,
        links: Vec::new(),
    }
}

fn new_question(ask: &str, options: &[&str], recommended: Option<&str>) -> BotItemQuestion {
    BotItemQuestion {
        ask: ask.to_string(),
        options: options.iter().map(|option| option.to_string()).collect(),
        recommended: recommended.map(|value| value.to_string()),
        only_options: false,
    }
}

async fn add_project_and_thread(store: &CoreStore) -> (Project, Thread) {
    let proj_dir = ok_or_panic(tempfile::tempdir(), "proj tempdir");
    let project = ok_or_panic(
        store
            .add_project(ProjectAddParams {
                id: None,
                root_path: proj_dir.path().to_string_lossy().into_owned(),
                name: None,
                setup_script: None,
            })
            .await,
        "add_project",
    );
    let thread = ok_or_panic(
        store
            .create_thread(
                ThreadCreateParams {
                    id: None,
                    project_id: project.id.clone(),
                    title: None,
                    provider: None,
                    provider_agent_id: None,
                    model: None,
                    workspace_mode: None,
                    runtime_mode: None,
                    interaction_mode: None,
                    branch: None,
                    base_ref: None,
                    worktree_path: None,
                    start_from_origin: None,
                    initial_message: None,
                    worktree_submodules: None,
                    group: None,
                },
                "opencode",
            )
            .await,
        "create_thread",
    );
    (project, thread)
}

#[test]
fn slugs_lowercase_collapse_separators_and_cap() {
    assert_eq!(bot_slug_from_name("PR Reviewer!"), "pr-reviewer");
    assert_eq!(bot_slug_from_name("  "), "bot");
    assert_eq!(bot_slug_from_name(""), "bot");
    assert_eq!(bot_slug_from_name("---"), "bot");
    assert_eq!(bot_slug_from_name("Already_slugged"), "already-slugged");
    let long = bot_slug_from_name(&"a".repeat(60));
    assert_eq!(long.chars().count(), 40);
}

#[tokio::test]
async fn duplicate_names_get_numbered_slugs() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let first = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create first bot",
    );
    let second = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create second bot",
    );
    let third = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create third bot",
    );

    assert_eq!(first.slug, "pr-reviewer");
    assert_eq!(second.slug, "pr-reviewer-2");
    assert_eq!(third.slug, "pr-reviewer-3");
    assert_eq!(
        first.home_path,
        home_root
            .path()
            .join("pr-reviewer")
            .to_string_lossy()
            .into_owned()
    );
    assert_eq!(first.name, "PR Reviewer!");

    // A full-length slug is shortened so the numbered copy still fits in 40 characters.
    let long_name = "b".repeat(60);
    let long_first = ok_or_panic(
        store
            .create_bot(new_bot(&long_name, home_root.path()))
            .await,
        "create long bot",
    );
    let long_second = ok_or_panic(
        store
            .create_bot(new_bot(&long_name, home_root.path()))
            .await,
        "create second long bot",
    );
    assert_eq!(long_first.slug, "b".repeat(40));
    assert_eq!(long_second.slug, format!("{}-2", "b".repeat(38)));

    db.close().await;
}

#[tokio::test]
async fn update_bot_only_changes_given_fields() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let aegis = AegisLook {
        helmet: AegisHelmet::Ronin,
        colors: [("cape".to_string(), "#aa0000".to_string())].into(),
        room: Some(AegisRoom::Review),
    };
    let mut input = new_bot("PR Reviewer!", home_root.path());
    input.avatar = Some(BotAvatar {
        style: BotAvatarStyle::Face,
        color: "#123456".to_string(),
        seed: 7,
        bot_shape: Some(BotAvatarShape::NekoCore),
        finish: Some(BotAvatarFinish::PearlWhite),
        aegis: Some(aegis.clone()),
    });
    let bot = ok_or_panic(store.create_bot(input).await, "create_bot");
    assert_eq!(
        bot.avatar.as_ref().and_then(|avatar| avatar.bot_shape),
        Some(BotAvatarShape::NekoCore)
    );
    assert_eq!(
        bot.avatar.as_ref().and_then(|avatar| avatar.finish),
        Some(BotAvatarFinish::PearlWhite)
    );
    assert_eq!(
        bot.avatar.as_ref().and_then(|avatar| avatar.aegis.clone()),
        Some(aegis)
    );

    let renamed = ok_or_panic(
        store
            .update_bot(
                &bot.id,
                BotPatch {
                    name: Some("Reviewer".to_string()),
                    ..BotPatch::default()
                },
                home_root.path(),
            )
            .await,
        "update name",
    );
    assert_eq!(renamed.name, "Reviewer");
    assert_eq!(renamed.slug, "pr-reviewer");
    assert_eq!(renamed.purpose, "Reviews pull requests");
    assert_eq!(renamed.avatar, bot.avatar);
    assert_eq!(renamed.runtime_mode, RuntimeMode::Auto);

    let cleared = ok_or_panic(
        store
            .update_bot(
                &bot.id,
                BotPatch {
                    avatar: Some(None),
                    sidebar_order: Some(Some(3)),
                    ..BotPatch::default()
                },
                home_root.path(),
            )
            .await,
        "clear avatar",
    );
    assert_eq!(cleared.avatar, None);
    assert_eq!(cleared.sidebar_order, Some(3));
    assert_eq!(cleared.name, "Reviewer");

    let mut tools = BotTools::default();
    tools.github.write = true;
    let with_tools = ok_or_panic(
        store
            .update_bot(
                &bot.id,
                BotPatch {
                    tools: Some(tools),
                    sidebar_order: Some(None),
                    ..BotPatch::default()
                },
                home_root.path(),
            )
            .await,
        "update tools",
    );
    assert!(with_tools.tools.github.write);
    assert!(with_tools.tools.network);
    assert_eq!(with_tools.sidebar_order, None);

    match store
        .update_bot(
            &bot.id,
            BotPatch {
                name: Some("   ".to_string()),
                ..BotPatch::default()
            },
            home_root.path(),
        )
        .await
    {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected a blank name to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    db.close().await;
}

#[tokio::test]
async fn resuming_a_bot_clears_its_failures() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    // No store method records bot failures yet, so seed the chain directly.
    ok_or_panic(
        sqlx::query(
            "UPDATE bots SET consecutive_failures = 3, disabled_reason = 'failures' WHERE id = ?",
        )
        .bind(&bot.id)
        .execute(db.writer())
        .await,
        "seed failures",
    );

    let paused = ok_or_panic(
        store.set_bot_paused(&bot.id, true, home_root.path()).await,
        "pause bot",
    );
    assert!(paused.paused);
    assert_eq!(paused.consecutive_failures, 3);
    assert_eq!(paused.disabled_reason.as_deref(), Some("failures"));

    let resumed = ok_or_panic(
        store.set_bot_paused(&bot.id, false, home_root.path()).await,
        "resume bot",
    );
    assert!(!resumed.paused);
    assert_eq!(resumed.consecutive_failures, 0);
    assert_eq!(resumed.disabled_reason, None);

    db.close().await;
}

#[tokio::test]
async fn bot_threads_and_preamble() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let (_project, first) = add_project_and_thread(&store).await;
    let (_project, second) = add_project_and_thread(&store).await;
    let (_project, other) = add_project_and_thread(&store).await;

    let assigned = ok_or_panic(
        store
            .assign_thread_to_bot(
                &first.id,
                &bot.id,
                Some("You are the reviewer."),
                BotChatShown::BotPage,
            )
            .await,
        "assign first thread",
    );
    assert_eq!(assigned.bot_id.as_deref(), Some(bot.id.as_str()));

    ok_or_panic(
        store
            .assign_thread_to_bot(&second.id, &bot.id, None, BotChatShown::Project)
            .await,
        "assign second thread",
    );

    let threads = ok_or_panic(store.list_bot_threads(&bot.id).await, "list_bot_threads");
    assert_eq!(threads.len(), 2);
    let ids: Vec<&str> = threads.iter().map(|thread| thread.id.as_str()).collect();
    assert!(ids.contains(&first.id.as_str()));
    assert!(ids.contains(&second.id.as_str()));
    assert!(!ids.contains(&other.id.as_str()));

    let preamble = ok_or_panic(
        store.take_thread_pending_preamble(&first.id).await,
        "take preamble",
    );
    assert_eq!(preamble.as_deref(), Some("You are the reviewer."));
    let again = ok_or_panic(
        store.take_thread_pending_preamble(&first.id).await,
        "take preamble again",
    );
    assert_eq!(again, None);

    ok_or_panic(
        store
            .set_thread_pending_preamble(&first.id, Some("  "))
            .await,
        "set blank preamble",
    );
    let blank = ok_or_panic(
        store.take_thread_pending_preamble(&first.id).await,
        "take blank preamble",
    );
    assert_eq!(blank, None);

    db.close().await;
}

#[tokio::test]
async fn notifications_create_list_and_mark_read() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let first = ok_or_panic(
        store
            .create_notification(NewNotification {
                source_kind: NotificationSourceKind::Bot,
                source_id: Some(bot.id.clone()),
                level: NotificationLevel::Info,
                title: "  Reviewed a pull request  ".to_string(),
                body: None,
                actions: Vec::new(),
                sound: None,
            })
            .await,
        "create first notification",
    );
    assert_eq!(first.title, "Reviewed a pull request");
    assert_eq!(first.read_at, None);

    let second = ok_or_panic(
        store
            .create_notification(NewNotification {
                source_kind: NotificationSourceKind::Automation,
                source_id: None,
                level: NotificationLevel::Error,
                title: "a".repeat(250),
                body: Some("b".repeat(5000)),
                actions: vec![NotificationAction::OpenThread {
                    thread_id: "t1".to_string(),
                }],
                sound: None,
            })
            .await,
        "create second notification",
    );
    assert_eq!(second.title.chars().count(), 200);
    assert_eq!(
        second.body.as_deref().map(|body| body.chars().count()),
        Some(4000)
    );
    assert_eq!(second.actions.len(), 1);

    let listed = ok_or_panic(store.list_notifications(10).await, "list_notifications");
    assert_eq!(listed.len(), 2);
    assert_eq!(
        listed.first().map(|n| n.id.clone()),
        Some(second.id.clone())
    );

    assert_eq!(
        ok_or_panic(store.unread_notification_count().await, "unread"),
        2
    );
    assert_eq!(
        ok_or_panic(store.mark_notifications_read(&[]).await, "mark all"),
        0
    );
    let listed = ok_or_panic(store.list_notifications(10).await, "list after mark all");
    assert!(
        listed
            .iter()
            .all(|notification| notification.read_at.is_some())
    );

    let third = ok_or_panic(
        store
            .create_notification(NewNotification {
                source_kind: NotificationSourceKind::System,
                source_id: None,
                level: NotificationLevel::Success,
                title: "Done".to_string(),
                body: None,
                actions: Vec::new(),
                sound: None,
            })
            .await,
        "create third notification",
    );
    assert_eq!(
        ok_or_panic(
            store.unread_notification_count().await,
            "unread after third"
        ),
        1
    );
    assert_eq!(
        ok_or_panic(
            store
                .mark_notifications_read(std::slice::from_ref(&third.id))
                .await,
            "mark one"
        ),
        0
    );
    let reread = ok_or_panic(
        store.get_notification(&third.id).await,
        "get third notification",
    );
    assert!(reread.read_at.is_some());

    match store
        .create_notification(NewNotification {
            source_kind: NotificationSourceKind::System,
            source_id: None,
            level: NotificationLevel::Info,
            title: "   ".to_string(),
            body: None,
            actions: Vec::new(),
            sound: None,
        })
        .await
    {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected a blank title to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    db.close().await;
}

#[tokio::test]
async fn bot_run_round_trip() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let (_project, thread) = add_project_and_thread(&store).await;

    let run = ok_or_panic(
        store
            .begin_bot_run(&bot.id, Some("automation-1"), Some("PR #12"))
            .await,
        "begin_bot_run",
    );
    assert_eq!(run.bot_id, bot.id);
    assert_eq!(run.automation_id.as_deref(), Some("automation-1"));
    assert_eq!(run.subject.as_deref(), Some("PR #12"));
    assert_eq!(run.thread_id, None);
    assert_eq!(run.status, BotRunStatus::Running);
    assert_eq!(run.finished_at, None);

    ok_or_panic(
        store.set_bot_run_thread(&run.id, &thread.id).await,
        "set_bot_run_thread",
    );

    let long_summary = "s".repeat(1200);
    let long_error = "e".repeat(2100);
    let finished = ok_or_panic(
        store
            .finish_bot_run(
                &run.id,
                BotRunStatus::Done,
                Some(&long_summary),
                Some(&long_error),
            )
            .await,
        "finish_bot_run",
    );
    assert_eq!(finished.status, BotRunStatus::Done);
    assert_eq!(finished.thread_id.as_deref(), Some(thread.id.as_str()));
    assert_eq!(
        finished.summary.as_deref().map(|text| text.chars().count()),
        Some(1000)
    );
    assert_eq!(
        finished.error.as_deref().map(|text| text.chars().count()),
        Some(2000)
    );
    assert!(finished.finished_at.is_some());

    let reread = ok_or_panic(store.get_bot_run(&run.id).await, "get_bot_run");
    assert_eq!(reread, finished);

    db.close().await;
}

#[tokio::test]
async fn list_bot_runs_orders_newest_first_and_clamps_limit() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let mut ids = Vec::new();
    for index in 0..3 {
        let run = ok_or_panic(
            store
                .begin_bot_run(&bot.id, None, Some(&format!("subject {index}")))
                .await,
            "begin_bot_run",
        );
        ids.push(run.id);
    }

    let newest_two = ok_or_panic(store.list_bot_runs(&bot.id, 2).await, "list limit 2");
    assert_eq!(newest_two.len(), 2);
    let newest: Vec<&str> = newest_two.iter().map(|run| run.id.as_str()).collect();
    let expected_newest: Vec<&str> = ids.iter().rev().take(2).map(String::as_str).collect();
    assert_eq!(newest, expected_newest);

    let all = ok_or_panic(store.list_bot_runs(&bot.id, 50).await, "list all");
    let listed: Vec<&str> = all.iter().map(|run| run.id.as_str()).collect();
    let expected_all: Vec<&str> = ids.iter().rev().map(String::as_str).collect();
    assert_eq!(listed, expected_all);

    // A limit below one still returns one run.
    let clamped = ok_or_panic(store.list_bot_runs(&bot.id, 0).await, "list limit 0");
    assert_eq!(clamped.len(), 1);

    db.close().await;
}

#[tokio::test]
async fn bot_run_counts_track_running_and_since() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let running = ok_or_panic(
        store.begin_bot_run(&bot.id, None, None).await,
        "begin running run",
    );
    let finished = ok_or_panic(
        store.begin_bot_run(&bot.id, None, None).await,
        "begin finished run",
    );
    ok_or_panic(
        store
            .finish_bot_run(&finished.id, BotRunStatus::Quiet, None, None)
            .await,
        "finish quiet run",
    );

    assert_eq!(
        ok_or_panic(store.count_running_bot_runs(&bot.id).await, "running"),
        1
    );
    assert_eq!(
        ok_or_panic(store.count_bot_runs_since(&bot.id, 0).await, "since 0"),
        2
    );
    assert_eq!(
        ok_or_panic(
            store.count_bot_runs_since(&bot.id, i64::MAX / 2).await,
            "since the future"
        ),
        0
    );

    ok_or_panic(
        store
            .finish_bot_run(&running.id, BotRunStatus::Failed, None, Some("boom"))
            .await,
        "finish failed run",
    );
    assert_eq!(
        ok_or_panic(
            store.count_running_bot_runs(&bot.id).await,
            "running after finish"
        ),
        0
    );

    db.close().await;
}

#[tokio::test]
async fn record_bot_run_result_pauses_at_the_limit() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let first = ok_or_panic(
        store.record_bot_run_result(&bot.id, true).await,
        "record first failure",
    );
    assert_eq!(first.consecutive_failures, 1);
    assert!(!first.paused_now);

    let second = ok_or_panic(
        store.record_bot_run_result(&bot.id, true).await,
        "record second failure",
    );
    assert_eq!(second.consecutive_failures, 2);
    assert!(!second.paused_now);

    let third = ok_or_panic(
        store.record_bot_run_result(&bot.id, true).await,
        "record third failure",
    );
    assert_eq!(third.consecutive_failures, 3);
    assert!(third.paused_now);

    let paused_bot = ok_or_panic(
        store.get_bot(&bot.id, home_root.path()).await,
        "get paused bot",
    );
    assert!(paused_bot.paused);
    assert_eq!(
        paused_bot.disabled_reason.as_deref(),
        Some("Paused after 3 failed runs in a row.")
    );

    let success = ok_or_panic(
        store.record_bot_run_result(&bot.id, false).await,
        "record success",
    );
    assert_eq!(success.consecutive_failures, 0);
    assert!(!success.paused_now);

    db.close().await;
}

#[tokio::test]
async fn checkpoint_survives_restart_and_advances_once() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let save = |parent| {
        store.begin_checkpointed_run(
            &bot.id,
            None,
            None,
            None,
            0,
            Some(r#"{"remaining":[{}]}"#),
            parent,
            None,
        )
    };
    let first = ok_or_panic(save(None).await, "first");
    assert_eq!(ok_or_panic(store.reconcile_bot_runs().await, "restart"), 0);
    ok_or_panic(
        store
            .finish_bot_run(&first.id, BotRunStatus::Done, None, None)
            .await,
        "done",
    );
    let pending = ok_or_panic(store.knight_checkpoints().await, "pending");
    assert_eq!(pending.first().map(|row| &row.0), Some(&first.id));
    let next = ok_or_panic(save(Some(&first.id)).await, "next");
    assert!(save(Some(&first.id)).await.is_err());
    let pending = ok_or_panic(store.knight_checkpoints().await, "advanced");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending.first().map(|row| &row.0), Some(&next.id));
    ok_or_panic(
        store
            .finish_bot_run(&next.id, BotRunStatus::Cancelled, None, None)
            .await,
        "cancel",
    );
    assert!(ok_or_panic(store.knight_checkpoints().await, "finished").is_empty());
    db.close().await;
}

#[tokio::test]
async fn reconcile_bot_runs_fails_a_running_run() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let run = ok_or_panic(
        store.begin_bot_run(&bot.id, None, None).await,
        "begin_bot_run",
    );

    assert_eq!(
        ok_or_panic(store.reconcile_bot_runs().await, "reconcile"),
        1
    );

    let stranded = ok_or_panic(store.get_bot_run(&run.id).await, "get stranded run");
    assert_eq!(stranded.status, BotRunStatus::Failed);
    assert_eq!(
        stranded.error.as_deref(),
        Some("KingsCode restarted during this run.")
    );
    assert!(stranded.finished_at.is_some());

    assert_eq!(
        ok_or_panic(store.reconcile_bot_runs().await, "reconcile again"),
        0
    );

    db.close().await;
}

#[tokio::test]
async fn bot_item_numbers_are_per_bot_and_read_back_by_number() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let first_bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create first bot",
    );
    let second_bot = ok_or_panic(
        store
            .create_bot(new_bot("Issue Triager!", home_root.path()))
            .await,
        "create second bot",
    );

    let first = ok_or_panic(
        store
            .create_bot_item(&first_bot.id, new_item("  First item  "), "bot")
            .await,
        "create first item",
    );
    assert_eq!(first.number, 1);
    assert_eq!(first.version, 1);
    assert_eq!(first.bot_id, first_bot.id);
    assert_eq!(first.title, "First item");
    assert_eq!(first.done_means, None);
    assert_eq!(first.status, BotItemStatus::Planned);
    assert_eq!(first.question, None);
    assert!(first.links.is_empty());
    assert_eq!(first.created_at, first.updated_at);

    let second = ok_or_panic(
        store
            .create_bot_item(&first_bot.id, new_item("Second item"), "bot")
            .await,
        "create second item",
    );
    let other_bot_item = ok_or_panic(
        store
            .create_bot_item(&second_bot.id, new_item("Other bot item"), "bot")
            .await,
        "create item for the other bot",
    );
    assert_eq!(second.number, 2);
    assert_eq!(other_bot_item.number, 1);

    let by_number = ok_or_panic(
        store.get_bot_item_by_number(&first_bot.id, 2).await,
        "get by number",
    );
    assert_eq!(by_number.id, second.id);

    match store.get_bot_item_by_number(&first_bot.id, 9).await {
        Err(CoreError::NotFound(_)) => {}
        Ok(_) => panic!("expected an unknown number to be not found"),
        Err(err) => panic!("expected NotFound, got: {err}"),
    }

    db.close().await;
}

#[tokio::test]
async fn a_question_forces_needs_you_and_another_status_clears_it() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let mut input = new_item("Ask about the merge");
    input.status = BotItemStatus::Working;
    input.question = Some(new_question(
        "Merge now or wait for CI?",
        &["Merge now", "Wait for CI"],
        Some("Wait for CI"),
    ));
    let asked = ok_or_panic(
        store.create_bot_item(&bot.id, input, "bot").await,
        "create item with a question",
    );
    assert_eq!(asked.status, BotItemStatus::NeedsYou);
    let question = match &asked.question {
        Some(question) => question,
        None => panic!("expected the question to be kept"),
    };
    assert_eq!(question.ask, "Merge now or wait for CI?");
    assert_eq!(question.options.len(), 2);
    assert_eq!(question.recommended.as_deref(), Some("Wait for CI"));

    let working = ok_or_panic(
        store
            .update_bot_item(
                &asked.id,
                BotItemPatch {
                    status: Some(BotItemStatus::Working),
                    ..BotItemPatch::default()
                },
                None,
                "user",
            )
            .await,
        "move to working",
    );
    assert_eq!(working.status, BotItemStatus::Working);
    assert_eq!(working.question, None);
    assert_eq!(working.version, 2);

    db.close().await;
}

#[tokio::test]
async fn bot_item_validation_rejects_bad_input() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    match store.create_bot_item(&bot.id, new_item("   "), "bot").await {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected a blank title to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    match store
        .create_bot_item(&bot.id, new_item(&"t".repeat(201)), "bot")
        .await
    {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected a long title to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    let mut needs_question = new_item("Blocked");
    needs_question.status = BotItemStatus::NeedsYou;
    match store.create_bot_item(&bot.id, needs_question, "bot").await {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected needs_you without a question to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    let mut wrong_recommendation = new_item("Pick one");
    wrong_recommendation.question = Some(new_question(
        "Which one?",
        &["Left", "Right"],
        Some("Middle"),
    ));
    match store
        .create_bot_item(&bot.id, wrong_recommendation, "bot")
        .await
    {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected a recommended option outside the options to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    let mut too_many_options = new_item("Too many choices");
    too_many_options.question = Some(new_question(
        "Which one?",
        &["one", "two", "three", "four", "five", "six", "seven"],
        None,
    ));
    match store
        .create_bot_item(&bot.id, too_many_options, "bot")
        .await
    {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected seven options to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    let mut too_many_links = new_item("Too many links");
    too_many_links.links = (0..21)
        .map(|index| BotItemLink::Url {
            url: format!("https://example.com/{index}"),
        })
        .collect();
    match store.create_bot_item(&bot.id, too_many_links, "bot").await {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected 21 links to be rejected"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    let mut duplicate_links = new_item("One link, twice");
    duplicate_links.links = vec![
        BotItemLink::Thread {
            thread_id: "t1".to_string(),
        },
        BotItemLink::Thread {
            thread_id: "t1".to_string(),
        },
    ];
    let deduplicated = ok_or_panic(
        store.create_bot_item(&bot.id, duplicate_links, "bot").await,
        "create item with duplicate links",
    );
    assert_eq!(deduplicated.links.len(), 1);

    db.close().await;
}

#[tokio::test]
async fn bot_item_version_conflict_is_refused() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let item = ok_or_panic(
        store
            .create_bot_item(&bot.id, new_item("Versioned"), "bot")
            .await,
        "create item",
    );

    let patch = || BotItemPatch {
        title: Some("Renamed".to_string()),
        ..BotItemPatch::default()
    };

    match store
        .update_bot_item(&item.id, patch(), Some(item.version + 1), "user")
        .await
    {
        Err(CoreError::InvalidInput(_)) => {}
        Ok(_) => panic!("expected a stale version to be refused"),
        Err(err) => panic!("expected InvalidInput, got: {err}"),
    }

    let updated = ok_or_panic(
        store
            .update_bot_item(&item.id, patch(), Some(item.version), "user")
            .await,
        "update with the current version",
    );
    assert_eq!(updated.title, "Renamed");
    assert_eq!(updated.version, item.version + 1);

    db.close().await;
}

#[tokio::test]
async fn bot_items_list_orders_by_status_and_hides_closed_ones() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let statuses = [
        BotItemStatus::Planned,
        BotItemStatus::Planned,
        BotItemStatus::Working,
        BotItemStatus::Waiting,
        BotItemStatus::Done,
        BotItemStatus::Canceled,
    ];
    for (index, status) in statuses.iter().enumerate() {
        let mut input = new_item(&format!("Item {index}"));
        input.status = *status;
        ok_or_panic(
            store.create_bot_item(&bot.id, input, "bot").await,
            "create item",
        );
    }
    let mut blocked = new_item("Blocked");
    blocked.question = Some(new_question("Which way?", &["Left", "Right"], None));
    ok_or_panic(
        store.create_bot_item(&bot.id, blocked, "bot").await,
        "create blocked item",
    );

    let open = ok_or_panic(store.list_bot_items(&bot.id, false).await, "list open");
    let open_statuses: Vec<BotItemStatus> = open.iter().map(|item| item.status).collect();
    assert_eq!(
        open_statuses,
        vec![
            BotItemStatus::NeedsYou,
            BotItemStatus::Working,
            BotItemStatus::Waiting,
            BotItemStatus::Planned,
            BotItemStatus::Planned,
        ]
    );
    // Within a group the most recently changed item comes first; the second planned item
    // was created after the first.
    let planned_numbers: Vec<i64> = open
        .iter()
        .filter(|item| item.status == BotItemStatus::Planned)
        .map(|item| item.number)
        .collect();
    assert_eq!(planned_numbers, vec![2, 1]);

    let all = ok_or_panic(store.list_bot_items(&bot.id, true).await, "list all");
    let all_statuses: Vec<BotItemStatus> = all.iter().map(|item| item.status).collect();
    assert_eq!(
        all_statuses,
        vec![
            BotItemStatus::NeedsYou,
            BotItemStatus::Working,
            BotItemStatus::Waiting,
            BotItemStatus::Planned,
            BotItemStatus::Planned,
            BotItemStatus::Canceled,
            BotItemStatus::Done,
        ]
    );

    db.close().await;
}

#[tokio::test]
async fn bot_item_events_track_create_status_and_links() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let item = ok_or_panic(
        store
            .create_bot_item(&bot.id, new_item("Tracked"), "bot")
            .await,
        "create item",
    );

    let created_events = ok_or_panic(
        store.list_bot_item_events(&item.id).await,
        "list events after create",
    );
    assert_eq!(created_events.len(), 1);
    let created = match created_events.first() {
        Some(event) => event,
        None => panic!("expected the item's opening event"),
    };
    assert_eq!(created.kind, "status");
    assert_eq!(created.actor, "bot");
    assert_eq!(created.body.as_deref(), Some("planned"));

    // A title-only change records no status event.
    ok_or_panic(
        store
            .update_bot_item(
                &item.id,
                BotItemPatch {
                    title: Some("Tracked again".to_string()),
                    ..BotItemPatch::default()
                },
                None,
                "user",
            )
            .await,
        "rename item",
    );

    let thread_link = BotItemLink::Thread {
        thread_id: "t1".to_string(),
    };
    let url_link = BotItemLink::Url {
        url: "https://example.com/pr/1".to_string(),
    };
    ok_or_panic(
        store
            .update_bot_item(
                &item.id,
                BotItemPatch {
                    status: Some(BotItemStatus::Working),
                    add_links: vec![thread_link.clone(), url_link.clone()],
                    ..BotItemPatch::default()
                },
                None,
                "user",
            )
            .await,
        "move to working and add links",
    );

    // Re-adding a link the item already carries records no event.
    ok_or_panic(
        store
            .update_bot_item(
                &item.id,
                BotItemPatch {
                    add_links: vec![thread_link.clone()],
                    ..BotItemPatch::default()
                },
                None,
                "user",
            )
            .await,
        "re-add the same link",
    );

    ok_or_panic(
        store
            .add_bot_item_event(&item.id, "user", "comment", Some(&"c".repeat(5000)))
            .await,
        "add comment",
    );

    let events = ok_or_panic(store.list_bot_item_events(&item.id).await, "list events");
    let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
    assert_eq!(kinds, vec!["status", "status", "link", "link", "comment"]);
    let bodies: Vec<Option<String>> = events.iter().map(|event| event.body.clone()).collect();
    assert_eq!(
        bodies,
        vec![
            Some("planned".to_string()),
            Some("working".to_string()),
            Some("t1".to_string()),
            Some("https://example.com/pr/1".to_string()),
            Some("c".repeat(4000)),
        ]
    );

    let reread = ok_or_panic(store.get_bot_item(&item.id).await, "get item");
    assert_eq!(reread.links.len(), 2);
    assert_eq!(reread.version, 4);

    db.close().await;
}

#[tokio::test]
async fn count_bot_items_needing_you_tracks_open_questions() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );

    let mut first = new_item("First question");
    first.question = Some(new_question("Which way?", &["Left", "Right"], None));
    let first = ok_or_panic(
        store.create_bot_item(&bot.id, first, "bot").await,
        "create first question",
    );
    let mut second = new_item("Second question");
    second.question = Some(new_question("When?", &["Now", "Later"], None));
    ok_or_panic(
        store.create_bot_item(&bot.id, second, "bot").await,
        "create second question",
    );
    ok_or_panic(
        store
            .create_bot_item(&bot.id, new_item("No question"), "bot")
            .await,
        "create plain item",
    );

    assert_eq!(
        ok_or_panic(
            store.count_bot_items_needing_you(&bot.id).await,
            "count before"
        ),
        2
    );

    ok_or_panic(
        store
            .update_bot_item(
                &first.id,
                BotItemPatch {
                    status: Some(BotItemStatus::Working),
                    ..BotItemPatch::default()
                },
                None,
                "user",
            )
            .await,
        "answer the first question",
    );
    assert_eq!(
        ok_or_panic(
            store.count_bot_items_needing_you(&bot.id).await,
            "count after"
        ),
        1
    );

    db.close().await;
}

#[tokio::test]
async fn deleting_a_bot_removes_its_items() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store
            .create_bot(new_bot("PR Reviewer!", home_root.path()))
            .await,
        "create_bot",
    );
    let item = ok_or_panic(
        store
            .create_bot_item(&bot.id, new_item("Goes away"), "bot")
            .await,
        "create item",
    );

    ok_or_panic(store.delete_bot(&bot.id).await, "delete_bot");

    match store.get_bot_item(&item.id).await {
        Err(CoreError::NotFound(_)) => {}
        Ok(_) => panic!("expected the item to be deleted with its bot"),
        Err(err) => panic!("expected NotFound, got: {err}"),
    }
    let events = ok_or_panic(
        store.list_bot_item_events(&item.id).await,
        "list events of deleted item",
    );
    assert!(events.is_empty());

    db.close().await;
}

#[tokio::test]
async fn a_bot_keeps_its_backup_models_and_a_run_records_its_model() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store.create_bot(new_bot("Watcher", home_root.path())).await,
        "create_bot",
    );
    assert_eq!(bot.fallback, BotFallback::default());
    assert!(bot.fallback.wait_for_reset);

    let fallback = BotFallback {
        models: vec![TaskModelSelection {
            agent_id: "codex".to_string(),
            instance_id: None,
            model: Some("gpt-5".to_string()),
            options: Some(serde_json::json!([{ "id": "effort", "value": "high" }])),
        }],
        wait_for_reset: false,
    };
    let updated = ok_or_panic(
        store
            .update_bot(
                &bot.id,
                BotPatch {
                    fallback: Some(fallback.clone()),
                    ..BotPatch::default()
                },
                home_root.path(),
            )
            .await,
        "update fallback",
    );
    assert_eq!(updated.fallback, fallback);

    let renamed = ok_or_panic(
        store
            .update_bot(
                &bot.id,
                BotPatch {
                    name: Some("Deploy watcher".to_string()),
                    ..BotPatch::default()
                },
                home_root.path(),
            )
            .await,
        "rename",
    );
    assert_eq!(renamed.fallback, fallback);

    let run = ok_or_panic(
        store.begin_bot_run(&bot.id, None, None).await,
        "begin_bot_run",
    );
    assert_eq!(run.agent_id, None);
    assert!(!run.used_backup);
    ok_or_panic(
        store
            .set_bot_run_model(&run.id, "codex", Some("gpt-5"), true)
            .await,
        "set_bot_run_model",
    );
    let read = ok_or_panic(store.get_bot_run(&run.id).await, "get_bot_run");
    assert_eq!(read.agent_id.as_deref(), Some("codex"));
    assert_eq!(read.model.as_deref(), Some("gpt-5"));
    assert!(read.used_backup);
}

#[tokio::test]
async fn an_emoji_avatar_reads_as_an_orb_in_its_color() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let bot = ok_or_panic(
        store.create_bot(new_bot("Old bot", home_root.path())).await,
        "create_bot",
    );
    // An avatar saved before avatars were drawn.
    ok_or_panic(
        sqlx::query("UPDATE bots SET avatar_json = ? WHERE id = ?")
            .bind(r##"{"emoji":"🤖","color":"#123456"}"##)
            .bind(&bot.id)
            .execute(db.writer())
            .await,
        "write legacy avatar",
    );
    let read = ok_or_panic(store.get_bot(&bot.id, home_root.path()).await, "get_bot");
    assert_eq!(
        read.avatar,
        Some(BotAvatar {
            style: BotAvatarStyle::Orb,
            color: "#123456".to_string(),
            seed: 0,
            bot_shape: None,
            finish: None,
            aegis: None,
        })
    );
}

#[tokio::test]
async fn a_notification_keeps_its_sound() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let loud = ok_or_panic(
        store
            .create_notification(NewNotification {
                source_kind: NotificationSourceKind::Bot,
                source_id: None,
                level: NotificationLevel::Info,
                title: "Done".to_string(),
                body: None,
                actions: Vec::new(),
                sound: Some(BotNotificationTone::Bell),
            })
            .await,
        "create loud notification",
    );
    assert_eq!(loud.sound, Some(BotNotificationTone::Bell));
    let listed = ok_or_panic(store.list_notifications(10).await, "list_notifications");
    assert_eq!(
        listed.first().and_then(|notification| notification.sound),
        Some(BotNotificationTone::Bell)
    );
}

#[tokio::test]
async fn bot_messages_and_collab_lineage_persist_and_filter() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db.clone());

    let researcher = ok_or_panic(
        store
            .create_bot(new_bot("UI/UX Researcher", home_root.path()))
            .await,
        "create researcher",
    );
    let designer = ok_or_panic(
        store
            .create_bot(new_bot("UI Designer", home_root.path()))
            .await,
        "create designer",
    );
    let pd = ok_or_panic(
        store
            .create_bot(new_bot("Senior PD", home_root.path()))
            .await,
        "create pd",
    );

    let run = ok_or_panic(
        store
            .begin_bot_run_with_collab(
                &designer.id,
                None,
                Some("Wireframe checkout"),
                Some(&researcher.id),
                2,
            )
            .await,
        "begin_bot_run_with_collab",
    );
    assert_eq!(
        run.summoned_by_bot_id.as_deref(),
        Some(researcher.id.as_str())
    );
    assert_eq!(run.collab_depth, 2);

    let active = ok_or_panic(
        store.latest_active_run_for_bot(&designer.id).await,
        "latest_active_run_for_bot",
    );
    assert_eq!(active.map(|item| item.id), Some(run.id.clone()));

    let handoff = ok_or_panic(
        store
            .record_bot_message(NewBotMessage {
                assignment_id: None,
                step_id: None,
                delivery_state: None,
                artifact_ids: Vec::new(),
                from_bot_id: researcher.id.clone(),
                to_bot_id: designer.id.clone(),
                kind: BotMessageKind::Handoff,
                subject: Some("Checkout insights".to_string()),
                body: "Users drop off at shipping step.".to_string(),
                from_thread_id: None,
                to_thread_id: None,
                to_run_id: Some(run.id.clone()),
                depth: 1,
            })
            .await,
        "record handoff",
    );
    assert_eq!(handoff.from_bot_name, "UI/UX Researcher");
    assert_eq!(handoff.to_bot_name, "UI Designer");
    assert_eq!(handoff.kind, BotMessageKind::Handoff);

    let _check = ok_or_panic(
        store
            .record_bot_message(NewBotMessage {
                assignment_id: None,
                step_id: None,
                delivery_state: None,
                artifact_ids: Vec::new(),
                from_bot_id: researcher.id.clone(),
                to_bot_id: designer.id.clone(),
                kind: BotMessageKind::StatusCheck,
                subject: None,
                body: "Checked progress".to_string(),
                from_thread_id: None,
                to_thread_id: None,
                to_run_id: None,
                depth: 0,
            })
            .await,
        "record status check",
    );

    let all = ok_or_panic(store.list_bot_messages(None, 20).await, "list all");
    assert_eq!(all.len(), 2);

    let pd_only = ok_or_panic(
        store.list_bot_messages(Some(&pd.id), 20).await,
        "list pd only",
    );
    assert!(pd_only.is_empty());

    let designer_msgs = ok_or_panic(
        store.list_bot_messages(Some(&designer.id), 20).await,
        "list designer msgs",
    );
    assert_eq!(designer_msgs.len(), 2);

    let count = ok_or_panic(
        store.count_bot_messages_from_since(&researcher.id, 0).await,
        "count messages",
    );
    assert_eq!(count, 1);

    let checks = ok_or_panic(
        store
            .count_bot_status_checks_since(&researcher.id, &designer.id, 0)
            .await,
        "count status checks",
    );
    assert_eq!(checks, 1);
}

#[tokio::test]
async fn bot_message_history_keeps_pairs_rate_limits_and_chats() {
    let data_dir = ok_or_panic(tempfile::tempdir(), "tempdir");
    let home_root = ok_or_panic(tempfile::tempdir(), "home root");
    let store = CoreStore::new(ok_or_panic(
        CoreDb::open(data_dir.path()).await,
        "CoreDb::open",
    ));
    let sender = ok_or_panic(
        store.create_bot(new_bot("Sender", home_root.path())).await,
        "create sender",
    );
    let peer = ok_or_panic(
        store.create_bot(new_bot("Peer", home_root.path())).await,
        "create peer",
    );
    let noisy = ok_or_panic(
        store.create_bot(new_bot("Noisy", home_root.path())).await,
        "create noisy",
    );
    let send = |from: &Bot, to: &Bot, kind: BotMessageKind, run: Option<String>| NewBotMessage {
        assignment_id: None,
        step_id: None,
        delivery_state: None,
        artifact_ids: Vec::new(),
        from_bot_id: from.id.clone(),
        to_bot_id: to.id.clone(),
        kind,
        subject: None,
        body: "hello".to_string(),
        from_thread_id: None,
        to_thread_id: None,
        to_run_id: run,
        depth: 1,
    };

    let run = ok_or_panic(
        store
            .begin_bot_run_with_collab(&peer.id, None, Some("woken"), Some(&sender.id), 1)
            .await,
        "begin run",
    );
    let before_chat = ok_or_panic(
        store
            .record_bot_message(send(&sender, &peer, BotMessageKind::Message, None))
            .await,
        "message recorded before the run's chat",
    );
    ok_or_panic(
        store
            .set_bot_message_run(&before_chat.id, &run.id, None)
            .await,
        "link the run",
    );
    ok_or_panic(
        store.set_bot_run_thread(&run.id, "chat-1").await,
        "open the run's chat",
    );
    let after_chat = ok_or_panic(
        store
            .record_bot_message(send(&sender, &peer, BotMessageKind::Message, None))
            .await,
        "message linked after the run's chat",
    );
    ok_or_panic(
        store
            .set_bot_message_run(&after_chat.id, &run.id, None)
            .await,
        "link the run again",
    );

    // More than the kept history, all within the rate-limit window.
    for _ in 0..510 {
        ok_or_panic(
            store
                .record_bot_message(send(&noisy, &peer, BotMessageKind::StatusCheck, None))
                .await,
            "status check",
        );
    }

    let sent = ok_or_panic(
        store.count_bot_messages_from_since(&sender.id, 0).await,
        "count the sender's messages",
    );
    assert_eq!(sent, 2, "another bot's checks must not reset the count");

    let pair = ok_or_panic(
        store
            .list_bot_messages_between(&peer.id, &sender.id, 6)
            .await,
        "messages between the two",
    );
    assert_eq!(pair.len(), 2, "{pair:?}");
    for message in &pair {
        assert_eq!(
            message.to_thread_id.as_deref(),
            Some("chat-1"),
            "{message:?}"
        );
    }
}

/// A command a knight ran, allowed or still waiting for permission, when KingsCode closed.
async fn interrupted_command(
    store: &CoreStore,
    thread_id: &str,
    call: &str,
    command: &str,
    allowed: bool,
) {
    let turn = ok_or_panic(store.create_turn(thread_id, None).await, "turn");
    let input = serde_json::json!({ "command": command, "description": "Place the order" });
    ok_or_panic(
        store
            .append_durable_event(
                thread_id,
                Some(&turn.id),
                DurableEvent::ToolCallStarted {
                    thread_id: thread_id.to_string(),
                    turn_id: turn.id.clone(),
                    call_id: call.to_string(),
                    title: format!("Bash: {command}"),
                    tool_kind: "execute".to_string(),
                    raw_input: input.clone(),
                    parent_call_id: None,
                },
            )
            .await,
        "tool call",
    );
    let approval = ok_or_panic(
        store
            .insert_pending_approval(
                thread_id,
                Some(&turn.id),
                "Bash",
                command,
                serde_json::json!({ "input": input, "toolUseId": call }),
                None,
            )
            .await,
        "approval",
    );
    if allowed {
        ok_or_panic(
            store
                .resolve_pending_approval(
                    &approval.id,
                    kingscode_protocol::ApprovalDecision::AllowOnce,
                )
                .await,
            "allow",
        );
    }
}

const ORDER: &str = "curl -X POST http://shop.test/orders -d '{\"ref\":1}'";

struct Interrupted {
    db: CoreDb,
    store: CoreStore,
    run_id: String,
    thread_id: String,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

impl Interrupted {
    /// A knight whose `commands` were running when KingsCode closed, after it opened again.
    async fn during(commands: &[(&str, bool)]) -> Self {
        let dirs = (
            ok_or_panic(tempfile::tempdir(), "data"),
            ok_or_panic(tempfile::tempdir(), "home"),
        );
        let db = ok_or_panic(CoreDb::open(dirs.0.path()).await, "CoreDb::open");
        let store = CoreStore::new(db.clone());
        let bot = ok_or_panic(
            store.create_bot(new_bot("Rowan", dirs.1.path())).await,
            "bot",
        );
        let (_, thread) = add_project_and_thread(&store).await;
        let run = ok_or_panic(
            store
                .begin_checkpointed_run(&bot.id, None, None, None, 0, Some("{}"), None, None)
                .await,
            "run",
        );
        ok_or_panic(
            store.set_bot_run_thread(&run.id, &thread.id).await,
            "thread",
        );
        for (index, (command, allowed)) in commands.iter().enumerate() {
            interrupted_command(
                &store,
                &thread.id,
                &format!("call-{index}"),
                command,
                *allowed,
            )
            .await;
        }
        ok_or_panic(reconcile_on_startup(&store).await, "restart");
        // Every restart looks again; what is known already stays one record.
        for _ in 0..2 {
            ok_or_panic(
                store.record_uncertain_actions(&run.id, &thread.id, 0).await,
                "record",
            );
        }
        Self {
            db,
            store,
            run_id: run.id,
            thread_id: thread.id,
            _dirs: dirs,
        }
    }

    async fn actions(&self) -> Vec<UncertainAction> {
        ok_or_panic(self.store.uncertain_actions(&self.run_id).await, "actions")
    }

    async fn settle(&self, to: UncertainStatus) -> Option<i64> {
        let actions = self.actions().await;
        let Some(action) = actions.first() else {
            panic!("no action");
        };
        ok_or_panic(
            self.store.settle_uncertain_action(action, to, None).await,
            "settle",
        )
    }

    /// What happens to a command the knight tries now, when its permissions say `verdict`.
    async fn tries(&self, command: &str, verdict: RuleVerdict) -> RuleVerdict {
        let input = serde_json::json!({ "command": command });
        ok_or_panic(
            self.store
                .guard_tool_call(
                    &self.thread_id,
                    "execute",
                    &format!("Bash: {command}"),
                    &input,
                    verdict,
                )
                .await,
            "guard",
        )
        .0
    }
}

#[tokio::test]
async fn only_outside_actions_that_were_allowed_become_uncertain() {
    let knight = Interrupted::during(&[
        (ORDER, true),
        ("curl -d x http://shop.test/never-allowed", false),
        ("cargo test", true),
        ("printf done >> notes.md", true),
    ])
    .await;
    let actions = knight.actions().await;
    assert_eq!(actions.len(), 1, "{actions:?}");
    assert_eq!(
        actions.first().map(UncertainAction::what),
        Some("Place the order".to_string())
    );
    knight.db.close().await;
}

#[tokio::test]
async fn nothing_leaves_while_an_action_is_undecided_even_with_full_access() {
    let knight = Interrupted::during(&[(ORDER, true)]).await;
    for command in [ORDER, "./order.sh", "curl -d x http://other.test/mail"] {
        assert_eq!(
            knight.tries(command, RuleVerdict::Allow).await,
            RuleVerdict::Deny,
            "{command}"
        );
    }
    // It may look for proof and work on files.
    assert_eq!(
        knight
            .tries("curl http://shop.test/orders/1", RuleVerdict::Allow)
            .await,
        RuleVerdict::Allow
    );
    assert_eq!(
        knight.tries("ls files", RuleVerdict::Ask).await,
        RuleVerdict::Ask
    );
    assert!(knight.store.guards_tool_calls(&knight.thread_id).await);
    knight.db.close().await;
}

#[tokio::test]
async fn an_allowed_retry_passes_once_and_keeps_the_assignments_permissions() {
    // A knight that must ask still asks for the retry itself.
    let strict = Interrupted::during(&[(ORDER, true)]).await;
    assert_eq!(strict.settle(UncertainStatus::Retry).await, Some(0));
    assert_eq!(
        strict.tries(ORDER, RuleVerdict::Ask).await,
        RuleVerdict::Ask
    );
    strict.db.close().await;

    let knight = Interrupted::during(&[(ORDER, true)]).await;
    assert_eq!(knight.settle(UncertainStatus::Retry).await, Some(0));
    // A rule that forbids it wins, and does not use up the retry.
    assert_eq!(
        knight.tries(ORDER, RuleVerdict::Deny).await,
        RuleVerdict::Deny
    );
    // One request means one: a command that repeats itself is refused.
    assert_eq!(
        knight
            .tries(
                "curl --retry 3 -d x http://shop.test/orders",
                RuleVerdict::Allow
            )
            .await,
        RuleVerdict::Deny
    );
    let reworded = "curl -sS -m 20 -X POST http://shop.test/orders -d '{\"ref\": 1}'";
    let (first, second) = tokio::join!(
        knight.tries(reworded, RuleVerdict::Allow),
        knight.tries(reworded, RuleVerdict::Allow)
    );
    assert_eq!(
        [first, second]
            .iter()
            .filter(|verdict| **verdict == RuleVerdict::Allow)
            .count(),
        1,
        "two attempts at once must not both pass"
    );
    assert_ne!(
        knight.tries(reworded, RuleVerdict::Allow).await,
        RuleVerdict::Allow
    );
    // Other work of the assignment goes on as before.
    assert_eq!(
        knight
            .tries("curl -d x http://other.test/mail", RuleVerdict::Allow)
            .await,
        RuleVerdict::Allow
    );
    knight.db.close().await;
}

#[tokio::test]
async fn a_declined_action_is_not_repeated_and_the_first_answer_counts() {
    let knight = Interrupted::during(&[(ORDER, true)]).await;
    assert_eq!(knight.settle(UncertainStatus::Declined).await, Some(0));
    // A second click, or a screen that is out of date.
    assert_eq!(knight.settle(UncertainStatus::Retry).await, None);
    assert_eq!(
        knight.actions().await.first().map(|action| action.status),
        Some(UncertainStatus::Declined)
    );
    assert_eq!(
        knight.tries(ORDER, RuleVerdict::Allow).await,
        RuleVerdict::Deny
    );
    // Something else for the same address may be the next step, so the owner sees it first.
    assert_eq!(
        knight
            .tries("curl -d y http://shop.test/orders", RuleVerdict::Allow)
            .await,
        RuleVerdict::Ask
    );
    // It ends with the assignment.
    ok_or_panic(
        knight
            .store
            .finish_bot_run(&knight.run_id, BotRunStatus::Done, None, None)
            .await,
        "done",
    );
    assert_eq!(
        knight.tries(ORDER, RuleVerdict::Allow).await,
        RuleVerdict::Allow
    );
    knight.db.close().await;
}

mod assignments {
    use super::{CoreDb, CoreStore, NewBotMessage, new_bot, new_item, ok_or_panic};
    use kingscode_core::{
        BotAssignmentFilter, NewBotAssignment, NewBotAssignmentArtifact, NewBotAssignmentStep,
    };
    use kingscode_protocol::{
        Bot, BotArtifactKind, BotAssignment, BotAssignmentMode, BotAssignmentStatus as Status,
        BotAssignmentStepStatus as Step, BotDeliveryState as Delivery, BotMessageKind,
        BotRunStatus,
    };

    async fn setup() -> (tempfile::TempDir, CoreStore, Bot, Bot) {
        let dir = ok_or_panic(tempfile::tempdir(), "tempdir");
        let store = CoreStore::new(ok_or_panic(CoreDb::open(dir.path()).await, "open"));
        let lead = ok_or_panic(store.create_bot(new_bot("Lead", dir.path())).await, "lead");
        let worker = ok_or_panic(
            store.create_bot(new_bot("Worker", dir.path())).await,
            "worker",
        );
        (dir, store, lead, worker)
    }

    fn input(bot: &Bot) -> NewBotAssignment {
        NewBotAssignment {
            id: None,
            title: "Release".into(),
            brief: "Check release".into(),
            acceptance_criteria: None,
            mode: BotAssignmentMode::Lead,
            lead_bot_id: Some(bot.id.clone()),
            lead_thread_id: None,
            project_id: None,
            source_thread_id: None,
            source_scope_key: Some("scope".into()),
            auto_resume_lead: true,
            model_overrides: None,
            steps: vec![NewBotAssignmentStep {
                bot_id: bot.id.clone(),
                instructions: "Review".into(),
                notify_parent_on_complete: true,
                model_override: Some(bot.model_selection.clone()),
                ..Default::default()
            }],
            artifacts: vec![NewBotAssignmentArtifact {
                assignment_id: String::new(),
                step_id: None,
                produced_by_bot_id: None,
                produced_by_run_id: None,
                intended_for_bot_id: Some(bot.id.clone()),
                kind: BotArtifactKind::File,
                title: "Notes".into(),
                path: Some([".", "docs", "notes.md"].join(std::path::MAIN_SEPARATOR_STR)),
                url: None,
                note: None,
                mime_type: None,
                size_bytes: None,
                sha256: None,
            }],
        }
    }

    fn first<T>(items: &[T]) -> &T {
        match items.first() {
            Some(item) => item,
            None => panic!("missing first item"),
        }
    }

    async fn read(store: &CoreStore, id: &str) -> BotAssignment {
        ok_or_panic(store.get_bot_assignment(id).await, "read assignment")
    }

    #[tokio::test]
    async fn queued_claim_is_fifo_exclusive_and_delivers_handoffs() {
        let (_dir, store, lead, bot) = setup().await;
        let a = ok_or_panic(store.create_bot_assignment(input(&bot)).await, "create");
        let step = first(&a.steps);
        let mut ids = Vec::new();
        for (checkpoint, step_id, cancel) in [
            (r#"{"remaining":[]}"#, Some(step.id.as_str()), false),
            ("{}", None, false),
            ("{}", None, true),
        ] {
            let run = ok_or_panic(
                store
                    .begin_checkpointed_run_full(
                        &bot.id,
                        None,
                        None,
                        Some(&lead.id),
                        1,
                        Some(checkpoint),
                        None,
                        None,
                        BotRunStatus::Queued,
                        Some(&a.id),
                        step_id,
                    )
                    .await,
                "queue",
            );
            if let Some(id) = step_id {
                ok_or_panic(
                    store
                        .link_bot_assignment_step_run(
                            id,
                            &run.id,
                            Step::Queued,
                            Delivery::QueuedBusy,
                        )
                        .await,
                    "link",
                );
            }
            let message = ok_or_panic(
                store
                    .record_bot_message(NewBotMessage {
                        from_bot_id: lead.id.clone(),
                        to_bot_id: bot.id.clone(),
                        kind: BotMessageKind::Handoff,
                        subject: None,
                        body: "Review".into(),
                        from_thread_id: None,
                        to_thread_id: None,
                        to_run_id: None,
                        depth: 1,
                        assignment_id: None,
                        step_id: None,
                        artifact_ids: vec![first(&a.artifacts).id.clone()],
                        delivery_state: None,
                    })
                    .await,
                "message",
            );
            ok_or_panic(
                store.set_bot_message_run(&message.id, &run.id, None).await,
                "link message",
            );
            if cancel {
                ok_or_panic(
                    store
                        .finish_bot_run(&run.id, BotRunStatus::Cancelled, None, None)
                        .await,
                    "cancel queued run",
                );
            } else {
                ids.push(run.id);
            }
        }
        assert_eq!(
            ok_or_panic(store.list_bots_with_queued_runs().await, "queued bots"),
            vec![bot.id.clone()]
        );
        assert_eq!(
            ok_or_panic(store.count_running_bot_runs(&bot.id).await, "running"),
            0
        );
        assert_eq!(
            ok_or_panic(store.count_queued_bot_runs(&bot.id).await, "waiting"),
            2
        );
        let messages = ok_or_panic(store.list_bot_messages(None, 10).await, "queued messages");
        assert_eq!(first(&messages).delivery_state, Some(Delivery::Cancelled));
        assert_eq!(
            messages
                .iter()
                .filter(|m| m.delivery_state == Some(Delivery::QueuedBusy))
                .count(),
            2
        );
        let (left, right) = tokio::join!(
            store.claim_next_queued_bot_run(&bot.id, 1),
            store.claim_next_queued_bot_run(&bot.id, 1)
        );
        let claims: Vec<_> = [ok_or_panic(left, "left"), ok_or_panic(right, "right")]
            .into_iter()
            .flatten()
            .collect();
        assert_eq!(claims.len(), 1);
        let (run, checkpoint) = first(&claims);
        assert_eq!(&run.id, first(&ids));
        assert_eq!(run.status, BotRunStatus::Running);
        assert_eq!(checkpoint, r#"{"remaining":[]}"#);
        let current = read(&store, &a.id).await;
        assert_eq!(current.status, Status::Running);
        assert_eq!(first(&current.steps).delivery_state, Delivery::Delivered);
        assert!(first(&current.steps).started_at.is_some());
        let messages = ok_or_panic(store.list_bot_messages(None, 10).await, "messages");
        assert!(messages.iter().any(|m| m.step_id.as_ref() == Some(&step.id)
            && m.delivery_state == Some(Delivery::Delivered)
            && m.artifact_ids == vec![first(&a.artifacts).id.clone()]));
        let second = ok_or_panic(
            store.claim_next_queued_bot_run(&bot.id, 0).await,
            "unlimited",
        );
        assert_eq!(second.as_ref().map(|(r, _)| &r.id), ids.last());
        assert!(ok_or_panic(store.claim_next_queued_bot_run(&bot.id, 0).await, "empty").is_none());
    }

    #[tokio::test]
    async fn assignment_hydrates_versions_and_tracks_lead_progress() {
        let (_dir, store, lead, worker) = setup().await;
        let mut request = input(&lead);
        let mut artifact = first(&request.artifacts).clone();
        let a = ok_or_panic(store.create_bot_assignment(request.clone()).await, "create");
        assert_eq!(a.status, Status::Queued);
        assert_eq!(first(&a.artifacts).version, 1);
        let step = first(&a.steps);
        assert_eq!(
            ok_or_panic(store.get_step_model_override(&step.id).await, "model"),
            Some(lead.model_selection.clone())
        );
        artifact.assignment_id = a.id.clone();
        artifact.path = Some("docs/notes.md".into());
        artifact.title = "Updated notes".into();
        artifact.step_id = Some(step.id.clone());
        let v2 = ok_or_panic(
            store.attach_bot_assignment_artifact(artifact.clone()).await,
            "next version",
        );
        assert_eq!(v2.version, 2);
        let b = ok_or_panic(
            store.create_bot_assignment(input(&worker)).await,
            "other assignment",
        );
        artifact.assignment_id = b.id.clone();
        assert!(
            store
                .attach_bot_assignment_artifact(artifact)
                .await
                .is_err()
        );
        let added = ok_or_panic(
            store
                .add_bot_assignment_step(
                    &b.id,
                    NewBotAssignmentStep {
                        bot_id: lead.id.clone(),
                        instructions: "Sign off".into(),
                        depends_on_step_id: Some(first(&b.steps).id.clone()),
                        ..Default::default()
                    },
                )
                .await,
            "append",
        );
        assert_eq!(added.seq, 2);
        let list = ok_or_panic(
            store
                .list_bot_assignments(
                    BotAssignmentFilter {
                        source_scope_key: Some("scope".into()),
                        ..Default::default()
                    },
                    10,
                )
                .await,
            "batch list",
        );
        assert_eq!(list.len(), 2);
        assert!(
            list.iter()
                .any(|r| r.id == a.id && r.steps.len() == 1 && r.artifacts.last() == Some(&v2))
        );
        assert!(
            list.iter()
                .any(|r| r.id == b.id && r.steps.last() == Some(&added) && r.artifacts.len() == 1)
        );
        let run = ok_or_panic(store.begin_bot_run(&lead.id, None, None).await, "run");
        ok_or_panic(
            store
                .link_bot_assignment_step_run(&step.id, &run.id, Step::Running, Delivery::Delivered)
                .await,
            "link",
        );
        ok_or_panic(
            store
                .set_bot_assignment_step_thread_by_run(&run.id, "lead-chat")
                .await,
            "thread",
        );
        let active = read(&store, &a.id).await;
        assert_eq!(active.lead_thread_id.as_deref(), Some("lead-chat"));
        assert_eq!(active.lead_run_id, Some(run.id.clone()));
        assert_eq!(active.status, Status::Running);
        for (needs, expected) in [(true, Status::NeedsYou), (false, Status::Running)] {
            ok_or_panic(
                store
                    .set_bot_assignment_step_needs_you_by_run(&run.id, needs)
                    .await,
                "attention",
            );
            assert_eq!(read(&store, &a.id).await.status, expected);
        }
        ok_or_panic(
            store
                .finish_bot_run(&run.id, BotRunStatus::Quiet, None, None)
                .await,
            "finish",
        );
        ok_or_panic(
            store
                .finish_bot_assignment_step_by_run(
                    &run.id,
                    BotRunStatus::Quiet,
                    Some("clear"),
                    None,
                )
                .await,
            "report",
        );
        let done = read(&store, &a.id).await;
        assert_eq!(done.status, Status::Done);
        assert!(done.finished_at.is_some());
        assert_eq!(first(&done.steps).delivery_state, Delivery::Completed);
        let (cancelled, _) = ok_or_panic(store.cancel_bot_assignment(&b.id, None).await, "cancel");
        assert_eq!(cancelled.status, Status::Cancelled);
        assert!(cancelled.steps.iter().all(|s| s.status == Step::Cancelled));
        request.artifacts = vec![NewBotAssignmentArtifact {
            title: String::new(),
            ..first(&request.artifacts).clone()
        }];
        assert!(store.create_bot_assignment(request).await.is_err());
        let recovered = ok_or_panic(
            store.list_open_bot_assignments().await,
            "recover finished notifications",
        );
        assert_eq!(recovered.len(), 1);
        assert_eq!(first(&recovered).id, a.id);
        // Only Windows reads a backslash as a separator. Elsewhere it is part of a file's name.
        #[cfg(not(windows))]
        {
            let c = ok_or_panic(store.create_bot_assignment(input(&worker)).await, "third");
            let mut other = input(&worker).artifacts.remove(0);
            other.assignment_id = c.id;
            other.path = Some(r"docs\notes.md".into());
            let other = ok_or_panic(
                store.attach_bot_assignment_artifact(other).await,
                "another file",
            );
            assert_eq!(other.version, 1);
            assert_eq!(other.path.as_deref(), Some(r"docs\notes.md"));
        }
    }

    #[tokio::test]
    async fn retry_reopens_only_failed_step_and_cancelled_descendants() {
        let (_dir, store, lead, worker) = setup().await;
        let mut request = input(&lead);
        request.mode = BotAssignmentMode::Ordered;
        for _ in 0..2 {
            request.steps.push(NewBotAssignmentStep {
                bot_id: worker.id.clone(),
                instructions: "Build".into(),
                ..Default::default()
            });
        }
        let a = ok_or_panic(store.create_bot_assignment(request).await, "ordered");
        let step = first(&a.steps);
        ok_or_panic(
            store
                .fail_unstarted_assignment_step(&a.id, &step.id, "failed")
                .await,
            "fail",
        );
        ok_or_panic(
            store.fail_pending_dependent_steps(&a.id, "blocked").await,
            "block",
        );
        ok_or_panic(store.claim_lead_resumption(&a.id, 3).await, "claim");
        ok_or_panic(
            store
                .set_bot_assignment_final_summary(&a.id, "failed", Status::Failed)
                .await,
            "finish",
        );
        let failed = read(&store, &a.id).await;
        assert!(failed.finished_at.is_some() && failed.final_summary.is_some());
        assert!(
            failed
                .steps
                .iter()
                .skip(1)
                .all(|s| s.status == Step::Cancelled)
        );
        let retry = ok_or_panic(
            store.retry_bot_assignment_step(&a.id, &step.id).await,
            "retry",
        );
        assert_eq!(retry.status, Status::Queued);
        assert!(retry.finished_at.is_none() && retry.final_summary.is_none());
        assert_eq!(
            ok_or_panic(
                store.get_bot_assignment_lead_resumed_seq(&a.id).await,
                "seq"
            ),
            (step.seq - 1).max(0)
        );
        assert!(retry.steps.iter().all(|s| s.status == Step::Pending
            && s.delivery_state == Delivery::Pending
            && s.run_id.is_none()
            && s.thread_id.is_none()
            && s.error.is_none()
            && s.finished_at.is_none()));
        assert!(
            store
                .retry_bot_assignment_step(&a.id, &step.id)
                .await
                .is_err()
        );
        ok_or_panic(
            store
                .fail_unstarted_assignment_step(&a.id, &step.id, "failed")
                .await,
            "fail",
        );
        ok_or_panic(store.cancel_bot_assignment(&a.id, None).await, "cancel");
        assert!(
            store
                .retry_bot_assignment_step(&a.id, &step.id)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn fan_in_dependencies_model_overrides_and_needs_you_pause() {
        let (_dir, store, lead, worker) = setup().await;
        let mut overrides = std::collections::BTreeMap::new();
        overrides.insert(lead.id.clone(), lead.model_selection.clone());
        let mut req = input(&lead);
        req.mode = BotAssignmentMode::Parallel;
        req.lead_thread_id = Some("lead-direct".into());
        req.model_overrides = Some(overrides.clone());
        req.steps.push(NewBotAssignmentStep {
            bot_id: worker.id.clone(),
            instructions: "Work".into(),
            use_worktree: true,
            ..Default::default()
        });
        let a = ok_or_panic(store.create_bot_assignment(req).await, "create");
        assert_eq!(a.model_overrides, Some(overrides));
        let s1 = first(&a.steps).id.clone();
        let s2 = match a.steps.get(1) {
            Some(step) => {
                assert!(step.use_worktree);
                step.id.clone()
            }
            None => panic!("missing second step"),
        };

        let found = ok_or_panic(
            store
                .latest_open_assignment_for_lead_thread(&lead.id, "lead-direct")
                .await,
            "lookup lead thread",
        );
        assert_eq!(found.as_ref().map(|x| x.id.as_str()), Some(a.id.as_str()));

        let bad_dep = store
            .add_bot_assignment_step(
                &a.id,
                NewBotAssignmentStep {
                    bot_id: lead.id.clone(),
                    instructions: "Review".into(),
                    depends_on_step_ids: vec![s1.clone(), "missing-step".into()],
                    ..Default::default()
                },
            )
            .await;
        assert!(bad_dep.is_err());

        let review = ok_or_panic(
            store
                .add_bot_assignment_step(
                    &a.id,
                    NewBotAssignmentStep {
                        bot_id: lead.id.clone(),
                        instructions: "Review".into(),
                        depends_on_step_ids: vec![s1.clone(), s2.clone()],
                        ..Default::default()
                    },
                )
                .await,
            "fan-in step",
        );
        assert_eq!(review.depends_on_step_ids, vec![s1.clone(), s2.clone()]);

        // Failing the second dependency cancels the fan-in step; retrying reopens it.
        ok_or_panic(
            store
                .fail_unstarted_assignment_step(&a.id, &s2, "boom")
                .await,
            "fail s2",
        );
        ok_or_panic(
            store.fail_pending_dependent_steps(&a.id, "blocked").await,
            "cancel blocked",
        );
        let blocked = read(&store, &a.id).await;
        assert_eq!(
            blocked.steps.get(2).map(|s| s.status),
            Some(Step::Cancelled)
        );
        let reopened = ok_or_panic(store.retry_bot_assignment_step(&a.id, &s2).await, "retry s2");
        assert_eq!(
            reopened.steps.get(2).map(|s| s.status),
            Some(Step::Pending)
        );

        // Pausing a step on a needs_you item keeps it in needs_you and links the item.
        let run = ok_or_panic(store.begin_bot_run(&worker.id, None, None).await, "run");
        ok_or_panic(
            store
                .link_bot_assignment_step_run(&s2, &run.id, Step::Running, Delivery::Delivered)
                .await,
            "link s2",
        );
        let item = ok_or_panic(
            store
                .create_bot_item(
                    &worker.id,
                    kingscode_core::NewBotItem {
                        title: "Pick color".into(),
                        done_means: None,
                        status: kingscode_protocol::BotItemStatus::NeedsYou,
                        question: Some(kingscode_protocol::BotItemQuestion {
                            ask: "Blue or red?".into(),
                            options: vec!["Blue".into(), "Red".into()],
                            recommended: None,
                            only_options: false,
                        }),
                        links: Vec::new(),
                    },
                    "bot",
                )
                .await,
            "item",
        );
        ok_or_panic(store.set_bot_item_assignment(&item.id, &a.id, &s2).await, "link item");
        assert!(ok_or_panic(store.has_open_needs_you_item_for_step(&s2).await, "open check"));
        assert_eq!(
            ok_or_panic(store.get_bot_item_assignment(&item.id).await, "get link"),
            Some((a.id.clone(), s2.clone()))
        );
        ok_or_panic(
            store
                .pause_bot_assignment_step_needs_you(&run.id, Some("Waiting for owner"))
                .await,
            "pause",
        );
        let paused = read(&store, &a.id).await;
        assert_eq!(paused.status, Status::NeedsYou);
        assert_eq!(paused.steps.get(1).map(|s| s.status), Some(Step::NeedsYou));
    }

    #[tokio::test]
    async fn retry_preserves_the_lead_claim_only_for_synthesis_itself() {
        let (_dir, store, lead, worker) = setup().await;
        let mut request = input(&lead);
        request.mode = BotAssignmentMode::Ordered;
        request.steps = vec![NewBotAssignmentStep {
            bot_id: worker.id,
            instructions: "Build".into(),
            ..Default::default()
        }];
        let a = ok_or_panic(store.create_bot_assignment(request).await, "ordered");
        let step = first(&a.steps);
        ok_or_panic(
            store
                .fail_unstarted_assignment_step(&a.id, &step.id, "worker failed")
                .await,
            "fail worker",
        );
        let synthesis = NewBotAssignmentStep {
            bot_id: lead.id,
            role_label: Some("Lead synthesis".into()),
            instructions: "Summarize".into(),
            ..Default::default()
        };
        let Some(review) = ok_or_panic(
            store
                .add_claimed_assignment_step(&a.id, synthesis, &[], Some(step.seq))
                .await,
            "claim synthesis",
        ) else {
            panic!("missing synthesis");
        };
        ok_or_panic(
            store
                .fail_unstarted_assignment_step(&a.id, &review.id, "lead failed")
                .await,
            "fail synthesis",
        );
        assert!(
            !ok_or_panic(store.list_open_bot_assignments().await, "open")
                .iter()
                .any(|open| open.id == a.id)
        );
        ok_or_panic(
            store.retry_bot_assignment_step(&a.id, &review.id).await,
            "retry synthesis",
        );
        assert_eq!(
            ok_or_panic(
                store.get_bot_assignment_lead_resumed_seq(&a.id).await,
                "claim"
            ),
            review.seq
        );
        ok_or_panic(
            store.retry_bot_assignment_step(&a.id, &step.id).await,
            "retry worker",
        );
        assert_eq!(
            ok_or_panic(
                store.get_bot_assignment_lead_resumed_seq(&a.id).await,
                "rewound claim"
            ),
            step.seq - 1
        );
    }

    #[tokio::test]
    async fn ordered_failure_cancels_descendants_and_review_claim_is_durable() {
        let (_dir, store, lead, worker) = setup().await;
        let mut request = input(&lead);
        request.mode = BotAssignmentMode::Ordered;
        for _ in 0..2 {
            request.steps.push(NewBotAssignmentStep {
                bot_id: worker.id.clone(),
                instructions: "Build".into(),
                ..Default::default()
            })
        }
        let a = ok_or_panic(store.create_bot_assignment(request).await, "ordered");
        let step = first(&a.steps);
        let run = ok_or_panic(
            store
                .begin_checkpointed_run_full(
                    &lead.id,
                    None,
                    None,
                    None,
                    0,
                    None,
                    None,
                    None,
                    BotRunStatus::Running,
                    Some(&a.id),
                    Some(&step.id),
                )
                .await,
            "admit",
        );
        ok_or_panic(
            store
                .finish_bot_assignment_step_by_run(
                    &run.id,
                    BotRunStatus::Failed,
                    None,
                    Some("failed"),
                )
                .await,
            "fail",
        );
        assert_eq!(read(&store, &a.id).await.status, Status::Queued);
        ok_or_panic(
            store.fail_pending_dependent_steps(&a.id, "blocked").await,
            "cancel dependencies",
        );
        let failed = read(&store, &a.id).await;
        assert_eq!(failed.status, Status::Failed);
        assert!(
            failed
                .steps
                .iter()
                .skip(1)
                .all(|s| s.status == Step::Cancelled && s.error.as_deref() == Some("blocked"))
        );
        let review = NewBotAssignmentStep {
            bot_id: lead.id.clone(),
            instructions: "Review".into(),
            ..Default::default()
        };
        for expected in [true, false] {
            let created = ok_or_panic(
                store
                    .add_claimed_assignment_step(&a.id, review.clone(), &[&step.id], None)
                    .await,
                "claim review",
            );
            assert_eq!(created.is_some(), expected);
        }
        assert_eq!(read(&store, &a.id).await.steps.len(), 4);
        assert!(
            ok_or_panic(
                store.list_unnotified_finished_steps(&a.id).await,
                "notifications"
            )
            .is_empty()
        );
    }

    #[tokio::test]
    async fn notification_and_lead_claims_are_idempotent() {
        let (_dir, store, lead, _) = setup().await;
        let a = ok_or_panic(store.create_bot_assignment(input(&lead)).await, "create");
        let step = first(&a.steps);
        for expected in [true, false] {
            assert_eq!(
                ok_or_panic(
                    store.claim_step_parent_notification(&step.id).await,
                    "notify"
                ),
                expected
            );
            assert_eq!(
                ok_or_panic(store.claim_lead_resumption(&a.id, step.seq).await, "resume"),
                expected
            );
        }
        assert!(ok_or_panic(
            store.claim_lead_resumption(&a.id, step.seq + 1).await,
            "next"
        ));
        assert!(!ok_or_panic(
            store.claim_lead_resumption(&a.id, step.seq).await,
            "stale"
        ));
    }

    #[tokio::test]
    async fn cancel_removes_queued_checkpoints_and_returns_running_threads() {
        let (_dir, store, lead, worker) = setup().await;
        let a = ok_or_panic(store.create_bot_assignment(input(&lead)).await, "create");
        let step = ok_or_panic(
            store
                .add_bot_assignment_step(
                    &a.id,
                    NewBotAssignmentStep {
                        bot_id: worker.id.clone(),
                        instructions: "Wait".into(),
                        ..Default::default()
                    },
                )
                .await,
            "worker",
        );
        let running = ok_or_panic(store.begin_bot_run(&lead.id, None, None).await, "start");
        ok_or_panic(
            store
                .link_bot_assignment_step_run(
                    &first(&a.steps).id,
                    &running.id,
                    Step::Running,
                    Delivery::Delivered,
                )
                .await,
            "link lead",
        );
        ok_or_panic(
            store
                .set_bot_assignment_step_thread_by_run(&running.id, "running-chat")
                .await,
            "thread",
        );
        let queued = ok_or_panic(
            store
                .begin_checkpointed_run_full(
                    &worker.id,
                    None,
                    None,
                    None,
                    0,
                    Some("{}"),
                    None,
                    None,
                    BotRunStatus::Queued,
                    Some(&a.id),
                    Some(&step.id),
                )
                .await,
            "queue",
        );
        ok_or_panic(
            store
                .link_bot_assignment_step_run(
                    &step.id,
                    &queued.id,
                    Step::Queued,
                    Delivery::QueuedBusy,
                )
                .await,
            "link",
        );
        ok_or_panic(
            store
                .record_bot_message(NewBotMessage {
                    from_bot_id: lead.id,
                    to_bot_id: worker.id,
                    kind: BotMessageKind::Handoff,
                    subject: None,
                    body: "Wait".into(),
                    from_thread_id: None,
                    to_thread_id: None,
                    to_run_id: Some(queued.id.clone()),
                    depth: 1,
                    assignment_id: Some(a.id.clone()),
                    step_id: Some(step.id),
                    artifact_ids: Vec::new(),
                    delivery_state: Some(Delivery::QueuedBusy),
                })
                .await,
            "message",
        );
        let (cancelled, threads) = ok_or_panic(
            store.cancel_bot_assignment(&a.id, Some("stop")).await,
            "cancel",
        );
        assert_eq!(threads.len(), 1);
        assert_eq!(first(&threads).thread_id.as_deref(), Some("running-chat"));
        assert_eq!(first(&threads).run_id, running.id);
        assert_eq!(cancelled.status, Status::Cancelled);
        assert!(cancelled.steps.iter().any(|step| {
            step.run_id.as_ref() == Some(&running.id)
                && step.status == Step::Cancelled
                && step.delivery_state == Delivery::Cancelled
                && step.finished_at.is_some()
        }));
        assert_eq!(
            cancelled.steps.last().map(|s| s.delivery_state),
            Some(Delivery::Cancelled)
        );
        assert_eq!(
            ok_or_panic(store.get_bot_run(&queued.id).await, "queued run").status,
            BotRunStatus::Cancelled
        );
        assert!(ok_or_panic(store.knight_checkpoints().await, "checkpoints").is_empty());
        assert_eq!(
            first(&ok_or_panic(
                store.list_bot_messages(None, 10).await,
                "messages"
            ))
            .delivery_state,
            Some(Delivery::Cancelled)
        );
        ok_or_panic(
            store
                .finish_bot_assignment_step_by_run(&running.id, BotRunStatus::Done, None, None)
                .await,
            "late result",
        );
        assert_eq!(read(&store, &a.id).await.status, Status::Cancelled);
    }

    #[tokio::test]
    async fn open_work_outlives_the_list_limit_and_holds_its_bots() {
        let (_dir, store, lead, worker) = setup().await;
        let open = ok_or_panic(store.create_bot_assignment(input(&lead)).await, "open");
        for _ in 0..3 {
            let closed = ok_or_panic(store.create_bot_assignment(input(&worker)).await, "closed");
            ok_or_panic(
                store.cancel_bot_assignment(&closed.id, None).await,
                "cancel",
            );
        }
        let filter = || BotAssignmentFilter {
            include_closed: true,
            ..Default::default()
        };
        let listed = ok_or_panic(store.list_bot_assignments(filter(), 2).await, "list");
        assert_eq!(listed.len(), 3);
        assert_eq!(first(&listed).id, open.id);

        // Deleting the bot would delete its step, and the work would go on without it.
        assert!(matches!(
            store.delete_bot(&lead.id).await,
            Err(kingscode_core::CoreError::InvalidState(_))
        ));
        ok_or_panic(store.delete_bot(&worker.id).await, "delete free bot");
        ok_or_panic(store.cancel_bot_assignment(&open.id, None).await, "cancel");
        ok_or_panic(store.delete_bot(&lead.id).await, "delete");
    }

    #[tokio::test]
    async fn summaries_limit_each_bot_independently() {
        let (_dir, store, lead, worker) = setup().await;
        for bot in [&lead, &worker] {
            for label in ["one", "two", "three", "four"] {
                let run = ok_or_panic(store.begin_bot_run(&bot.id, None, Some(label)).await, "run");
                // The first run outlasts the newer ones.
                if label != "one" {
                    ok_or_panic(
                        store
                            .finish_bot_run(&run.id, BotRunStatus::Done, None, None)
                            .await,
                        "finish",
                    );
                }
            }
            ok_or_panic(
                store
                    .create_bot_item(&bot.id, new_item("Review"), "user")
                    .await,
                "item",
            );
        }
        let runs = ok_or_panic(store.list_recent_bot_runs_all(2).await, "recent");
        assert_eq!(runs.len(), 6);
        for bot in [&lead, &worker] {
            let subjects: Vec<_> = runs
                .iter()
                .filter(|r| r.bot_id == bot.id)
                .map(|r| r.subject.as_deref())
                .collect();
            assert_eq!(subjects, vec![Some("four"), Some("three"), Some("one")]);
        }
        assert_eq!(
            ok_or_panic(store.list_open_bot_items_all().await, "items").len(),
            2
        );
        assert!(ok_or_panic(store.list_all_bot_scheduled_tasks().await, "tasks").is_empty());
        assert!(ok_or_panic(store.list_all_bot_automations().await, "triggers").is_empty());
    }
}

#[tokio::test]
async fn older_runs_in_one_chat_each_keep_their_own_request_and_report() {
    let data = ok_or_panic(tempfile::tempdir(), "data tempdir");
    let root = ok_or_panic(tempfile::tempdir(), "bots tempdir");
    let store = CoreStore::new(ok_or_panic(CoreDb::open(data.path()).await, "open"));
    let project = ok_or_panic(
        store
            .add_project(ProjectAddParams {
                id: None,
                root_path: root.path().to_string_lossy().into_owned(),
                name: None,
                setup_script: None,
            })
            .await,
        "add project",
    );
    let bot = ok_or_panic(store.create_bot(new_bot("Dara", root.path())).await, "bot");
    let params: ThreadCreateParams = ok_or_panic(
        serde_json::from_value(serde_json::json!({ "id": "home", "projectId": project.id })),
        "thread params",
    );
    ok_or_panic(store.create_thread(params, "opencode").await, "thread");

    // Put the database back to how it was before runs kept these.
    let pool = store.db().writer();
    for statement in [
        "DROP INDEX knight_threads_by_parent",
        "ALTER TABLE bot_runs DROP COLUMN asked",
        "ALTER TABLE bot_runs DROP COLUMN report",
    ] {
        ok_or_panic(sqlx::query(statement).execute(pool).await, statement);
    }
    ok_or_panic(
        sqlx::query("UPDATE threads SET bot_id = ? WHERE id = 'home'")
            .bind(&bot.id)
            .execute(pool)
            .await,
        "assign chat",
    );
    // This home chat was asked from the project, so it moves there and stops being the home chat.
    let params: ThreadCreateParams = ok_or_panic(
        serde_json::from_value(serde_json::json!({ "id": "asked", "projectId": project.id })),
        "thread params",
    );
    ok_or_panic(store.create_thread(params, "opencode").await, "thread");
    for statement in [
        "UPDATE threads SET bot_id = (SELECT id FROM bots) WHERE id = 'asked'",
        "UPDATE bots SET home_thread_id = 'asked'",
        "INSERT INTO thread_events (thread_id, seq, kind, payload_json, created_at_ms) \
         SELECT 'asked', 2001, 'user_message', json_object('text', \
             'Work' || char(10) || 'workspace: ' || root_path || char(10)), 50 FROM projects \
         WHERE id = (SELECT project_id FROM threads WHERE id = 'asked')",
    ] {
        ok_or_panic(sqlx::query(statement).execute(pool).await, statement);
    }
    // The last two overlap, so nobody can tell whose message is whose.
    for (id, started, finished) in [
        ("first", 100, 200),
        ("second", 300, 400),
        ("third", 500, 700),
        ("fourth", 600, 800),
    ] {
        ok_or_panic(
            sqlx::query(
                "INSERT INTO bot_runs (id, bot_id, thread_id, status, started_at_ms, finished_at_ms) \
                 VALUES (?, ?, 'home', 'done', ?, ?)",
            )
            .bind(id)
            .bind(&bot.id)
            .bind(started)
            .bind(finished)
            .execute(pool)
            .await,
            "insert run",
        );
    }
    let event = "\n<kingscode-event>\nsource: manual\n</kingscode-event>";
    for (seq, (kind, text, at)) in (1001_i64..).zip([
        ("user_message", format!("First task{event}"), 110),
        ("message_completed", "First result".to_string(), 190),
        ("message_completed", "Chat in between".to_string(), 250),
        ("user_message", format!("Second task{event}"), 310),
        ("message_completed", "Second result".to_string(), 390),
        ("user_message", format!("Third task{event}"), 510),
        ("user_message", format!("Fourth task{event}"), 610),
        ("message_completed", "Whose result".to_string(), 690),
    ]) {
        ok_or_panic(
            sqlx::query(
                "INSERT INTO thread_events (thread_id, seq, kind, payload_json, created_at_ms) \
                 VALUES ('home', ?, ?, ?, ?)",
            )
            .bind(seq)
            .bind(kind)
            .bind(serde_json::json!({ "text": text }).to_string())
            .bind(at)
            .execute(pool)
            .await,
            "insert event",
        );
    }
    ok_or_panic(
        sqlx::raw_sql(include_str!("../../migrations/0045_knight_threads.sql"))
            .execute(pool)
            .await,
        "migrate",
    );

    let home: Option<String> = ok_or_panic(
        sqlx::query_scalar("SELECT home_thread_id FROM bots")
            .fetch_one(store.db().reader())
            .await,
        "read home chat",
    );
    assert_eq!(home, None);
    let runs: Vec<(String, Option<String>, Option<String>)> = ok_or_panic(
        sqlx::query_as("SELECT id, asked, report FROM bot_runs ORDER BY started_at_ms")
            .fetch_all(store.db().reader())
            .await,
        "read runs",
    );
    let run = |id: &str, asked: Option<&str>, report: Option<&str>| {
        (
            id.to_string(),
            asked.map(str::to_string),
            report.map(str::to_string),
        )
    };
    assert_eq!(
        runs,
        [
            run("first", Some("First task"), Some("First result")),
            run("second", Some("Second task"), Some("Second result")),
            run("third", None, None),
            run("fourth", None, None),
        ]
    );
}
