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
      {/* His soles are 13.6% above the edge of his picture. They stand on the stone in front of the stripes. */}
      <div className="absolute bottom-[5%] left-[54%] aspect-square h-[min(88%,37.5rem)] -translate-x-1/2 translate-y-[13.6%]">
        <KnightFigure
          look={look}
          reaction={reaction}
          onStage
          className="absolute inset-0 size-full"
          {...(state === undefined ? {} : { state })}
        />
      </div>
    </div>
  );
}
