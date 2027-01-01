import type {
  ContextMenuItem,
  ContextMenuSource,
  EnvironmentId,
  EnvironmentMachineKind,
} from "@kingscode/contracts";
import {
  CheckIcon,
  CaretDownIcon,
  ArrowsInLineVerticalIcon,
  CaretUpDownIcon,
  CpuIcon,
  GaugeIcon,
  HardDriveIcon,
  MemoryIcon,
  WarningIcon,
  type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { useGT } from "gt-react";
import { memo, useEffect, useEffectEvent, useRef, type MouseEvent, type ReactNode } from "react";

import { settlePromise } from "@kingscode/client-runtime/state/runtime";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { subscribeBackgroundRefresh } from "../../lib/backgroundRefresh";
import { getDocumentActivity } from "../../lib/documentActivity";
import { usePreferStillGraphics } from "../../lib/performancePolicy";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  useEnvironmentConnectionSummaries,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarVisibility } from "../ui/sidebar";
import {
  formatBytes,
  RESOURCE_METER_POLL_MS,
  resourceMeters,
  type ResourceMeter,
  type ResourceMeterKind,
  type ResourceMeterLevel,
} from "@kingscode/shared/hostResourceMeters";
import {
  RESOURCE_METER_MACHINE_KEY,
  RESOURCE_METER_MODE_KEY,
  resolveMeterMachine,
  ResourceMeterMachine,
  ResourceMeterMode,
  toggledResourceMeterMode,
  type MeterMachine,
} from "./sidebarResourceMeters.logic";

export function useResourceMeterMode() {
  return useLocalStorage<ResourceMeterMode, ResourceMeterMode>(
    RESOURCE_METER_MODE_KEY,
    "detailed",
    ResourceMeterMode,
  );
}

const METER_ICONS: Record<ResourceMeterKind, PhosphorIcon> = {
  cpu: CpuIcon,
  memory: MemoryIcon,
  disk: HardDriveIcon,
};

const BAR_CLASS: Record<ResourceMeterLevel, string> = {
  normal: "bg-muted-foreground/45",
  warning: "bg-warning",
  critical: "bg-destructive",
};

const ICON_CLASS: Record<ResourceMeterLevel, string> = {
  normal: "text-muted-foreground/70",
  warning: "text-warning",
  critical: "text-destructive",
};

type MeterMenuItem = Exclude<ResourceMeterMode, "hidden"> | "hide";

const FOLLOW_VALUE = "follow";
const machineValue = (id: EnvironmentId) => `env:${id}`;

/** The machine the open thread or draft runs on; null on pages without one. */
function useOpenThreadEnvironmentId(): EnvironmentId | null {
  const target = useThreadRouteTarget();
  const draftId = target?.kind === "draft" ? target.draftId : null;
  const draftEnvironmentId = useComposerDraftStore((store) =>
    draftId === null
      ? null
      : (store.getDraftSession(draftId)?.environmentId ??
        store.getPromotedDraftRedirect(draftId)?.environmentId ??
        null),
  );
  return target?.kind === "server" ? target.threadRef.environmentId : draftEnvironmentId;
}

/**
 * CPU, memory and disk usage of one machine, at the foot of the sidebar: the open thread's unless
 * the user pinned another. Polls only while both the sidebar and the document are visible.
 */
export const SidebarResourceMeters = memo(function SidebarResourceMeters() {
  const [mode, setMode] = useResourceMeterMode();
  if (mode === "hidden") return null;
  return <ResourceMetersMachine mode={mode} onModeChange={setMode} />;
});

