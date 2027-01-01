import type { DesktopBridge, DesktopUpdateState } from "@kingscode/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";

import {
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
} from "../desktopUpdate.logic";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { openDesktopUpdateReleaseNotes } from "../desktopUpdate.toast";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

function keyReleaseNoteItems(items: ReadonlyArray<string>) {
  const occurrences = new Map<string, number>();
  return items.map((item) => {
    const occurrence = occurrences.get(item) ?? 0;
    occurrences.set(item, occurrence + 1);
    return { item, key: JSON.stringify([item, occurrence]) };
  });
}

/** Feed times read "3h ago"; build days from a prerelease version read "today" or "2d ago". */
export function formatDesktopReleaseAge(releasedAt: string, resolve: MessageResolver): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(releasedAt);
  if (!day) return formatRelativeTimeLabel(releasedAt, undefined, resolve);
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round(
    (today - Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))) / 86_400_000,
  );
  return days <= 0 ? resolve(msg("today")) : resolve(msg("{days}d ago", { days }));
}

function ReleaseLink({
  children,
  className,
  releaseUrl,
  shell,
}: {
  readonly children: string;
  readonly className?: string;
  readonly releaseUrl: string;
  readonly shell: DesktopUpdateShell | undefined;
}) {
  return (
    <a
      className={cn(
        "mt-1 inline-flex items-center gap-1 rounded-sm text-xs leading-5 text-muted-foreground underline-offset-2 outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      )}
      href={releaseUrl}
      onClick={(event) => {
        event.preventDefault();
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
    >
      {children}
      <ArrowSquareOutIcon aria-hidden className="size-3 shrink-0" />
    </a>
  );
}

/** Shared release highlights list rendered in both the sidebar popover and update prompt modal. */
export function DesktopUpdateReleaseNotesList({
  className,
  fallbackVersion,
  shell,
  state,
  textSize = "xs",
}: {
  readonly className?: string;
  /** Used to link to the GitHub release when the update feed includes no highlights. */
  readonly fallbackVersion?: string | null;
  readonly shell: DesktopUpdateShell | undefined;
  readonly state: DesktopUpdateState;
  readonly textSize?: "xs" | "sm";
}) {
  const gt = useGT();
  const m = useMessages();
  const bodyTextClass = textSize === "sm" ? "text-sm leading-6" : "text-xs leading-5";
  const headingTextClass = textSize === "sm" ? "text-xs leading-5" : "text-xs leading-4";

  if (state.releaseNotes.length === 0) {
    const releaseUrl = getDesktopUpdateReleaseUrl(fallbackVersion ?? state.availableVersion);
    return (
      <div className={className}>
        <p className={cn(bodyTextClass, "text-muted-foreground")}>
          <T>A new version of KingsCode is available with the latest fixes and improvements.</T>
        </p>
        {releaseUrl ? (
          <ReleaseLink className="mt-2" releaseUrl={releaseUrl} shell={shell}>
            {gt("View release on GitHub")}
          </ReleaseLink>
        ) : null}
      </div>
    );
  }

  return (
    <div className={className}>
      {state.releaseNotes.map((releaseNote, index) => {
        const releaseUrl = getDesktopUpdateReleaseUrl(releaseNote.version);
        const omittedItemCount = Math.max(0, releaseNote.totalItems - releaseNote.items.length);
        const linkLabel =
          releaseNote.stats ??
          (omittedItemCount === 0
            ? gt("View release on GitHub")
            : gt(
                "{count, plural, one {{count} more change on GitHub} other {{count} more changes on GitHub}}",
                { count: omittedItemCount },
              ));

        const generated = releaseNote.stats !== undefined || releaseNote.intro !== undefined;
        return (
          <section className={index > 0 ? "mt-4" : undefined} key={releaseNote.version}>
            {generated ? (
              releaseNote.version !== state.availableVersion && (
                <h3 className={cn("mb-1 font-medium text-muted-foreground", headingTextClass)}>
                  {releaseNote.releasedAt
                    ? `${releaseNote.version} · ${formatDesktopReleaseAge(releaseNote.releasedAt, m)}`
                    : releaseNote.version}
                </h3>
              )
            ) : (
              <h3 className={cn("mb-2 font-semibold text-foreground", headingTextClass)}>
                {index === 0 ? (
                  <T>What's changed</T>
                ) : (
                  <T>
                    Changes in <Var>{releaseNote.version}</Var>
                  </T>
                )}
              </h3>
            )}
            {releaseNote.intro ? (
              <p className={cn("break-words text-popover-foreground", bodyTextClass)}>
                {releaseNote.intro}
              </p>
            ) : releaseNote.items.length > 0 ? (
              <ul
                className={cn(
                  "space-y-1.5 pl-4 text-popover-foreground/90",
                  bodyTextClass,
                )}
              >
                {keyReleaseNoteItems(releaseNote.items).map(({ item, key }) => {
                  const highlight = /^\*\*([^*]+)\*\* (.+)$/.exec(item);
                  return (
                    <li className="list-disc break-words" key={key}>
                      {highlight ? (
                        <>
                          <strong>{highlight[1]}</strong> {highlight[2]}
                        </>
                      ) : (
                        item
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {releaseNote.footer && (
              <p className={cn("mt-2 font-semibold", bodyTextClass)}>{releaseNote.footer}</p>
            )}
            {releaseUrl && (
              <ReleaseLink releaseUrl={releaseUrl} shell={shell}>
                {linkLabel}
              </ReleaseLink>
            )}
          </section>
        );
      })}
      {state.omittedReleaseCount > 0 ? (
        <div className="mt-3">
          <ReleaseLink releaseUrl={getDesktopUpdateReleaseHistoryUrl()} shell={shell}>
            {gt(
              "{count, plural, one {{count} older release on GitHub} other {{count} older releases on GitHub}}",
              { count: state.omittedReleaseCount },
            )}
          </ReleaseLink>
        </div>
      ) : null}
    </div>
  );
}

export function SidebarUpdateReleaseNotes({
  shell,
  state,
  tooltip,
}: {
  readonly shell: DesktopUpdateShell | undefined;
  readonly state: DesktopUpdateState;
  readonly tooltip: string;
}) {
  const m = useMessages();
  if (state.releaseNotes.length === 0) {
    return <>{tooltip}</>;
  }
  const releasedAt = state.releaseNotes.find(
    (releaseNote) => releaseNote.version === state.availableVersion,
  )?.releasedAt;

  return (
    <div className="flex max-h-[calc(var(--available-height)-0.5rem)] min-h-0 w-fit max-w-[min(24rem,calc(100vw-2rem))] flex-col text-left text-pretty">
      <div className="shrink-0 px-1">
        {state.status === "available" ? (
          <div>
            <div className="whitespace-nowrap text-sm leading-5 font-medium">
              <T>Update ready to download</T>
            </div>
            {state.availableVersion ? (
              <div className="mt-0.5 text-xs leading-4 text-muted-foreground">
                {releasedAt
                  ? `${state.availableVersion} · ${formatDesktopReleaseAge(releasedAt, m)}`
                  : state.availableVersion}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-sm leading-5 font-medium">{tooltip}</div>
        )}
      </div>
      <DesktopUpdateReleaseNotesList
        className="min-h-0 max-h-[min(28rem,calc(100vh-6rem))] overflow-y-auto px-1 pt-3 pb-1"
        shell={shell}
        state={state}
      />
    </div>
  );
}
