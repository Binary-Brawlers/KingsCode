/** One living knight standing in the kingdom, beside the choices that change it. */
import stage from "../../assets/kingscode-knight-stage.webp";
import { cn } from "../../lib/utils";
import type { BotAvatarReaction } from "../bots/botAvatar.logic";
import { KnightFigure } from "./KnightFigure";
import type { KnightLook } from "./knightLook.logic";
import type { KnightState } from "./knightState.logic";

export function KnightScene({
  look,
  state,
  reaction = "none",
  className,
}: {
  readonly look: KnightLook;
  readonly state?: KnightState;
  readonly reaction?: BotAvatarReaction;
  readonly className?: string;
}) {
  return (
    <div className={cn("relative overflow-hidden bg-[#57a6f7]", className)}>
      <img
        src={stage}
        alt=""
        draggable={false}
        className="absolute inset-0 size-full object-cover object-bottom"
      />
      <div className="absolute bottom-[5%] left-1/2 aspect-square h-[min(88%,37.5rem)] -translate-x-1/2">
        <div
          aria-hidden="true"
          className="absolute inset-x-[24%] bottom-[0.5%] h-[7%] rounded-[50%] bg-[#342c54]/40"
        />
        <KnightFigure
          look={look}
          reaction={reaction}
          className="absolute inset-0 size-full"
          {...(state === undefined ? {} : { state })}
        />
      </div>
    </div>
  );
}
