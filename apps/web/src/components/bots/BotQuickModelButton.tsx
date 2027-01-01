/**
 * Compact, zero-stress provider/model pill for a specialist agent:
 * - `mode="default"`: shows and updates the specialist's dedicated provider/model immediately.
 * - `mode="override"`: picks a temporary provider/model for a single run (showing a clear
 *   "This run" badge and one-click "Use default" / "Save as default" actions).
 */
import type { Bot } from "@kingscode/protocol";
import type { ModelSelection, ProviderInstanceId } from "@kingscode/contracts";
import { createModelSelection } from "@kingscode/shared/model";
import { useGT } from "gt-react";
import { CheckIcon, CaretDownIcon, CpuIcon, SparkleIcon } from "@phosphor-icons/react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { useBotModelChoices } from "./BotModelPicker";
import { modelSelectionFromTask, taskModelSelection } from "./botModel.logic";
import { updateBot } from "./useBots";

function shortSelectionLabel(
  selection: ModelSelection,
  namer: ReturnType<typeof useBotModelChoices>["namer"],
): string {
  const agent = namer.agentName(selection.instanceId) ?? selection.instanceId;
  if (!selection.model) return agent;
  const model = namer.modelName(selection.instanceId, selection.model) ?? selection.model;
  return `${agent} · ${model}`;
}

export function BotQuickModelButton({
  bot,
  mode,
  override = null,
  overrideSource = null,
  onOverrideChange,
  disabled = false,
  size = "xs",
  className,
}: {
  readonly bot: Bot;
  readonly mode: "default" | "override";
  readonly override?: ModelSelection | null;
  readonly overrideSource?: "prompt" | "manual" | null;
  readonly onOverrideChange?: (next: ModelSelection | null) => void;
  readonly disabled?: boolean;
  readonly size?: "xs" | "sm";
  readonly className?: string;
}) {
  const gt = useGT();
  const { entries, namer } = useBotModelChoices();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const defaultSelection = modelSelectionFromTask(bot.modelSelection);
  const isOverridden = mode === "override" && override !== null;
  const activeSelection = isOverridden ? override : defaultSelection;
  const activeEntry = entries.find((entry) => entry.instanceId === activeSelection.instanceId);
  const models = activeEntry?.models ?? [];
  const label = shortSelectionLabel(activeSelection, namer);

  const applyDefault = async (next: ModelSelection) => {
    setSaving(true);
    setSavedFlash(false);
    setError(null);
    try {
      await updateBot({ id: bot.id, modelSelection: taskModelSelection(next) });
      setSavedFlash(true);
      if (mode === "override") onOverrideChange?.(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setSaving(false);
  };

  const handleProviderChange = (instanceId: string) => {
    const entry = entries.find((candidate) => candidate.instanceId === instanceId);
    if (!entry) return;
    const next = createModelSelection(entry.instanceId as ProviderInstanceId, "", null);
    if (mode === "default") void applyDefault(next);
    else onOverrideChange?.(next);
  };

  const handleModelChange = (modelSlug: string) => {
    const next = createModelSelection(activeSelection.instanceId, modelSlug, null);
    if (mode === "default") void applyDefault(next);
    else onOverrideChange?.(next);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setSavedFlash(false);
        setError(null);
      }}
    >
      <PopoverTrigger
        disabled={disabled}
        onClick={(event) => event.stopPropagation()}
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={
              mode === "override"
                ? gt("Change model for {name} (this run only): {label}", {
                    name: bot.name,
                    label,
                  })
                : gt("Dedicated model for {name}: {label}", { name: bot.name, label })
            }
            className={cn(
              "inline-flex max-w-full shrink-0 items-center gap-1 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
              size === "xs" ? "h-6 px-2 text-2xs" : "h-7 px-2.5 text-xs",
              isOverridden
                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                : "border-border/70 bg-muted/40 text-muted-foreground hover:border-foreground/25 hover:text-foreground",
              className,
            )}
          />
        }
      >
        {overrideSource === "prompt" && isOverridden ? (
          <SparkleIcon className="size-3 shrink-0 text-primary" />
        ) : (
          <CpuIcon className="size-3 shrink-0" />
        )}
        <span className="max-w-36 truncate">{label}</span>
        {isOverridden && (
          <Badge size="sm" variant="secondary" className="ml-0.5 px-1 py-0 text-[9px]">
            {gt("This run")}
          </Badge>
        )}
        <CaretDownIcon className="size-3 shrink-0 opacity-70" />
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        width="sm"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="space-y-3">
          <div className="space-y-0.5">
            <PopoverTitle className="text-xs font-semibold">
              {mode === "override"
                ? gt("Model for this run only")
                : gt("Dedicated provider & model")}
            </PopoverTitle>
            <p className="text-2xs text-muted-foreground">
              {mode === "override"
                ? overrideSource === "prompt" && isOverridden
                  ? gt("Detected from your prompt. Won't change {name}'s saved default.", {
                      name: bot.name,
                    })
                  : gt("Temporary override. Won't change {name}'s saved default.", {
                      name: bot.name,
                    })
                : gt("Used whenever {name} runs. You can change it anytime.", {
                    name: bot.name,
                  })}
            </p>
          </div>

          {entries.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {gt("No providers are configured yet.")}
            </p>
          ) : (
            <div className="grid gap-2">
              <label className="grid gap-1 text-2xs font-medium text-muted-foreground">
                {gt("Provider")}
                <select
                  value={activeSelection.instanceId}
                  disabled={saving}
                  onChange={(event) => handleProviderChange(event.target.value)}
                  className="h-8 rounded-lg border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {entries.map((entry) => (
                    <option key={entry.instanceId} value={entry.instanceId}>
                      {entry.displayName}
                    </option>
                  ))}
                </select>
              </label>

              <label className="grid gap-1 text-2xs font-medium text-muted-foreground">
                {gt("Model")}
                <select
                  value={activeSelection.model}
                  disabled={saving}
                  onChange={(event) => handleModelChange(event.target.value)}
                  className="h-8 rounded-lg border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="">{gt("Provider default")}</option>
                  {activeSelection.model &&
                    !models.some((model) => model.slug === activeSelection.model) && (
                      <option value={activeSelection.model}>{activeSelection.model}</option>
                    )}
                  {models.map((model) => (
                    <option key={model.slug} value={model.slug}>
                      {model.shortName ?? model.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {error && (
            <p role="alert" className="text-2xs text-destructive">
              {error}
            </p>
          )}

          {mode === "default" ? (
            <div className="flex min-h-5 items-center justify-end text-2xs text-muted-foreground">
              {saving ? (
                gt("Saving…")
              ) : savedFlash ? (
                <span className="inline-flex items-center gap-1 text-success">
                  <CheckIcon className="size-3" />
                  {gt("Saved")}
                </span>
              ) : null}
            </div>
          ) : isOverridden ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
              <Button
                size="xs"
                variant="ghost"
                disabled={saving}
                onClick={() => onOverrideChange?.(null)}
              >
                {gt("Use default")}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={() => void applyDefault(activeSelection)}
              >
                {saving ? gt("Saving…") : gt("Save as default")}
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
