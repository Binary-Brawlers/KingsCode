/**
 * Where you give knights work: pick who, say what and in which project. The work is a thread of
 * that project, the same as when you mention them in a new chat.
 */
import { type ModelSelection, ThreadId } from "@kingscode/contracts";
import type { Bot, BotAssignmentMode } from "@kingscode/protocol";
import { useGT, useMessages } from "gt-react";
import { SlidersHorizontalIcon } from "@phosphor-icons/react";
import { type Ref, useEffect, useId, useRef, useState } from "react";

import { isKingsCodeDaemonActive } from "@kingscode/client/daemonBootstrap";
import { getKingsCodeDaemonClient } from "../../client/webDaemonClient";
import { cn } from "../../lib/utils";
import { inferLeadKnight, inferSummonMode } from "../chat/composerBotMentions";
import { KnightCrown, KnightExecutionSummary, KnightModeSwitch } from "./KnightAssignmentControls";
import { leadBrief, recordableSubject, teamBrief } from "../chat/knightTasks";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useProjects } from "../../state/entities";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { useBotDirectory } from "./BotDirectory";
import { BotQuickModelButton } from "./BotQuickModelButton";
import { modelSelectionFromTask, taskModelSelection } from "./botModel.logic";
import { exampleTasks } from "./knightDesk.logic";
import { createBotAssignment } from "./useBots";

