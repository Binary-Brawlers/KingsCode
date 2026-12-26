import {
  sendLaterPresets,
  type SendLaterPresetId,
} from "@kingscode/client-runtime/send-later-time";
import type { EnvironmentId } from "@kingscode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  CalendarClockIcon,
  CalendarIcon,
  ChevronDownIcon,
  GaugeIcon,
  ListIcon,
  MessagesSquareIcon,
  TimerIcon,
} from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import type { SendLaterMode } from "./sendLaterRequest";
import { useScheduledMessages } from "./useScheduledMessages";
import { useScheduleTimeFormat } from "./useScheduleTimeFormat";

/** What the chat hands the composer to schedule with. */
export interface SendLaterControls {
  readonly triggers: ReadonlyArray<string>;
  /** Why nothing can be scheduled from here right now. */
  readonly blockedReason: string | null;
  readonly scheduling: boolean;
  readonly onPreset: (id: SendLaterPresetId) => void;
  readonly onChoose: (mode: SendLaterMode) => void;
}

/** The arrow beside Send: when to send what the composer holds, and what is already waiting. */
export function SendLaterMenu({
  environmentId,
  triggers,
  blockedReason,
  scheduling,
  hasContent,
  disabled,
  onPreset,
  onChoose,
}: SendLaterControls & {
  readonly environmentId: EnvironmentId;
  readonly hasContent: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            className="rounded-full"
            aria-label={gt("Send later")}
            title={gt("Send later")}
            disabled={disabled || scheduling}
          />
        }
      >
        {scheduling ? <Spinner size="sm" aria-hidden="true" /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup side="top" align="end" className="w-72">
        {open ? (
          <SendLaterMenuItems
            environmentId={environmentId}
            triggers={triggers}
            unavailable={blockedReason ?? (hasContent ? null : gt("Write a message first."))}
            onPreset={onPreset}
            onChoose={onChoose}
          />
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

function SendLaterMenuItems({
  environmentId,
  triggers,
  unavailable,
  onPreset,
  onChoose,
}: Pick<SendLaterControls, "triggers" | "onPreset" | "onChoose"> & {
  readonly environmentId: EnvironmentId;
  readonly unavailable: string | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const { timeZone, timestampFormat } = useScheduleTimeFormat();
  const waiting = useScheduledMessages(environmentId).length;
  const disabled = unavailable !== null;
  const labels: Record<SendLaterPresetId, string> = {
    in_5_minutes: gt("In 5 minutes"),
    in_15_minutes: gt("In 15 minutes"),
    in_30_minutes: gt("In 30 minutes"),
    in_1_hour: gt("In 1 hour"),
    in_3_hours: gt("In 3 hours"),
    tomorrow_at_9am: gt("Tomorrow morning"),
  };
  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>{unavailable ?? gt("Send later")}</MenuGroupLabel>
        {sendLaterPresets({ nowMs, timeZone }).map((preset) => (
          <MenuItem key={preset.id} disabled={disabled} onClick={() => onPreset(preset.id)}>
            <MenuItemLabel>{labels[preset.id]}</MenuItemLabel>
            <MenuItemDetail>
              {formatShortTimestamp(new Date(preset.sendAtMs).toISOString(), timestampFormat)}
            </MenuItemDetail>
          </MenuItem>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem disabled={disabled} onClick={() => onChoose("delay")}>
        <TimerIcon />
        <T>Custom delay…</T>
      </MenuItem>
      <MenuItem disabled={disabled} onClick={() => onChoose("date")}>
        <CalendarIcon />
        <T>Pick a date and time…</T>
      </MenuItem>
      {triggers.includes("usage_reset") ? (
        <MenuItem disabled={disabled} onClick={() => onChoose("usage_reset")}>
          <GaugeIcon />
          <T>When usage resets…</T>
        </MenuItem>
      ) : null}
      {triggers.includes("after_turn") ? (
        <MenuItem disabled={disabled} onClick={() => onChoose("after_turn")}>
          <MessagesSquareIcon />
          <T>After another thread…</T>
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem onClick={() => void navigate({ to: "/scheduled" })}>
        {waiting > 0 ? <CalendarClockIcon /> : <ListIcon />}
        <MenuItemLabel>
          <T>View scheduled messages</T>
        </MenuItemLabel>
        {waiting > 0 ? <MenuItemDetail>{waiting}</MenuItemDetail> : null}
      </MenuItem>
    </>
  );
}
