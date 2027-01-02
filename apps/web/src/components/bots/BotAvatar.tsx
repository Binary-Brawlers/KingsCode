/** KingsBot with optional status badges, including for bots saved with legacy icons. */
import type { BotAvatar as BotAvatarValue } from "@kingscode/protocol";
import type { CSSProperties } from "react";

import type { KingsBotEvent } from "./kingsBotEvents";
import { useEffectiveBotMotion } from "./kingsBotSettings";
import { desktopDrawsInSoftware } from "./softwareGraphics";
import { KingsBotAvatar, type KingsBotPreview } from "./KingsBotAvatar";
import type { KingsBotActivity } from "./kingsBot.logic";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import {
  ambientPhaseOffsetSeconds,
  mixColor,
  type BotAvatarReaction,
  type BotMood,
  resolveBotAvatar,
} from "./botAvatar.logic";

const SIZES = {
  xs: "size-5",
  sm: "size-8",
  md: "size-10",
  lg: "size-14",
  xl: "size-20",
} as const;

export type BotAvatarSize = keyof typeof SIZES;

/** Render a live character or its matching poster for still and reduced motion views. */
export function BotAvatar({
  avatar,
  avatarKey,
  preview,
  dock = false,
  size = "sm",
  mood = "idle",
  reaction = "none",
  activity,
  liveEvent,
  welcome = false,
  interactive = false,
  still = false,
  badges = true,
  gazeTarget,
  className,
}: {
  readonly avatar: BotAvatarValue | null;
  /** Seeds the avatar of a bot that has none yet, usually the bot's id. */
  readonly avatarKey?: string;
  readonly preview?: KingsBotPreview | undefined;
  readonly dock?: boolean;
  readonly size?: BotAvatarSize;
  readonly mood?: BotMood;
  /** More specific Rive activity for queued runs or a live chat. */
  readonly activity?: KingsBotActivity | undefined;
  readonly liveEvent?: KingsBotEvent | undefined;
  readonly welcome?: boolean;
  /** Short-lived reaction when the user hovers nearby controls like Run, Pause or Delete. */
  readonly reaction?: BotAvatarReaction;
  /** Enables subtle cursor tracking and hover perk-up on larger cards and previews. */
  readonly interactive?: boolean;
  /** Draws without motion, for dense lists where many avatars would be busy. */
  readonly still?: boolean;
  /** Marks such as "!" over the bot. False leaves its face and gestures to tell its state. */
  readonly badges?: boolean;
  /** Normalized peer gaze vector in [-1, 1] for Rive eye-tracking when not hovered. */
  readonly gazeTarget?: { readonly x: number; readonly y: number } | null;
  readonly className?: string;
}) {
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const resolved = resolveBotAvatar(avatar, avatarKey ?? "bot");
  const motion = useEffectiveBotMotion();
  const reduce = motion !== "system" ? motion === "reduced" : reducedMotion;
  const animate = !still && !reduce && !desktopDrawsInSoftware();
  const phase = ambientPhaseOffsetSeconds(resolved.seed);
  const showDetailOverlays = badges && size !== "xs";
  const styleVars = {
    "--bot-avatar-phase": `${phase}s`,
  } as CSSProperties;

  return (
    <span
      aria-hidden="true"
      data-mood={mood}
      data-reaction={reaction}
      data-interactive={interactive ? "true" : "false"}
      data-animate={animate ? "true" : "false"}
      style={styleVars}
      className={cn("bot-avatar relative inline-flex shrink-0 select-none", SIZES[size], className)}
    >
      <KingsBotAvatar
        key={avatarKey}
        botId={avatarKey}
        avatar={resolved}
        preview={preview}
        dock={dock}
        gentle={motion === "gentle"}
        mood={mood}
        reaction={reaction}
        animate={animate}
        interactive={interactive}
        activity={activity}
        liveEvent={liveEvent}
        welcome={welcome}
        {...(gazeTarget === undefined ? {} : { gazeTarget })}
      />

      {showDetailOverlays &&
        (mood === "needs-you" ||
          mood === "quiet" ||
          mood === "failing" ||
          mood === "paused" ||
          mood === "backup") && (
          <svg
            viewBox="0 0 64 64"
            className="pointer-events-none absolute inset-0 size-full overflow-visible"
          >
            <MoodAccents mood={mood} color={resolved.color} />
          </svg>
        )}
    </span>
  );
}

function MoodAccents({ mood, color }: { readonly mood: BotMood; readonly color: string }) {
  if (mood === "paused") {
    return (
      <g className="bot-avatar-zzz-group" fill={mixColor(color, "#ffffff", 0.35)}>
        <text
          x="45"
          y="18"
          fontSize="8.5"
          fontWeight="700"
          fontFamily="ui-monospace, SFMono-Regular, monospace"
          className="bot-avatar-zzz bot-avatar-zzz-1"
        >
          z
        </text>
        <text
          x="51"
          y="11"
          fontSize="10"
          fontWeight="700"
          fontFamily="ui-monospace, SFMono-Regular, monospace"
          className="bot-avatar-zzz bot-avatar-zzz-2"
        >
          z
        </text>
        <text
          x="56"
          y="5"
          fontSize="7"
          fontWeight="700"
          fontFamily="ui-monospace, SFMono-Regular, monospace"
          className="bot-avatar-zzz bot-avatar-zzz-3"
        >
          z
        </text>
      </g>
    );
  }
  if (mood === "backup") {
    return (
      <g className="bot-avatar-cooldown">
        <circle
          cx="32"
          cy="32"
          r="30.5"
          fill="none"
          stroke="#f59e0b"
          strokeWidth="2.2"
          strokeDasharray="12 8 4 8"
          strokeLinecap="round"
        />
      </g>
    );
  }
  if (mood === "needs-you") {
    return (
      <g className="bot-avatar-question">
        <circle cx="53" cy="11" r="8" fill="var(--color-warning)" />
        <text
          x="53"
          y="14.5"
          textAnchor="middle"
          fontSize="10.5"
          fontWeight="800"
          fill="#111827"
          fontFamily="system-ui, -apple-system, sans-serif"
        >
          ?
        </text>
      </g>
    );
  }
  if (mood === "quiet") {
    return (
      <g className="bot-avatar-quiet-badge">
        <circle cx="53" cy="53" r="7.5" fill="#22c55e" />
        <path
          d="M49.5 53 l2.3 2.4 l4.7 -4.9"
          fill="none"
          stroke="#ffffff"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  }
  if (mood === "failing") {
    return (
      <g className="bot-avatar-alert-badge">
        <circle cx="53" cy="11" r="7.5" fill="var(--color-destructive)" />
        <path
          d="M53 7.5 v4.2 M53 14.3 v0.4"
          stroke="#ffffff"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
      </g>
    );
  }
  return null;
}