function ResourceMetersMachine({
  mode,
  onModeChange,
}: {
  mode: Exclude<ResourceMeterMode, "hidden">;
  onModeChange: (mode: ResourceMeterMode) => void;
}) {
  const [pinnedId, setPinnedId] = useLocalStorage<ResourceMeterMachine, ResourceMeterMachine>(
    RESOURCE_METER_MACHINE_KEY,
    null,
    ResourceMeterMachine,
  );
  const threadEnvironmentId = useOpenThreadEnvironmentId();
  const primaryId = usePrimaryEnvironmentId();
  const machines = useEnvironmentConnectionSummaries()
    .filter((environment) => environment.isEnabled)
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.environmentLabel,
      phase: environment.connectionState,
    }));
  const shown = resolveMeterMachine({ machines, pinnedId, threadEnvironmentId, primaryId });
  if (shown === null) return null;
  return (
    <ResourceMetersPanel
      machine={shown.machine}
      machines={machines}
      mode={mode}
      onMachineChange={setPinnedId}
      onModeChange={onModeChange}
      pinned={shown.pinned}
    />
  );
}

/** The footer button that brings hidden meters back; renders nothing while they show. */
export const SidebarResourceMetersRestoreItem = memo(function SidebarResourceMetersRestoreItem() {
  const [mode, setMode] = useResourceMeterMode();
  const gt = useGT();
  if (mode !== "hidden") return null;
  const label = gt("Show system resources");
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={() => setMode("detailed")} size="icon">
            <GaugeIcon />
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
});

/** Samples a machine now and, with `poll`, on an interval while it can be seen. */
function useHostResources(environmentId: EnvironmentId | null, poll: boolean) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.hostResources({ environmentId, input: {} }),
  );
  const isSidebarVisible = useSidebarVisibility();
  const wasCollapsed = useRef(false);
  const refreshIfVisible = useEffectEvent(() => {
    // A refresh drops the request in flight, so a slow machine would never get to answer.
    if (getDocumentActivity().visible && !query.isPending) query.refresh();
  });
  useEffect(() => {
    if (!poll) return;
    if (!isSidebarVisible) {
      wasCollapsed.current = true;
      return;
    }
    // The query already samples on mount. Only force a sample when reopening.
    if (wasCollapsed.current) {
      wasCollapsed.current = false;
      refreshIfVisible();
    }
    return subscribeBackgroundRefresh(refreshIfVisible, RESOURCE_METER_POLL_MS);
  }, [isSidebarVisible, poll]);
  return query;
}

/** Why a machine shows no readings; null while it reports them. */
function useMachineStatus() {
  const gt = useGT();
  return (machine: MeterMachine, failed: boolean): string | null => {
    if (machine.phase === "connecting" || machine.phase === "reconnecting") return gt("Connecting");
    if (machine.phase !== "connected") return gt("Offline");
    return failed ? gt("Unavailable") : null;
  };
}

