/**
 * Where you give knights work: pick who, say what. More than one knight works together, the same
 * way as when you mention them in a thread.
 */
import type { ModelSelection } from "@kingscode/contracts";
import type { Bot } from "@kingscode/protocol";
import { useGT, useMessages } from "gt-react";
import { SlidersHorizontalIcon } from "@phosphor-icons/react";
import { type Ref, useId, useState } from "react";

import { cn } from "../../lib/utils";
import { recordableSubject, teamBrief } from "../chat/knightTasks";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { BotQuickModelButton } from "./BotQuickModelButton";
import { taskModelSelection } from "./botModel.logic";
import { exampleTasks } from "./knightDesk.logic";
import { runBotNow } from "./useBots";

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
  const [given, setGiven] = useState<string | null>(null);
  const team = knights.filter((bot) => chosen.includes(bot.id));
  const lead = team[0];
  const names = team.map((bot) => bot.name).join(gt(" and "));

  const give = async () => {
    const wanted = task.trim();
    if (!wanted || busy || offline || team.length === 0) return;
    setBusy(true);
    setError(null);
    setGiven(null);
    const results = await Promise.allSettled(
      team.map((bot) => {
        const model = models.get(bot.id);
        return runBotNow(bot.id, {
          prompt: teamBrief(wanted, wanted, bot, team),
          subject: recordableSubject(wanted),
          ...(model ? { modelOverride: taskModelSelection(model) } : {}),
        });
      }),
    );
    const failures = results.flatMap((result, index) =>
      result.status === "rejected"
        ? [
            `${team[index]?.name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
          ]
        : [],
    );
    setBusy(false);
    if (failures.length > 0) setError(failures.join("\n"));
    if (failures.length < team.length) {
      // Keep the words when somebody could not start, so they can be sent again.
      if (failures.length === 0) setTask("");
      setModels(new Map());
      setGiven(names);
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
        <Button type="submit" disabled={busy || offline || team.length === 0 || !task.trim()}>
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
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {given !== null
          ? gt("{names} started. You can leave this page.", { names: given })
          : lead
            ? team.length > 1
              ? gt("They work together. In any thread, mention them: {mentions}", {
                  mentions: team.map((bot) => `@${bot.slug}`).join(" "),
                })
              : gt("You can also write @{slug} in any thread.", { slug: lead.slug })
            : null}
      </p>
      {error === null ? null : (
        <p role="alert" className="text-xs whitespace-pre-line text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
