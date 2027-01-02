import type { ModelSelection } from "@kingscode/contracts";
import type { Bot, BotAssignmentMode } from "@kingscode/protocol";
import { useGT } from "gt-react";
import {
  ArrowRightIcon,
  PencilIcon,
  PlusIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "@phosphor-icons/react";
import { memo, useState } from "react";
import { cn } from "../../lib/utils";
import { useBotDirectory } from "../bots/BotDirectory";
import { BotQuickModelButton } from "../bots/BotQuickModelButton";
import {
  KnightCrown,
  KnightExecutionSummary,
  KnightModeSwitch,
} from "../bots/KnightAssignmentControls";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { InferredLeadKnight } from "./composerBotMentions";

interface PanelProps {
  team: readonly Bot[];
  available: readonly Bot[];
  hasInstructions: boolean;
  delegatesToRoster?: boolean;
  sending: boolean;
  mode: BotAssignmentMode;
  modeAuto: boolean;
  lead: Bot;
  autoReason: InferredLeadKnight["reason"] | undefined;
  summarizes: boolean;
  criteria: string;
  onMode: (mode: BotAssignmentMode) => void;
  onLead: (id: string) => void;
  onSummarizes: (value: boolean) => void;
  onCriteria: (value: string) => void;
  onDismiss: () => void;
  onAddKnight: (slug: string) => void;
  onEdit: (id: string) => void;
  resolveOverride: (id: string) => {
    selection: ModelSelection | null;
    source: "manual" | "prompt" | null;
  };
  onOverride: (id: string, selection: ModelSelection | null) => void;
}

const KnightCard = memo(function KnightCard({
  bot,
  step,
  active,
  multi,
  queued,
  choosesModel,
  sending,
  autoReason,
  onLead,
  onEdit,
  onOverride,
  selection,
  source,
}: Pick<PanelProps, "sending" | "autoReason" | "onLead" | "onEdit" | "onOverride"> &
  ReturnType<PanelProps["resolveOverride"]> & {
    bot: Bot;
    step: number | null;
    active: boolean;
    multi: boolean;
    queued: boolean;
    choosesModel: boolean;
  }) {
  const gt = useGT();
  return (
    <div className="inline-flex max-w-full items-center gap-1.5">
      {step !== null && step > 1 && (
        <ArrowRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/70" />
      )}
      <div
        className={cn(
          "inline-flex min-w-0 flex-wrap items-center gap-1.5 rounded-xl border bg-background/90 px-2 py-1 transition-colors",
          active && "border-primary/40 bg-primary/5",
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {step !== null && (
            <span className="grid size-4 shrink-0 place-items-center rounded-full bg-muted text-[10px] font-semibold tabular-nums">
              {step}
            </span>
          )}
          <BotKnight bot={bot} className="size-5 shrink-0" />
          <span className="max-w-36 truncate font-medium" title={bot.name}>
            {bot.name}
          </span>
        </span>
        {multi && (
          <KnightCrown
            bot={bot}
            active={active}
            autoReason={autoReason}
            disabled={sending}
            onSelect={onLead}
          />
        )}
        {queued && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="rounded-full bg-warning-surface px-1.5 py-0.5 text-[10px] font-medium text-warning-foreground"
                />
              }
            >
              {gt("Busy · queues")}
            </TooltipTrigger>
            <TooltipPopup>
              {gt("At its run limit — will queue and start automatically when free")}
            </TooltipPopup>
          </Tooltip>
        )}
        {choosesModel && (
          <BotQuickModelButton
            bot={bot}
            mode="override"
            size="xs"
            className="max-w-40"
            disabled={sending}
            override={selection}
            overrideSource={source}
            onOverrideChange={(next) => onOverride(bot.id, next)}
          />
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          className="rounded-full"
          disabled={sending}
          aria-label={gt("Edit {name}", { name: bot.name })}
          onClick={() => onEdit(bot.id)}
        >
          <PencilIcon className="size-3" />
        </Button>
      </div>
    </div>
  );
});

export const ComposerKnightAssignPanel = memo(function ComposerKnightAssignPanel(
  props: PanelProps,
) {
  const gt = useGT();
  const { summaries } = useBotDirectory();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const { team, lead, mode, sending, summarizes, criteria } = props;
  const multi = team.length > 1;
  const selected = new Set(team.map((bot) => bot.id));
  const remaining = props.available.filter((bot) => !selected.has(bot.id));
  function queues(bot: Bot) {
    const limit = bot.limits.maxConcurrentRuns;
    const activeRunningCount =
      summaries.get(bot.id)?.runs.filter((run) => run.status === "running").length ?? 0;
    return limit > 0 && activeRunningCount >= limit;
  }
  return (
    <section
      data-testid="composer-summon-bar"
      aria-label={gt("Knight assignment")}
      className="mb-2 min-w-0 space-y-2 rounded-xl border border-primary/20 bg-card/90 p-2.5 text-xs text-foreground shadow-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div
          role="status"
          className="mr-auto flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5"
        >
          <ShieldIcon className="size-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium">
            {sending
              ? gt("Summoning…")
              : multi
                ? gt("Team assignment · {count} knights", { count: team.length })
                : gt("Assign to {name}", { name: lead.name })}
          </span>
          {!multi && mode === "lead" && !sending && (
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] leading-4 font-medium text-primary">
              {props.modeAuto ? gt("Lead · Auto") : gt("Lead")}
            </span>
          )}
          {!props.hasInstructions && !sending && (
            <span className="text-[11px] text-muted-foreground">
              {gt("Add task instructions below")}
            </span>
          )}
        </div>
        {multi && (
          <KnightModeSwitch
            mode={mode}
            auto={props.modeAuto}
            disabled={sending}
            onChange={props.onMode}
          />
        )}
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost-muted"
            size="compact"
            className="rounded-full"
            aria-expanded={optionsOpen}
            onClick={() => setOptionsOpen(!optionsOpen)}
          >
            <SlidersHorizontalIcon className="size-3.5" />
            {gt("Options")}
            {(criteria.trim() || !summarizes) && (
              <span className="size-1.5 rounded-full bg-primary" />
            )}
          </Button>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  className="rounded-full"
                  aria-label={gt("Send as normal message instead")}
                  disabled={sending}
                  onClick={props.onDismiss}
                />
              }
            >
              <XIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{gt("Send as normal chat message")}</TooltipPopup>
          </Tooltip>
        </div>
      </div>
      <div className="flex max-h-[32dvh] flex-wrap items-center gap-1.5 overflow-y-auto p-0.5">
        {team.map((bot, i) => (
          <KnightCard
            key={bot.id}
            bot={bot}
            step={multi && mode === "ordered" ? i + 1 : null}
            multi={multi}
            active={multi && bot.id === lead.id}
            queued={queues(bot)}
            // In lead mode only the lead's run starts here. The lead picks the others' models.
            choosesModel={!multi || mode !== "lead" || bot.id === lead.id}
            sending={sending}
            autoReason={props.autoReason}
            onLead={props.onLead}
            onEdit={props.onEdit}
            onOverride={props.onOverride}
            {...props.resolveOverride(bot.id)}
          />
        ))}
        {remaining.length > 0 && (
          <Popover open={adding} onOpenChange={setAdding}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="compact"
                  disabled={sending}
                  className="rounded-xl border-dashed border-border"
                />
              }
            >
              <PlusIcon className="size-3" />
              {gt("Add")}
            </PopoverTrigger>
            <PopoverPopup
              side="top"
              align="start"
              padding="none"
              finalFocus={false}
              aria-label={gt("Add a Knight")}
            >
              <div className="max-h-56 w-60 max-w-full overflow-auto p-1">
                {remaining.map((bot) => (
                  <Button
                    type="button"
                    key={bot.id}
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start"
                    onClick={() => {
                      setAdding(false);
                      props.onAddKnight(bot.slug);
                    }}
                  >
                    <BotKnight bot={bot} className="size-5 shrink-0" />
                    <span className="truncate">{bot.name}</span>
                    <span className="ml-auto truncate text-xs text-muted-foreground">
                      @{bot.slug}
                    </span>
                  </Button>
                ))}
              </div>
            </PopoverPopup>
          </Popover>
        )}
      </div>
      {optionsOpen && (
        <div className="space-y-2 rounded-lg bg-muted/50 p-2">
          <label className="flex flex-wrap items-center gap-2">
            {gt("Done means")}
            <input
              type="text"
              className="min-w-0 flex-[1_1_14rem] rounded-md border bg-background px-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              placeholder={gt("Optional acceptance criteria (how Knights know they're done)")}
              disabled={sending}
              value={criteria}
              onChange={(e) => props.onCriteria(e.target.value)}
            />
          </label>
          {multi && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="accent-primary"
                checked={mode === "lead" || summarizes}
                disabled={sending || mode === "lead"}
                onChange={(e) => props.onSummarizes(e.target.checked)}
              />
              <span>
                {gt("Lead summarizes")}{" "}
                <span className="text-muted-foreground">
                  {gt("Wake {leadName} automatically to consolidate final results", {
                    leadName: lead.name,
                  })}
                </span>
              </span>
            </label>
          )}
        </div>
      )}
      {mode === "lead" && remaining.length === 0 && props.delegatesToRoster && (
        <p className="rounded-lg bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
          {gt(
            "No other active knights yet — {name} can ask your approval to create or resume specialists.",
            { name: lead.name },
          )}
        </p>
      )}
      <p
        className="truncate border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground"
        aria-live="polite"
      >
        <KnightExecutionSummary
          team={team}
          lead={lead}
          mode={mode}
          summarizes={summarizes}
          queued={queues(lead)}
        />
      </p>
    </section>
  );
});
