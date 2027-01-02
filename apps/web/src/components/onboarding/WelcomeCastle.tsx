/** The castle grows while you set up: every step raises a room, and a knight moves into it. */
import { useMemo } from "react";

import still from "../../assets/castle/welcome.webp";
import type { Castle, CastleKnight, Handover } from "../castle/castle.logic";
import type { CastleActions } from "../castle/CastleSheet";
import { CastleStage } from "../castle/CastleStage";
import { useKnightsStill } from "../knights/KnightFigure";
import type { KnightHelmet, KnightRoom } from "../knights/knightLook.logic";

const ARRIVALS: ReadonlyArray<readonly [KnightHelmet, KnightRoom, string]> = [
  ["Classic", "Write", "#0042f0"],
  ["Drake", "Build", "#b8324a"],
  ["Orbit", "Read", "#1fa391"],
  ["Ronin", "Review", "#d8402f"],
];

const NO_HANDOVERS: ReadonlyArray<Handover> = [];
const nothing = () => Promise.resolve();
/** They only stand there: nobody works yet. */
const NO_ACTIONS: CastleActions = {
  open: () => undefined,
  openChat: () => undefined,
  answer: nothing,
  retry: nothing,
};

export function WelcomeCastle({ stepIndex }: { readonly stepIndex: number }) {
  const calm = useKnightsStill();
  const castle = useMemo((): Castle => {
    const knights = ARRIVALS.slice(0, stepIndex + 1).map(([helmet, room, cape]): CastleKnight => ({
      id: helmet,
      name: helmet,
      look: { helmet, colors: { cape } },
      room,
      doing: "working",
      task: null,
      need: null,
      needKey: null,
      byItself: false,
    }));
    return {
      knights,
      leaderId: null,
      next: ARRIVALS[stepIndex + 1]?.[0] ?? null,
      more: [],
      changesAt: null,
    };
  }, [stepIndex]);
  return (
    <div aria-hidden="true" className="relative size-full">
      {/* The living castle takes a moment the very first time. */}
      <img
        src={still}
        alt=""
        draggable={false}
        className="absolute inset-0 size-full object-cover object-bottom"
      />
      <CastleStage
        wordless
        castle={castle}
        handovers={NO_HANDOVERS}
        calm={calm}
        actions={NO_ACTIONS}
        className="size-full bg-transparent"
      />
    </div>
  );
}
