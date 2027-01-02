import type { Bot, BotAssignmentMode } from "@kingscode/protocol";
import { useGT, useLocale } from "gt-react";
import { CrownIcon } from "@phosphor-icons/react";
import { memo, useMemo } from "react";
import { cn } from "../../lib/utils";
import type { InferredLeadKnight } from "../chat/composerBotMentions";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function AutoBadge() {
  const gt = useGT();
  return (
    <span className="rounded bg-primary/10 px-1 text-[10px] leading-4 font-medium text-primary">
      {gt("Auto")}
    </span>
  );
}

export const KnightModeSwitch = memo(function KnightModeSwitch({
  mode,
  auto,
  disabled,
  onChange,
}: {
  mode: BotAssignmentMode;
  auto: boolean;
  disabled: boolean;
  onChange: (mode: BotAssignmentMode) => void;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt("Assignment mode")}
      className="inline-flex max-w-full flex-wrap gap-0.5 rounded-2xl bg-muted/80 p-0.5"
    >
      {(
        [
          ["ordered", gt("In order"), gt("Pass each finished report to the next Knight")],
          ["parallel", gt("Together"), gt("Start each Knight independently")],
          ["lead", gt("Lead"), gt("Start only the Lead Knight to delegate the work")],
        ] as const
      ).map(([value, label, hint]) => {
        const active = mode === value;
        return (
          <Tooltip key={value}>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="compact"
                  variant="ghost-muted"
                  disabled={disabled}
                  aria-pressed={active}
                  onClick={() => onChange(value)}
                  className={cn(
                    "h-6 gap-1 rounded-full px-2 text-[11px] transition-colors sm:text-[11px]",
                    active && "bg-background text-foreground shadow-xs",
                  )}
                />
              }
            >
              {label}
              {active && auto && <AutoBadge />}
            </TooltipTrigger>
            <TooltipPopup>
              {active && auto ? gt("Inferred from your prompt. {hint}", { hint }) : hint}
            </TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
});

export const KnightCrown = memo(function KnightCrown({
  bot,
  active,
  autoReason,
  disabled,
  onSelect,
}: {
  bot: Bot;
  active: boolean;
  autoReason: InferredLeadKnight["reason"] | undefined;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const hint = !active
    ? gt("Set as Lead Knight")
    : autoReason === "explicit"
      ? gt("Your prompt names this Knight as lead")
      : autoReason === "coordinates"
        ? gt("Your prompt asks this Knight to coordinate the team")
        : autoReason === "summarizes"
          ? gt("Your prompt routes final results to this Knight")
          : autoReason === "role"
            ? gt("This Knight's role is to lead the team")
            : gt("Select another crown to change the Lead Knight");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size={active ? "compact" : "icon-xs"}
            variant="ghost-muted"
            className={cn(
              "rounded-full transition-colors hover:text-primary",
              active && "h-6 gap-1 bg-primary/10 px-1.5 text-[11px] text-primary sm:text-[11px]",
            )}
            aria-label={
              active
                ? gt("{name} is the lead knight", { name: bot.name })
                : gt("Make {name} the lead knight", { name: bot.name })
            }
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onSelect(bot.id)}
          />
        }
      >
        <CrownIcon className="size-3.5" />
        {active && gt("Lead")}
        {active && autoReason && <AutoBadge />}
      </TooltipTrigger>
      <TooltipPopup>{hint}</TooltipPopup>
    </Tooltip>
  );
});

export const KnightExecutionSummary = memo(function KnightExecutionSummary({
  team,
  lead,
  mode,
  summarizes,
  queued = false,
}: {
  team: readonly Bot[];
  lead: Bot;
  mode: BotAssignmentMode;
  summarizes: boolean;
  queued?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const list = useMemo(() => new Intl.ListFormat(locale), [locale]);
  if (team.length === 1) {
    if (mode === "lead") {
      return queued
        ? gt("{name} will queue, then coordinate and delegate to available knights", {
            name: lead.name,
          })
        : gt("{name} coordinates the brief and delegates to available knights", {
            name: lead.name,
          });
    }
    return queued
      ? gt("{name} will queue, run in this project when free and report back here", {
          name: lead.name,
        })
      : gt("{name} runs in this project and reports back here", { name: lead.name });
  }
  if (mode === "ordered") {
    const steps = team.map((bot, i) => `${i + 1}. ${bot.name}`).join(" → ");
    return summarizes && team.at(-1)?.id !== lead.id
      ? gt("{steps}, then {name} summarizes", { steps, name: lead.name })
      : steps;
  }
  const names = list.format(
    team.filter((bot) => mode !== "lead" || bot.id !== lead.id).map((bot) => bot.name),
  );
  if (mode === "lead")
    return gt("{name} coordinates the brief and delegates to {names}", { name: lead.name, names });
  return summarizes
    ? gt("{names} work together, then {name} reconciles results", { names, name: lead.name })
    : gt("{names} work together", { names });
});