function ResourceMetersPanel({
  machine,
  machines,
  mode,
  onMachineChange,
  onModeChange,
  pinned,
}: {
  machine: MeterMachine;
  machines: readonly MeterMachine[];
  mode: Exclude<ResourceMeterMode, "hidden">;
  onMachineChange: (environmentId: EnvironmentId | null) => void;
  onModeChange: (mode: ResourceMeterMode) => void;
  pinned: boolean;
}) {
  const gt = useGT();
  const machineStatus = useMachineStatus();
  const hasSeveralMachines = machines.length > 1;
  // Beside other machines, readings from before a disconnect would pass for current ones.
  const query = useHostResources(
    hasSeveralMachines && machine.phase !== "connected" ? null : machine.environmentId,
    true,
  );
  const failed = query.data === null && query.error !== null;

  // A lone machine that cannot report resources has nothing to show.
  if (failed && !hasSeveralMachines) return null;

  const status = hasSeveralMachines ? machineStatus(machine, failed) : null;
  const machineMenu = hasSeveralMachines ? (
    <MachineMenu
      compact={mode === "compact"}
      machine={machine}
      machines={machines}
      onMachineChange={onMachineChange}
      pinned={pinned}
      status={status}
    />
  ) : null;
  const meters = resourceMeters(query.data);
  const labels: Record<ResourceMeterKind, string> = {
    cpu: gt("CPU"),
    memory: gt("Memory"),
    disk: gt("Disk"),
  };
  const shortLabels: Record<ResourceMeterKind, string> = {
    cpu: gt("CPU", { $context: "short label for processor usage" }),
    memory: gt("MEM", { $context: "short label for memory usage" }),
    disk: gt("DSK", { $context: "short label for disk usage" }),
  };

  const tooltipFor = (meter: ResourceMeter): ReactNode => {
    const warnings: Record<ResourceMeterKind, string> = {
      cpu: gt("Under heavy load"),
      memory: gt("Memory is nearly full"),
      disk: gt("Disk is nearly full"),
    };
    const warning = meter.level === "normal" ? null : warnings[meter.kind];
    let detail: string | null = null;
    if (meter.kind === "cpu" && query.data !== null) {
      detail = gt("{count} cores", { count: query.data.cpuCount });
    } else if (meter.kind !== "cpu" && meter.availableBytes !== null) {
      detail = gt("{amount} free", { amount: formatBytes(meter.kind, meter.availableBytes) });
    }
    return (
      <span className="flex flex-col gap-0.5">
        <span>
          {labels[meter.kind]}
          {meter.value === null ? null : `: ${meter.value}`}
        </span>
        {detail === null ? null : <span className="text-muted-foreground">{detail}</span>}
        {warning === null ? null : <span>{warning}</span>}
      </span>
    );
  };

  const showMenu = async (position: { x: number; y: number }, source: ContextMenuSource) => {
    const api = readLocalApi();
    if (!api) return;
    const items: ContextMenuItem<MeterMenuItem>[] = [
      { id: "detailed", label: gt("Detailed"), checked: mode === "detailed" },
      { id: "compact", label: gt("Compact"), checked: mode === "compact" },
      { id: "hide", label: gt("Hide"), separatorBefore: true },
    ];
    const clicked = await settlePromise(() => api.contextMenu.show(items, position, source));
    if (clicked._tag === "Failure" || clicked.value === null) return;
    onModeChange(clicked.value === "hide" ? "hidden" : clicked.value);
  };
  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    void showMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };

  const nextMode = toggledResourceMeterMode(mode);
  const toggleLabel = nextMode === "compact" ? gt("Show compact") : gt("Show details");
  const toggle = (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={toggleLabel}
          className="shrink-0 text-muted-foreground/70 hover:text-foreground"
          onClick={() => onModeChange(nextMode)}
          onKeyDown={openContextMenuFromKeyboard}
          size="icon-micro"
          variant="ghost"
        />
      }
      label={
        <span className="flex flex-col gap-0.5">
          <span>{toggleLabel}</span>
          <span className="text-muted-foreground">{gt("Right-click for more options")}</span>
        </span>
      }
    >
      {nextMode === "compact" ? <ArrowsInLineVerticalIcon /> : <CaretUpDownIcon />}
    </SharedTooltipTrigger>
  );

  return (
    <div
      aria-label={gt("System resources")}
      className="flex items-center gap-1.5 px-2 pt-1 pb-0.5 text-[11px] text-muted-foreground"
      data-resource-meters={mode}
      onContextMenu={handleContextMenu}
      role="group"
    >
      {mode === "detailed" ? (
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {machineMenu}
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1">
            {meters.map((meter) => (
              <DetailedMeterRow
                key={meter.kind}
                label={shortLabels[meter.kind]}
                accessibleLabel={labels[meter.kind]}
                meter={meter}
                tooltip={tooltipFor(meter)}
              />
            ))}
          </div>
        </div>
      ) : (
        <>
          {machineMenu}
          <div className="flex min-w-0 flex-1 items-center justify-between gap-1">
            {status === null
              ? meters.map((meter) => (
                  <CompactMeter
                    key={meter.kind}
                    accessibleLabel={labels[meter.kind]}
                    meter={meter}
                    tooltip={tooltipFor(meter)}
                  />
                ))
              : status}
          </div>
        </>
      )}
      {toggle}
    </div>
  );
}

