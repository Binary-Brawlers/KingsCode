import { useAtomValue } from "@effect/atom-react";
import {
  localDateTimeAt,
  resolveSendLaterCustomDelay,
  resolveSendLaterLocalTime,
  type SendLaterInstant,
  type SendLaterLocalDateTime,
} from "@kingscode/client-runtime/send-later-time";
import type { ScheduledMessageTrigger, ThreadId, TurnId } from "@kingscode/contracts";
import { T, useGT } from "gt-react";
import { CalendarBlankIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useThreadShells } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { weekStartsOn } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Calendar } from "../ui/calendar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  answerSendLaterRequest,
  useSendLaterRequest,
  type SendLaterMode,
  type SendLaterRequest,
} from "./sendLaterRequest";
import { useScheduleTimeFormat } from "./useScheduleTimeFormat";

const HOUR_MS = 3_600_000;

export function SendLaterDialogHost() {
  const pending = useSendLaterRequest((state) => state.pending);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- answers a pending request with null when the dialog host unmounts
  useEffect(() => () => answerSendLaterRequest(null), []);
  return pending ? <SendLaterDialog key={pending.id} request={pending.request} /> : null;
}

/** Either the trigger to save, or why there is none yet. */
type Choice =
  | { readonly trigger: () => ScheduledMessageTrigger | null; readonly summary: string }
  | { readonly trigger: null; readonly problem: string | null };

const sameMinute = (left: number, right: number) =>
  Math.floor(left / 60_000) === Math.floor(right / 60_000);

const pad = (value: number) => String(value).padStart(2, "0");
const toDate = (local: SendLaterLocalDateTime) => new Date(local.year, local.month - 1, local.day);