export function GiveWork({
  knights,
  chosen,
  onChoose,
  offline,
  showExamples,
  onGiven,
  textRef,
}: {
  /** Whom you can choose. With one knight the choice is left out. */
  readonly knights: ReadonlyArray<Bot>;
  readonly chosen: ReadonlyArray<string>;
  readonly onChoose?: (ids: ReadonlyArray<string>) => void;
  readonly offline: boolean;
  /** For knights that never had work. */
  readonly showExamples: boolean;
  readonly onGiven?: () => void;
  readonly textRef?: Ref<HTMLTextAreaElement>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const taskId = useId();
  const [task, setTask] = useState("");
  const [options, setOptions] = useState(false);
  const [models, setModels] = useState<ReadonlyMap<string, ModelSelection>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [given, setGiven] = useState<{ message: string; threadId: string | null } | null>(null);
  const navigate = useNavigate();
  const { environmentId } = useBotDirectory();
  const everyProject = useProjects();
  const [savedProject, setSavedProject] = useLocalStorage(
    "kingscode:knights:project",
    null,
    Schema.NullOr(Schema.String),
  );
  const [criteria, setCriteria] = useState("");
  const [mode, setMode] = useState<BotAssignmentMode>();
  const [manualLead, setManualLead] = useState<string>();
  const [leadSummarizes, setLeadSummarizes] = useState(true);
  const team = chosen.flatMap((id) => knights.find((bot) => bot.id === id) ?? []);
  const inferredLead = inferLeadKnight(task, team);
  const inferredMode = inferSummonMode(task, team, inferredLead);
  const effectiveMode = team.length > 1 && mode ? mode : inferredMode.mode;
  const lead = team.find((bot) => bot.id === manualLead) ?? inferredLead?.bot ?? team[0];
  const names = team.map((bot) => bot.name).join(gt(" and "));
  const projects = everyProject.filter(
    (project) =>
      project.environmentId === environmentId &&
      !project.isScratch &&
      team.every((bot) => bot.projectIds.length === 0 || bot.projectIds.includes(project.id)),
  );
  // Until you choose, your only project is the obvious one. An empty choice means no project.
  const wantedProject = savedProject ?? (projects.length === 1 ? projects[0]!.id : null);
  const projectId = projects.some(({ id }) => id === wantedProject) ? wantedProject : null;
  const mustChoose = projectId === null && team.some((bot) => bot.projectIds.length > 0);

  const lastWarmedRef = useRef<string | null>(null);
  const target = effectiveMode === "lead" ? lead : team[0];
  const override = target && models.get(target.id);
  const agentId = target
    ? taskModelSelection(override ?? modelSelectionFromTask(target.modelSelection)).agentId
    : undefined;
  const hasTask = task.trim().length > 0;
  useEffect(() => {
    if (offline || !hasTask || !agentId || !isKingsCodeDaemonActive()) {
      lastWarmedRef.current = null;
      return;
    }
    const key = [agentId, projectId].join(":");
    if (lastWarmedRef.current === key) return;
    const timer = window.setTimeout(() => {
      lastWarmedRef.current = key;
      void getKingsCodeDaemonClient()
        .request("agent.warm", { agentId, ...(projectId ? { projectId } : {}) })
        .catch(() => undefined);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [agentId, hasTask, offline, projectId]);

  const give = async () => {
    const wanted = task.trim();
    if (!wanted || busy || offline || team.length === 0 || mustChoose) return;
    setBusy(true);
    setError(null);
    setGiven(null);
    try {
      const coordinate = effectiveMode === "lead";
      const resume = Boolean(lead) && (coordinate || (team.length > 1 && leadSummarizes));
      const participants = coordinate && lead ? [lead] : team;
      const modelOverrides: Record<string, ReturnType<typeof taskModelSelection>> = {};
      for (const bot of team) {
        const chosen = models.get(bot.id);
        if (chosen) modelOverrides[bot.id] = taskModelSelection(chosen);
      }
      const leadInstructions =
        coordinate && lead
          ? leadBrief(
              wanted,
              lead,
              team.filter((bot) => bot.id !== lead.id),
            )
          : undefined;
      const assignment = await createBotAssignment({
        title: recordableSubject(wanted),
        brief: wanted,
        ...(projectId ? { projectId } : {}),
        ...(criteria.trim() ? { acceptanceCriteria: criteria.trim() } : {}),
        mode: effectiveMode,
        ...(resume && lead ? { leadBotId: lead.id } : {}),
        autoResumeLead: resume,
        ...(Object.keys(modelOverrides).length > 0 ? { modelOverrides } : {}),
        steps: participants.map((bot) => {
          const model = models.get(bot.id);
          return {
            botId: bot.id,
            ...(team.length > 1 && bot.id === lead?.id ? { roleLabel: "Lead" } : {}),
            instructions:
              leadInstructions ??
              teamBrief(wanted, wanted, bot, team, effectiveMode === "ordered", lead?.id),
            ...(model ? { modelOverride: taskModelSelection(model) } : {}),
          };
        }),
      });
      if (assignment.status === "failed") {
        setError(assignment.steps.find((s) => s.error)?.error ?? gt("Could not start assignment"));
        return;
      }
      const started = participants.map((bot) => bot.name).join(gt(" and "));
      setGiven({
        threadId: projectId ? (assignment.steps.find((s) => s.threadId)?.threadId ?? null) : null,
        message:
          assignment.steps.some((s) => s.status === "queued") || assignment.status === "queued"
            ? gt("{names} queued — will start when free", { names: started })
            : gt("{names} started", { names: started }),
      });
      setTask("");
      setCriteria("");
      setMode(undefined);
      setManualLead(undefined);
      setLeadSummarizes(true);
      setModels(new Map());
      onGiven?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void give();
      }}
    >
      {knights.length > 1 && onChoose ? (
        <fieldset className="flex flex-wrap items-center gap-1.5">
          <legend className="sr-only">{gt("Who should do it?")}</legend>
          {knights.map((bot) => {
            const on = chosen.includes(bot.id);
            return (
              <div
                key={bot.id}
                className={cn(
                  "inline-flex max-w-full items-center rounded-full",
                  on && "bg-background shadow-sm",
                  team.length > 1 && lead?.id === bot.id && "ring-1 ring-primary/40",
                )}
              >
                <button
                  type="button"
                  aria-pressed={on}
                  className={cn(
                    "flex min-w-0 items-center gap-1.5 rounded-full py-1 pr-3 pl-1 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    on
                      ? "font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => {
                    setGiven(null);
                    setManualLead(undefined);
                    setMode(undefined);
                    onChoose(on ? chosen.filter((id) => id !== bot.id) : [...chosen, bot.id]);
                  }}
                >
                  <BotKnight bot={bot} className="size-9" />
                  <span className="truncate">{bot.name}</span>
                </button>
                {on && team.length > 1 && (
                  <KnightCrown
                    bot={bot}
                    active={lead?.id === bot.id}
                    autoReason={
                      !manualLead &&
                      (inferredLead?.source === "prompt" || inferredLead?.source === "profile")
                        ? inferredLead.reason
                        : undefined
                    }
                    disabled={busy}
                    onSelect={setManualLead}
                  />
                )}
              </div>
            );
          })}
        </fieldset>
      ) : null}
      {team.length > 1 && lead && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <KnightModeSwitch
            mode={effectiveMode}
            auto={!mode && inferredMode.source === "prompt"}
            disabled={busy}
            onChange={setMode}
          />
          <label className="flex items-center gap-1.5 text-muted-foreground">
            <input
              type="checkbox"
              className="accent-primary"
              checked={effectiveMode === "lead" || leadSummarizes}
              disabled={busy || effectiveMode === "lead"}
              onChange={(e) => setLeadSummarizes(e.target.checked)}
            />
            {gt("Lead summarizes ({name})", { name: lead.name })}
          </label>
        </div>
      )}
      <label htmlFor={taskId} className="sr-only">
        {gt("Task")}
      </label>
      <div className="flex items-end gap-2">
        <Textarea
          ref={textRef}
          id={taskId}
          rows={1}
          className="min-w-0 flex-1"
          value={task}
          disabled={busy || offline}
          placeholder={
            team.length === 0
              ? gt("Choose a knight first")
              : gt("What should {names} do?", { names })
          }
          onChange={(event) => {
            setTask(event.target.value);
            setGiven(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void give();
            }
          }}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={gt("Task options")}
          title={gt("Task options")}
          aria-expanded={options}
          onClick={() => setOptions(!options)}
        >
          <SlidersHorizontalIcon />
        </Button>
        <Button
          type="submit"
          disabled={busy || offline || team.length === 0 || mustChoose || !task.trim()}
        >
          {busy ? gt("Starting…") : gt("Give work")}
        </Button>
      </div>
      {showExamples && lead && team.length === 1 && task === "" ? (
        <ul aria-label={gt("Examples")} className="flex flex-wrap gap-x-4 gap-y-1">
          {exampleTasks(lead, messages).map((example) => (
            <li key={example}>
              <button
                type="button"
                className="rounded text-left text-xs text-muted-foreground underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setTask(example)}
              >
                {example}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {options && team.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <label className="flex w-full items-center gap-2">
            {gt("Done means")}
            <input
              className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-foreground"
              disabled={busy}
              placeholder={gt("Optional acceptance criteria")}
              value={criteria}
              onChange={(e) => setCriteria(e.target.value)}
            />
          </label>
          {gt("Model for this task")}
          {/* In lead mode only the lead's run starts here. The lead picks the others' models. */}
          {(effectiveMode === "lead" && lead ? [lead] : team).map((bot) => (
            <span key={bot.id} className="flex items-center gap-1.5">
              {team.length > 1 ? bot.name : null}
              <BotQuickModelButton
                bot={bot}
                mode="override"
                disabled={busy}
                override={models.get(bot.id) ?? null}
                overrideSource={models.has(bot.id) ? "manual" : null}
                onOverrideChange={(next) =>
                  setModels((current) => {
                    const updated = new Map(current);
                    if (next) updated.set(bot.id, next);
                    else updated.delete(bot.id);
                    return updated;
                  })
                }
              />
            </span>
          ))}
        </div>
      ) : null}
      {team.length === 0 ? null : (
        <label className="flex w-fit items-center gap-2 text-xs text-muted-foreground">
          {gt("Project")}
          <Select value={projectId ?? ""} onValueChange={(value) => setSavedProject(value)}>
            <SelectTrigger size="sm" className="w-48" disabled={busy}>
              <SelectValue>
                {(value: string | null) =>
                  projects.find(({ id }) => id === value)?.title ?? gt("Choose a project")
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
              <SelectItem value="">{gt("No project")}</SelectItem>
            </SelectPopup>
          </Select>
        </label>
      )}
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {given !== null ? (
          <>
            {given.message}{" "}
            {given.threadId !== null && environmentId !== null ? (
              <button
                type="button"
                className="rounded underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId, threadId: ThreadId.make(given.threadId!) },
                  })
                }
              >
                {gt("Open the thread")}
              </button>
            ) : null}
          </>
        ) : projectId === null ? (
          gt("Without a project, the work shows on the knight's page only.")
        ) : lead ? (
          team.length > 1 ? (
            <KnightExecutionSummary
              team={team}
              lead={lead}
              mode={effectiveMode}
              summarizes={leadSummarizes}
            />
          ) : (
            gt("You can also write @{slug} in any thread.", { slug: lead.slug })
          )
        ) : null}
      </p>
      {error === null ? null : (
        <p role="alert" className="text-xs whitespace-pre-line text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