/** Names the machine on display and opens the list of all of them. */
function MachineMenu({
  compact,
  machine,
  machines,
  onMachineChange,
  pinned,
  status,
}: {
  compact: boolean;
  machine: MeterMachine;
  machines: readonly MeterMachine[];
  onMachineChange: (environmentId: EnvironmentId | null) => void;
  pinned: boolean;
  status: string | null;
}) {
  const gt = useGT();
  const kindById = useEnvironmentMachines();
  const kindOf = (id: EnvironmentId): EnvironmentMachineKind => kindById.get(id) ?? "server";
  const triggerLabel = gt("System resources of {machine}", { machine: machine.label });
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            aria-label={status === null ? triggerLabel : `${triggerLabel}: ${status}`}
            className={cn(
              "flex min-w-0 max-w-full shrink-0 cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-popup-open:text-foreground",
              !compact && "self-start",
            )}
            data-resource-meters-machine={machine.environmentId}
          />
        }
        label={
          <span className="flex flex-col gap-0.5">
            <span>{machine.label}</span>
            <span className="text-muted-foreground">
              {pinned ? gt("Always shown") : gt("Follows the open thread")}
            </span>
          </span>
        }
        side="top"
      >
        <EnvironmentMachineIcon
          aria-hidden
          className="size-3 shrink-0"
          kind={kindOf(machine.environmentId)}
        />
        {compact ? null : (
          <>
            <span className="min-w-0 truncate font-medium">{machine.label}</span>
            {status === null ? null : (
              <span className="shrink-0 text-muted-foreground/70">{status}</span>
            )}
            {/* Compact has no room for it: the readings would be cut short. */}
            <CaretDownIcon aria-hidden className="size-3 shrink-0 opacity-70" />
          </>
        )}
      </SharedTooltipTrigger>
      <MenuPopup
        align="start"
        className="w-64"
        // The portal still bubbles to the meters, whose own right-click menu would open on top.
        onContextMenu={(event) => event.stopPropagation()}
        side="top"
      >
        <MenuRadioGroup
          onValueChange={(value: string) =>
            onMachineChange(
              machines.find((item) => machineValue(item.environmentId) === value)?.environmentId ??
                null,
            )
          }
          value={pinned ? machineValue(machine.environmentId) : FOLLOW_VALUE}
        >
          {machines.map((item) => (
            <MachineMenuItem
              key={item.environmentId}
              kind={kindOf(item.environmentId)}
              machine={item}
              // The meters behind the menu already poll the machine they show.
              poll={item.environmentId !== machine.environmentId}
              selected={pinned && item.environmentId === machine.environmentId}
            />
          ))}
          <MenuSeparator />
          <MenuRadioItem closeOnClick value={FOLLOW_VALUE}>
            <span className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate">{gt("Follow the open thread")}</span>
              {pinned ? null : <CheckIcon aria-hidden className="size-3.5" />}
            </span>
          </MenuRadioItem>
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function MachineMenuItem({
  kind,
  machine,
  poll,
  selected,
}: {
  kind: EnvironmentMachineKind;
  machine: MeterMachine;
  poll: boolean;
  selected: boolean;
}) {
  const gt = useGT();
  const query = useHostResources(
    machine.phase === "connected" ? machine.environmentId : null,
    poll,
  );
  const status = useMachineStatus()(machine, query.data === null && query.error !== null);
  const labels: Record<ResourceMeterKind, string> = {
    cpu: gt("CPU"),
    memory: gt("Memory"),
    disk: gt("Disk"),
  };
  return (
    <MenuRadioItem closeOnClick label={machine.label} value={machineValue(machine.environmentId)}>
      <span className="flex flex-col gap-0.5 py-0.5">
        <span className="flex items-center gap-1.5">
          <EnvironmentMachineIcon aria-hidden className="size-3.5" kind={kind} />
          <span className="min-w-0 flex-1 truncate">{machine.label}</span>
          {selected ? <CheckIcon aria-hidden className="size-3.5" /> : null}
        </span>
        {status === null ? (
          <span className="grid grid-cols-[3fr_4fr_5fr] gap-2 text-muted-foreground text-xs tabular-nums">
            {resourceMeters(query.data).map((meter) => {
              const Icon = meter.level === "normal" ? METER_ICONS[meter.kind] : WarningIcon;
              return (
                <span key={meter.kind} className="flex min-w-0 items-center gap-1">
                  <Icon aria-hidden className={cn("size-3", ICON_CLASS[meter.level])} />
                  <span className="sr-only">{labels[meter.kind]}</span>
                  <span className="truncate">{meter.compactValue ?? "—"}</span>
                </span>
              );
            })}
          </span>
        ) : (
          <span className="text-muted-foreground text-xs">{status}</span>
        )}
      </span>
    </MenuRadioItem>
  );
}