function utcOffsetLabel(offsetMinutes: number): string {
  const size = Math.abs(offsetMinutes);
  return `UTC${offsetMinutes < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}

function SendLaterDialog({ request }: { readonly request: SendLaterRequest }) {
  const gt = useGT();
  const environment = useEnvironment(request.environmentId);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const { timeZone } = useScheduleTimeFormat();
  const offered = environment?.serverConfig?.environment.capabilities.scheduledMessages?.triggers;
  const offersUsageReset = offered?.includes("usage_reset") === true;
  const offersAfterTurn = offered?.includes("after_turn") === true;
  const [mode, setMode] = useState<SendLaterMode>(request.mode);
  const environmentLabel = environment?.label ?? gt("The environment");

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) answerSendLaterRequest(null);
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {request.rescheduling ? gt("Reschedule message") : gt("Schedule message")}
          </DialogTitle>
          <DialogDescription>
            {request.environmentId === localEnvironmentId
              ? gt(
                  "KingsCode must be running on this computer, and the computer awake, to send it.",
                )
              : gt("{environment} sends it, even while this app is closed.", {
                  environment: environmentLabel,
                })}
          </DialogDescription>
        </DialogHeader>
        <SendLaterForm
          request={request}
          mode={mode}
          timeZone={timeZone}
          tabs={
            <ToggleGroup
              aria-label={gt("When to send")}
              className="w-full flex-wrap *:flex-1"
              value={[mode]}
              onValueChange={(next) => {
                const value = next[0] as SendLaterMode | undefined;
                if (value !== undefined) setMode(value);
              }}
            >
              <Toggle value="delay">
                <T>After a delay</T>
              </Toggle>
              <Toggle value="date">
                <T>Date and time</T>
              </Toggle>
              {offersUsageReset ? (
                <Toggle value="usage_reset">
                  <T>Usage reset</T>
                </Toggle>
              ) : null}
              {offersAfterTurn ? (
                <Toggle value="after_turn">
                  <T>Another thread</T>
                </Toggle>
              ) : null}
            </ToggleGroup>
          }
        />
      </DialogPopup>
    </Dialog>
  );
}

function SendLaterForm({
  request,
  mode,
  timeZone,
  tabs,
}: {
  readonly request: SendLaterRequest;
  readonly mode: SendLaterMode;
  readonly timeZone: string;
  readonly tabs: ReactNode;
}) {
  const gt = useGT();
  const delay = useDelayChoice(timeZone);
  const date = useDateChoice(request, timeZone);
  const usageReset = useUsageResetChoice(request);
  const afterTurn = useAfterTurnChoice(request);
  const active = { delay, date, usage_reset: usageReset, after_turn: afterTurn }[mode];
  const [expired, setExpired] = useState(false);
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        const trigger = active.choice.trigger?.() ?? null;
        if (trigger === null) setExpired(active.choice.trigger !== null);
        else answerSendLaterRequest(trigger);
      }}
      onChange={() => setExpired(false)}
    >
      <DialogPanel>
        <div className="flex flex-col gap-4">
          {request.notice ? (
            <p role="status" className="text-sm text-warning-foreground">
              {request.notice}
            </p>
          ) : null}
          {request.messagePreview ? (
            <blockquote className="line-clamp-3 border-s-2 border-border ps-3 text-sm whitespace-pre-wrap text-muted-foreground">
              {request.messagePreview}
            </blockquote>
          ) : null}
          {tabs}
          {active.fields}
          <p
            aria-live="polite"
            className={
              active.choice.trigger === null || expired
                ? "min-h-5 text-sm text-destructive-foreground"
                : "min-h-5 text-sm text-foreground"
            }
          >
            {expired
              ? gt("That time has just passed. Pick a later one.")
              : active.choice.trigger === null
                ? active.choice.problem
                : active.choice.summary}
          </p>
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => answerSendLaterRequest(null)}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={active.choice.trigger === null}>
          {request.rescheduling
            ? gt("Reschedule", { $context: "verb, button that saves a new time" })
            : gt("Schedule", { $context: "verb, button that schedules a message" })}
        </Button>
      </DialogFooter>
    </form>
  );
}

const nowFromMinute = (minute: string) => Date.parse(`${minute}Z`);

function useDelayChoice(timeZone: string): { choice: Choice; fields: ReactNode } {
  const gt = useGT();
  const id = useId();
  const nowMs = nowFromMinute(useNowMinute());
  const { describe } = useScheduleTimeFormat();
  const [parts, setParts] = useState<{
    readonly days: number | null;
    readonly hours: number | null;
    readonly minutes: number | null;
  }>({ days: 0, hours: 1, minutes: 0 });
  const resolve = (from: number) =>
    resolveSendLaterCustomDelay({
      nowMs: from,
      days: parts.days ?? 0,
      hours: parts.hours ?? 0,
      minutes: parts.minutes ?? 0,
    });
  const shown = resolve(nowMs);
  const choice: Choice =
    shown.type === "ok"
      ? {
          summary: describe(shown.sendAtMs, nowMs),
          // Counted from the confirmation, not from when the dialog opened.
          trigger: () => {
            const confirmed = resolve(Date.now());
            return confirmed.type === "ok"
              ? { type: "at", sendAtMs: confirmed.sendAtMs, timeZone }
              : null;
          },
        }
      : {
          trigger: null,
          problem:
            shown.reason === "too_far"
              ? gt("Choose a time within the next year.")
              : gt("Choose at least one minute."),
        };
  const units = [
    ["days", gt("Days")],
    ["hours", gt("Hours")],
    ["minutes", gt("Minutes")],
  ] as const;
  return {
    choice,
    fields: (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {units.map(([unit, label]) => (
          <NumberField
            key={unit}
            id={`${id}-${unit}`}
            min={0}
            step={1}
            value={parts[unit]}
            onValueChange={(value) => setParts((current) => ({ ...current, [unit]: value }))}
          >
            <Label htmlFor={`${id}-${unit}`}>{label}</Label>
            <NumberFieldGroup>
              <NumberFieldDecrement aria-label={gt("Decrease {unit}", { unit: label })} />
              <NumberFieldInput />
              <NumberFieldIncrement aria-label={gt("Increase {unit}", { unit: label })} />
            </NumberFieldGroup>
          </NumberField>
        ))}
      </div>
    ),
  };
}

function useDateChoice(
  request: SendLaterRequest,
  timeZone: string,
): { choice: Choice; fields: ReactNode } {
  const gt = useGT();
  const id = useId();
  const locale = useFormattingLocale();
  const nowMs = nowFromMinute(useNowMinute());
  const { describe } = useScheduleTimeFormat();
  const [local, setLocal] = useState(() =>
    localDateTimeAt(request.sendAtMs ?? request.candidates?.[0] ?? Date.now() + HOUR_MS, timeZone),
  );
  const [time, setTime] = useState(`${pad(local.hour)}:${pad(local.minute)}`);
  // Which of two instants a repeated local time means; also how a suggested time is taken as is.
  const [picked, setPicked] = useState<number | null>(request.sendAtMs ?? null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const candidates = request.candidates ?? [];
  // A phrase with more than one reading is never settled by the fields' starting value.
  const [undecided, setUndecided] = useState(candidates.length > 1);

  const move = (sendAtMs: number) => {
    setUndecided(false);
    const next = localDateTimeAt(sendAtMs, timeZone);
    setLocal(next);
    setTime(`${pad(next.hour)}:${pad(next.minute)}`);
    setPicked(sendAtMs);
  };
  const clock = /^(\d{1,2}):(\d{2})/.exec(time);
  const resolution =
    clock === null
      ? null
      : resolveSendLaterLocalTime({
          year: local.year,
          month: local.month,
          day: local.day,
          hour: Number(clock[1]),
          minute: Number(clock[2]),
          nowMs,
          timeZone,
        });
  const at = (sendAtMs: number): Choice => ({
    summary: describe(sendAtMs, nowMs),
    trigger: () => (sendAtMs > Date.now() ? { type: "at", sendAtMs, timeZone } : null),
  });
  const twice: ReadonlyArray<SendLaterInstant> =
    resolution?.type === "ambiguous" ? [resolution.earlier, resolution.later] : [];
  const choice = ((): Choice => {
    switch (resolution?.type) {
      case "ok":
        // The fields show whole minutes; a time taken as is keeps its seconds.
        return at(picked ?? resolution.instant.sendAtMs);
      case "ambiguous": {
        const instant = twice.find(
          (candidate) => picked !== null && sameMinute(candidate.sendAtMs, picked),
        );
        return instant === undefined
          ? {
              trigger: null,
              problem: gt("The clocks go back that day, so this time happens twice. Pick one."),
            }
          : at(instant.sendAtMs);
      }
      case "nonexistent":
        return {
          trigger: null,
          problem: gt("The clocks go forward that day and skip this time."),
        };
      case "past":
        // The fields only show the minute; a time taken as is may still be ahead within it.
        if (picked !== null && picked > nowMs) return at(picked);
        return { trigger: null, problem: gt("Choose a time in the future.") };
      case "too_far":
        return { trigger: null, problem: gt("Choose a time within the next year.") };
      default:
        return { trigger: null, problem: gt("Choose a valid date and time.") };
    }
  })();
  return {
    choice: undecided ? { trigger: null, problem: null } : choice,
    fields: (
      <div className="flex flex-col gap-3">
        {candidates.length > 1 ? (
          <div className="flex flex-wrap gap-2">
            {candidates.map((candidate) => (
              <Button
                key={candidate}
                type="button"
                size="sm"
                variant={picked === candidate ? "default" : "outline"}
                aria-pressed={picked === candidate}
                onClick={() => move(candidate)}
              >
                {describe(candidate, nowMs)}
              </Button>
            ))}
          </div>
        ) : null}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-2">
            <Label htmlFor={`${id}-date`}>
              <T context="calendar date">Date</T>
            </Label>
            <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
              <PopoverTrigger
                render={
                  <Button id={`${id}-date`} variant="outline" className="w-full justify-between" />
                }
              >
                {toDate(local).toLocaleDateString(locale, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}
                <CalendarBlankIcon className="size-4 text-muted-foreground" />
              </PopoverTrigger>
              <PopoverPopup align="start" aria-label={gt("Choose the date to send")}>
                <Calendar
                  mode="single"
                  required
                  selected={toDate(local)}
                  defaultMonth={toDate(local)}
                  {...(weekStartsOn === undefined ? {} : { weekStartsOn })}
                  disabled={{ before: toDate(localDateTimeAt(nowMs, timeZone)) }}
                  onSelect={(selected) => {
                    setLocal((current) => ({
                      ...current,
                      year: selected.getFullYear(),
                      month: selected.getMonth() + 1,
                      day: selected.getDate(),
                    }));
                    setPicked(null);
                    setUndecided(false);
                    setCalendarOpen(false);
                  }}
                />
              </PopoverPopup>
            </Popover>
          </div>
          <Label className="flex min-w-0 flex-col items-stretch" htmlFor={`${id}-time`}>
            <T context="time of day">Time</T>
            <Input
              nativeInput
              id={`${id}-time`}
              className="h-9 sm:h-8"
              type="time"
              required
              value={time}
              onChange={(event) => {
                setTime(event.target.value);
                setPicked(null);
                setUndecided(false);
              }}
            />
          </Label>
        </div>
        {twice.length > 0 ? (
          <RadioGroup
            aria-label={gt("Which of the two times")}
            value={String(
              twice.find((instant) => picked !== null && sameMinute(instant.sendAtMs, picked))
                ?.sendAtMs ?? "",
            )}
            onValueChange={(value) => setPicked(Number(value))}
          >
            {twice.map((instant, index) => (
              <Label key={instant.sendAtMs}>
                <Radio value={String(instant.sendAtMs)} />
                {index === 0
                  ? gt("The first time ({offset})", {
                      offset: utcOffsetLabel(instant.utcOffsetMinutes),
                    })
                  : gt("The second time ({offset})", {
                      offset: utcOffsetLabel(instant.utcOffsetMinutes),
                    })}
              </Label>
            ))}
          </RadioGroup>
        ) : null}
        {resolution?.type === "nonexistent" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="self-start"
            onClick={() => move(resolution.suggestion.sendAtMs)}
          >
            {gt("Use {time}", { time: describe(resolution.suggestion.sendAtMs, nowMs) })}
          </Button>
        ) : null}
      </div>
    ),
  };
}

function useUsageResetChoice(request: SendLaterRequest): { choice: Choice; fields: ReactNode } {
  const gt = useGT();
  const nowMs = nowFromMinute(useNowMinute());
  const { describe } = useScheduleTimeFormat();
  const options = request.usageResets.filter((option) => option.resetsAtMs > nowMs);
  const [key, setKey] = useState<string | null>(null);
  const selected = options.find((option) => option.key === key) ?? options[0];
  if (selected === undefined) {
    return {
      fields: null,
      choice: {
        trigger: null,
        problem: gt(
          "This agent hasn't said when its usage resets. Choose a date and time instead.",
        ),
      },
    };
  }
  return {
    choice: {
      trigger: () => selected.trigger,
      summary:
        selected.trigger.sourceTurnId === null
          ? gt("Expected {time}. If the reset moves, the message moves with it.", {
              time: describe(selected.resetsAtMs, nowMs),
            })
          : gt(
              "Expected {time}. This message is sent instead of continuing the thread automatically.",
              { time: describe(selected.resetsAtMs, nowMs) },
            ),
    },
    fields: (
      <RadioGroup
        aria-label={gt("Usage limit to wait for")}
        value={selected.key}
        onValueChange={(value) => setKey(String(value))}
      >
        {options.map((option) => (
          <Label key={option.key} className="flex items-center gap-2">
            <Radio value={option.key} />
            <span className="min-w-0 flex-1 truncate">
              {option.label ?? gt("The limit that stopped this thread")}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {option.exhausted
                ? gt("Used up · {time}", { time: describe(option.resetsAtMs, nowMs) })
                : describe(option.resetsAtMs, nowMs)}
            </span>
          </Label>
        ))}
      </RadioGroup>
    ),
  };
}

function useAfterTurnChoice(request: SendLaterRequest): { choice: Choice; fields: ReactNode } {
  const gt = useGT();
  const shells = useThreadShells();
  // The turn is the one running when the thread was picked: a later one is other work.
  const [picked, setPicked] = useState<{
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly title: string;
  } | null>(null);
  const active = shells.flatMap((shell) => {
    const turnId = shell.runtime?.activeRunId ?? null;
    return shell.environmentId === request.environmentId &&
      shell.id !== request.destinationThreadId &&
      shell.archivedAt === null &&
      turnId !== null
      ? [{ threadId: shell.id, turnId: turnId as unknown as TurnId, title: shell.title }]
      : [];
  });
  // A turn that ends while the dialog is open stays picked; the daemon checks how it ended.
  const options =
    picked === null || active.some((option) => option.turnId === picked.turnId)
      ? active
      : [picked, ...active.filter((option) => option.threadId !== picked.threadId)];
  if (options.length === 0) {
    return {
      fields: null,
      choice: {
        trigger: null,
        problem: gt("No other thread is working right now. Choose a time instead."),
      },
    };
  }
  return {
    choice:
      picked === null
        ? { trigger: null, problem: gt("Choose the thread to wait for.") }
        : {
            trigger: () => ({
              type: "after_turn",
              sourceThreadId: picked.threadId,
              sourceTurnId: picked.turnId,
            }),
            summary: gt(
              "Sent when the current turn succeeds. If it fails or is stopped, the message waits for you.",
            ),
          },
    fields: (
      <RadioGroup
        aria-label={gt("Thread to wait for")}
        className="max-h-56 overflow-y-auto"
        value={picked?.turnId ?? ""}
        onValueChange={(value) =>
          setPicked(options.find((option) => option.turnId === value) ?? null)
        }
      >
        {options.map((option) => (
          <Label key={option.turnId} className="flex items-center gap-2">
            <Radio value={option.turnId} />
            <span className="min-w-0 flex-1 truncate">{option.title}</span>
          </Label>
        ))}
      </RadioGroup>
    ),
  };
}
