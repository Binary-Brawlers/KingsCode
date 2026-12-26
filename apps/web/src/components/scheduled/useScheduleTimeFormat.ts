import {
  formatSendLaterRemaining,
  formatSendLaterTime,
} from "@kingscode/client-runtime/send-later-time";
import { useMessages } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";

/** The zone messages are scheduled in: the one this device is set to. */
export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** How this device writes scheduled times, following the user's clock and language settings. */
export function useScheduleTimeFormat() {
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const timeZone = localTimeZone();
  const time = (sendAtMs: number, nowMs: number) =>
    formatSendLaterTime({
      sendAtMs,
      nowMs,
      timeZone,
      timestampFormat,
      ...(locale === undefined ? {} : { locale }),
      resolve,
    });
  return {
    timeZone,
    timestampFormat,
    locale,
    resolve,
    time,
    /** The time and how far off it is: "Tomorrow at 9:00 AM · in 15h 20m". */
    describe: (sendAtMs: number, nowMs: number) =>
      `${time(sendAtMs, nowMs)} · ${formatSendLaterRemaining({ sendAtMs, nowMs, resolve })}`,
  };
}