function meterAriaProps(meter: ResourceMeter, label: string) {
  return {
    role: "meter",
    "aria-label": label,
    "aria-valuemin": 0,
    "aria-valuemax": 100,
    ...(meter.fraction === null ? {} : { "aria-valuenow": Math.round(meter.fraction * 100) }),
    ...(meter.value === null ? {} : { "aria-valuetext": meter.value }),
  } as const;
}

function LevelIcon({ level }: { level: ResourceMeterLevel }) {
  if (level === "normal") return null;
  return <WarningIcon aria-hidden className={cn("size-3 shrink-0", ICON_CLASS[level])} />;
}

function DetailedMeterRow({
  label,
  accessibleLabel,
  meter,
  tooltip,
}: {
  label: string;
  accessibleLabel: string;
  meter: ResourceMeter;
  tooltip: ReactNode;
}) {
  const still = usePreferStillGraphics();
  return (
    <SharedTooltipTrigger
      render={<div className="col-span-3 grid grid-cols-subgrid items-center" />}
      label={tooltip}
      side="right"
    >
      <span className="font-medium tracking-wide">{label}</span>
      <div
        {...meterAriaProps(meter, accessibleLabel)}
        className="h-1 overflow-hidden rounded-full bg-muted-foreground/15"
      >
        <div
          // Slide a full-width bar inside the clipped track. Animating the width instead
          // would lay out the page on every frame, several times a minute.
          className={cn(
            "h-full rounded-full",
            !still && "transition-transform duration-500 ease-out motion-reduce:transition-none",
            BAR_CLASS[meter.level],
          )}
          style={{ transform: `translateX(${((meter.fraction ?? 0) - 1) * 100}%)` }}
        />
      </div>
      <span className="flex items-center justify-end gap-1 tabular-nums">
        <LevelIcon level={meter.level} />
        {meter.value ?? "—"}
      </span>
    </SharedTooltipTrigger>
  );
}

function CompactMeter({
  accessibleLabel,
  meter,
  tooltip,
}: {
  accessibleLabel: string;
  meter: ResourceMeter;
  tooltip: ReactNode;
}) {
  const Icon = meter.level === "normal" ? METER_ICONS[meter.kind] : WarningIcon;
  return (
    <SharedTooltipTrigger
      render={
        <div
          {...meterAriaProps(meter, accessibleLabel)}
          className={cn(
            "flex min-w-0 items-center gap-1 tabular-nums",
            // "100%" cut to "10…" would read as an idle machine.
            meter.kind === "cpu" && "shrink-0",
          )}
        />
      }
      label={tooltip}
      side="top"
    >
      <Icon aria-hidden className={cn("size-3 shrink-0", ICON_CLASS[meter.level])} />
      <span className="truncate">{meter.compactValue ?? "—"}</span>
    </SharedTooltipTrigger>
  );
}
