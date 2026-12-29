/** Dresses an agent's knight: every choice shows on the knight at once. */
import type { KnightLook } from "@kingscode/protocol";
import { useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { PICK_CLASS, PICKED_CLASS, UNPICKED_CLASS } from "../bots/knightForm/formStyles";
import { KnightFigure } from "./KnightFigure";
import {
  KNIGHT_ARMOUR_COLORS,
  KNIGHT_CLOTH_COLORS,
  KNIGHT_EMBLEMS,
  KNIGHT_FINISHES,
  KNIGHT_HELMETS,
  KNIGHT_ITEMS,
  KNIGHT_NECKS,
  KNIGHT_SIDES,
  KNIGHT_TOPS,
} from "./knightLook.logic";
import { knightPartLabel } from "./knightLook.labels";

/** These bring their own color, so the armour color would change nothing. */
const COLORED_FINISHES: ReadonlySet<string> = new Set(["Gold", "DarkSteel"]);

export function KnightWardrobe({
  value,
  onChange,
  disabled = false,
  figure = true,
}: {
  readonly value: KnightLook;
  readonly onChange: (look: KnightLook) => void;
  readonly disabled?: boolean;
  /** Shows the knight beside the choices, for places that have no knight in view yet. */
  readonly figure?: boolean;
}) {
  const gt = useGT();
  const [all, setAll] = useState(false);
  const change = (part: Partial<KnightLook>) => onChange({ ...value, ...part });
  return (
    <div className={cn("grid items-start gap-5", figure && "sm:grid-cols-[13rem_minmax(0,1fr)]")}>
      {figure ? (
        <KnightFigure
          look={value}
          className="mx-auto aspect-square w-52 sm:sticky sm:top-0"
        />
      ) : null}
      <fieldset disabled={disabled} className="grid min-w-0 gap-4">
        {COLORED_FINISHES.has(value.finish) ? null : (
          <Colors
            label={gt("Armour")}
            colors={KNIGHT_ARMOUR_COLORS}
            value={value.armorColor}
            onPick={(armorColor) => change({ armorColor })}
          />
        )}
        <Choices
          label={gt("On the helmet")}
          options={KNIGHT_TOPS}
          value={value.top}
          onPick={(top) => change({ top })}
        />
        <Choices
          label={gt("Right hand")}
          options={KNIGHT_ITEMS}
          value={value.rightHand}
          onPick={(rightHand) => change({ rightHand })}
        />
        {all ? (
          <>
            <Choices
              label={gt("Left hand")}
              options={KNIGHT_ITEMS}
              value={value.leftHand}
              onPick={(leftHand) => change({ leftHand })}
            />
            <Colors
              label={gt("Cloth")}
              colors={KNIGHT_CLOTH_COLORS}
              value={value.clothColor}
              onPick={(clothColor) => change({ clothColor })}
            />
            <Colors
              label={gt("Plume")}
              colors={KNIGHT_CLOTH_COLORS}
              value={value.plumeColor}
              onPick={(plumeColor) => change({ plumeColor })}
            />
            <Choices
              label={gt("Helmet")}
              options={KNIGHT_HELMETS}
              value={value.helmet}
              onPick={(helmet) => change({ helmet })}
            />
            <Choices
              label={gt("Sides of the helmet")}
              options={KNIGHT_SIDES}
              value={value.sides}
              onPick={(sides) => change({ sides })}
            />
            <Choices
              label={gt("Around the neck")}
              options={KNIGHT_NECKS}
              value={value.neck}
              onPick={(neck) => change({ neck })}
            />
            <Choices
              label={gt("On the chest")}
              options={KNIGHT_EMBLEMS}
              value={value.emblem}
              onPick={(emblem) => change({ emblem })}
            />
            <Choices
              label={gt("Armour finish")}
              options={KNIGHT_FINISHES}
              value={value.finish}
              onPick={(finish) => change({ finish })}
            />
          </>
        ) : null}
        <button
          type="button"
          aria-expanded={all}
          className="justify-self-start rounded-md text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setAll(!all)}
        >
          {all ? gt("Fewer choices") : gt("More choices")}
        </button>
      </fieldset>
    </div>
  );
}

function Choices<T extends string>({
  label,
  options,
  value,
  onPick,
}: {
  readonly label: string;
  readonly options: ReadonlyArray<T>;
  readonly value: T;
  readonly onPick: (value: T) => void;
}) {
  const messages = useMessages();
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="grid gap-1.5">
      <span id={id} className="text-sm text-muted-foreground">
        {label}
      </span>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === value}
            className={cn(
              PICK_CLASS,
              option === value ? PICKED_CLASS : UNPICKED_CLASS,
            )}
            onClick={() => onPick(option)}
          >
            {knightPartLabel(option, messages)}
          </button>
        ))}
      </div>
    </div>
  );
}

function Colors({
  label,
  colors,
  value,
  onPick,
}: {
  readonly label: string;
  readonly colors: ReadonlyArray<string>;
  readonly value: string;
  readonly onPick: (color: string) => void;
}) {
  const gt = useGT();
  const id = useId();
  const current = value.toLowerCase();
  const own = !colors.includes(current);
  return (
    <div role="group" aria-labelledby={id} className="grid gap-1.5">
      <span id={id} className="text-sm text-muted-foreground">
        {label}
      </span>
      <div className="flex flex-wrap gap-2">
        {colors.map((color) => (
          <button
            key={color}
            type="button"
            aria-pressed={color === current}
            aria-label={gt("{part} color {color}", { part: label, color })}
            className={cn(
              "size-7 rounded-full border border-black/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              color === current && "ring-2 ring-primary ring-offset-2 ring-offset-background",
            )}
            style={{ backgroundColor: color }}
            onClick={() => onPick(color)}
          />
        ))}
        <label
          className={cn(
            "relative size-7 cursor-pointer overflow-hidden rounded-full border border-black/15 has-focus-visible:ring-2 has-focus-visible:ring-ring",
            own && "ring-2 ring-primary ring-offset-2 ring-offset-background",
          )}
          style={{
            background: own
              ? value
              : "conic-gradient(#e5484d, #f6c445, #2f9e6e, #2f5daa, #7c6bf0, #e5484d)",
          }}
        >
          <span className="sr-only">{gt("Your own {part} color", { part: label })}</span>
          <input
            type="color"
            value={value}
            className="absolute inset-0 cursor-pointer opacity-0"
            onChange={(event) => onPick(event.target.value)}
          />
        </label>
      </div>
    </div>
  );
}
