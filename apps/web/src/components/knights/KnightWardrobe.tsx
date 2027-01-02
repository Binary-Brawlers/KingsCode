/** Dresses a knight: every choice shows on the knight at once. */
import { useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { PICK_CLASS, PICKED_CLASS, UNPICKED_CLASS } from "../bots/knightForm/formStyles";
import { KnightColorPicker } from "./KnightColorPicker";
import { KnightFigure } from "./KnightFigure";
import {
  ARMOUR_PARTS,
  HELMET_PARTS,
  KNIGHT_HELMETS,
  KNIGHT_PARTS,
  KNIGHT_ROOMS,
  type KnightLook,
  type KnightRoom,
  partColor,
  withPartColor,
} from "./knightLook.logic";
import { knightHelmetLabel, knightPartLabel, knightRoomLabel } from "./knightLook.labels";
import { KnightPicture } from "./KnightPicture";

const COLORS = [
  "#ebe9ef",
  "#2a2d3e",
  "#0e1c39",
  "#0042f0",
  "#2f9e6e",
  "#1fa391",
  "#f0c476",
  "#f0791f",
  "#d8402f",
  "#e58ba8",
  "#8e24ff",
] as const;

/** Colored together, until somebody wants to choose each plate. */
const PLATES = ["chest", "back", "shoulders", "gloves", "boots"] as const satisfies ReadonlyArray<
  keyof typeof ARMOUR_PARTS
>;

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
  const messages = useMessages();
  const plateColors = PLATES.map((part) => partColor(value, part));
  const onePlateColor = plateColors.every((color) => color === plateColors[0]);
  const [all, setAll] = useState(!onePlateColor);
  const paint = (parts: ReadonlyArray<string>, color: string) =>
    onChange(parts.reduce((look, part) => withPartColor(look, part, color), value));
  const part = (name: string) => (
    <Colors
      key={name}
      label={knightPartLabel(name, messages)}
      usual={KNIGHT_PARTS[name]!}
      value={partColor(value, name)}
      onPick={(color) => paint([name], color)}
    />
  );
  return (
    <div className={cn("grid items-start gap-5", figure && "sm:grid-cols-[13rem_minmax(0,1fr)]")}>
      {figure ? (
        <KnightFigure look={value} className="mx-auto aspect-square w-52 sm:sticky sm:top-0" />
      ) : null}
      <fieldset disabled={disabled} className="grid min-w-0 gap-4">
        <Helmets value={value} onChange={onChange} />
        {Object.keys(HELMET_PARTS[value.helmet]).map(part)}
        {all ? (
          PLATES.map(part)
        ) : (
          <Colors
            label={gt("Armour")}
            usual={ARMOUR_PARTS.chest}
            value={partColor(value, "chest")}
            onPick={(color) => paint(PLATES, color)}
          />
        )}
        {part("suit")}
        {part("cape")}
        <Rooms value={value} onChange={onChange} />
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <TextButton
            expanded={all}
            onClick={() => {
              if (all && !onePlateColor) paint(PLATES, partColor(value, "chest"));
              setAll(!all);
            }}
          >
            {all ? gt("One color for all armour") : gt("Color each part of the armour")}
          </TextButton>
          {Object.keys(value.colors).length === 0 ? null : (
            <TextButton onClick={() => onChange({ ...value, colors: {} })}>
              {gt("Back to the usual colors")}
            </TextButton>
          )}
        </div>
      </fieldset>
    </div>
  );
}

function Helmets({
  value,
  onChange,
}: {
  readonly value: KnightLook;
  readonly onChange: (look: KnightLook) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="grid gap-1.5">
      <span id={id} className="text-sm text-muted-foreground">
        {gt("Helmet")}
      </span>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(5rem,1fr))] gap-1.5">
        {KNIGHT_HELMETS.map((helmet) => (
          <button
            key={helmet}
            type="button"
            aria-pressed={helmet === value.helmet}
            className={cn(
              "grid justify-items-center gap-1 rounded-xl px-1 pt-1 pb-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              helmet === value.helmet ? PICKED_CLASS : "hover:bg-accent/50",
            )}
            onClick={() => onChange({ ...value, helmet })}
          >
            <KnightPicture look={{ helmet, colors: {} }} framing="Bust" className="size-16" />
            {knightHelmetLabel(helmet, messages)}
          </button>
        ))}
      </div>
    </div>
  );
}

function Rooms({
  value,
  onChange,
}: {
  readonly value: KnightLook;
  readonly onChange: (look: KnightLook) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const choose = (room: KnightRoom | null) => {
    const { room: _, ...look } = value;
    onChange(room === null ? look : { ...look, room });
  };
  return (
    <div role="group" aria-labelledby={id} className="grid gap-1.5">
      <span id={id} className="text-sm text-muted-foreground">
        {gt("Room in the castle")}
      </span>
      <div className="flex flex-wrap gap-1.5">
        {[null, ...KNIGHT_ROOMS].map((room) => {
          const picked = (value.room ?? null) === room;
          return (
            <button
              key={room ?? "job"}
              type="button"
              aria-pressed={picked}
              className={cn(PICK_CLASS, picked ? PICKED_CLASS : UNPICKED_CLASS)}
              onClick={() => choose(room)}
            >
              {room === null ? gt("Fits the job") : knightRoomLabel(room, messages)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function TextButton({
  expanded,
  onClick,
  children,
}: {
  readonly expanded?: boolean;
  readonly onClick: () => void;
  readonly children: string;
}) {
  return (
    <button
      type="button"
      {...(expanded === undefined ? {} : { "aria-expanded": expanded })}
      className="rounded-md text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Colors({
  label,
  usual,
  value,
  onPick,
}: {
  readonly label: string;
  /** Comes first, so the way back is easy to find. */
  readonly usual: string;
  readonly value: string;
  readonly onPick: (color: string) => void;
}) {
  const gt = useGT();
  const id = useId();
  const current = value.toLowerCase();
  const colors = [usual, ...COLORS.filter((color) => color !== usual)];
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
        <KnightColorPicker label={label} value={current} own={own} onPick={onPick} />
      </div>
    </div>
  );
}
