/**
 * Where you give knights work: pick who, say what and in which project. The work is a thread of
 * that project, the same as when you mention them in a new chat.
 */
import { type ModelSelection, ThreadId } from "@kingscode/contracts";
import type { Bot } from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { SlidersHorizontalIcon } from "@phosphor-icons/react";
import { type Ref, useId, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { recordableSubject, startKnights } from "../chat/knightTasks";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { useBotDirectory } from "./BotDirectory";
import { BotQuickModelButton } from "./BotQuickModelButton";
import { taskModelSelection } from "./botModel.logic";
import { exampleTasks } from "./knightDesk.logic";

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
  const [given, setGiven] = useState<{ names: string; threadId: string | null } | null>(null);
  const navigate = useNavigate();
  const { environmentId } = useBotDirectory();
  const everyProject = useProjects();
  const [savedProject, setSavedProject] = useLocalStorage(
    "kingscode:knights:project",
    null,
    Schema.NullOr(Schema.String),
  );
  const team = knights.filter((bot) => chosen.includes(bot.id));
  const lead = team[0];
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

  const give = async () => {
    const wanted = task.trim();
    if (!wanted || busy || offline || team.length === 0 || mustChoose) return;
    setBusy(true);
    setError(null);
    setGiven(null);
    const { started, failed, threadId } = await startKnights({
      team,
      asked: wanted,
      subject: recordableSubject(wanted),
      projectId: projectId ?? undefined,
      modelOverride: (botId) => {
        const model = models.get(botId);
        return model ? taskModelSelection(model) : undefined;
      },
    });
    setBusy(false);
    if (failed.length > 0) {
      setError(failed.map(({ bot, reason }) => `${bot.name}: ${reason}`).join("\n"));
    }
    if (started.length > 0) {
      // Keep the words when somebody could not start, so they can be sent again.
      if (failed.length === 0) setTask("");
      setModels(new Map());
      setGiven({ names, threadId: projectId === null ? null : threadId });
      onGiven?.();
    }
  };

  return (
    <form
      className="space-y-3 rounded-2xl bg-muted/50 p-4"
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
              <button
                key={bot.id}
                type="button"
                aria-pressed={on}
                className={cn(
                  "flex items-center gap-1.5 rounded-full py-1 pr-3 pl-1 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  on
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => {
                  setGiven(null);
                  onChoose(on ? chosen.filter((id) => id !== bot.id) : [...chosen, bot.id]);
                }}
              >
                <BotKnight bot={bot} className="size-7" />
                {bot.name}
              </button>
            );
          })}
        </fieldset>
      ) : null}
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
          {gt("Model for this task")}
          {team.map((bot) => (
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
            {gt("{names} started. You can leave this page.", { names: given.names })}{" "}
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
            gt("They work together. In any thread, mention them: {mentions}", {
              mentions: team.map((bot) => `@${bot.slug}`).join(" "),
            })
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
