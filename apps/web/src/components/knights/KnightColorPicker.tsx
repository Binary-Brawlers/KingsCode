/**
 * Any color for one part of a knight: a square for its strength and brightness, a bar for its hue,
 * the new color above the one from before, and the exact numbers.
 */
import { useGT } from "gt-react";
import { EyedropperIcon, PlusIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";

import { hexToHsv, type HsvColor, hsvToHex } from "../../lib/color";
import { cn } from "../../lib/utils";
import { ColorHueSlider, ColorSaturationValuePlane } from "../ui/color-picker";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

/** Not in every browser, and not in the DOM types yet. */
interface ScreenColors {
  readonly EyeDropper?: new () => { open(): Promise<{ readonly sRGBHex: string }> };
}

export function KnightColorPicker({
  label,
  value,
  own,
  onPick,
}: {
  readonly label: string;
  /** `#rrggbb` */
  readonly value: string;
  /** The color is not one of the ready-made ones beside this. */
  readonly own: boolean;
  /** Called while the color is still being chosen, so the knight shows it at once. */
  readonly onPick: (color: string) => void;
}) {
  const gt = useGT();
  const before = useRef(value);
  const name = gt("Your own {part} color", { part: label });
  return (
    <Popover
      onOpenChange={(open, { reason }) => {
        if (open) before.current = value;
        else if (reason === "escape-key") onPick(before.current);
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={name}
            title={name}
            className={cn(
              "grid size-7 place-items-center rounded-full border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
              own
                ? "border-black/15 ring-2 ring-primary ring-offset-2 ring-offset-background"
                : "border-dashed border-foreground/40 text-muted-foreground hover:border-foreground/70 hover:text-foreground",
            )}
            style={own ? { backgroundColor: value } : undefined}
          >
            {own ? null : <PlusIcon aria-hidden="true" className="size-3.5" />}
          </button>
        }
      />
      <PopoverPopup side="bottom" align="end" sideOffset={8} padding="compact">
        <Panel label={label} start={value} onPick={onPick} />
      </PopoverPopup>
    </Popover>
  );
}

const channels = (hex: string) => {
  const number = Number.parseInt(hex.slice(1), 16);
  return [number >> 16, (number >> 8) & 255, number & 255] as const;
};

function Panel({
  label,
  start,
  onPick,
}: {
  readonly label: string;
  readonly start: string;
  readonly onPick: (color: string) => void;
}) {
  const gt = useGT();
  const [before] = useState(start);
  // Kept as hue, strength and brightness: a grey has no hue of its own to come back to.
  const [hsv, setHsv] = useState(() => hexToHsv(start));
  const color = hsvToHex(hsv.h, hsv.s, hsv.v);
  const rgb = channels(color);

  const choose = (next: HsvColor) => {
    setHsv(next);
    onPick(hsvToHex(next.h, next.s, next.v));
  };
  const chooseHex = (hex: string) => {
    setHsv(hexToHsv(hex));
    onPick(hex);
  };
  const setChannel = (at: number, value: number) => {
    const next = rgb.map((old, index) => (index === at ? value : old));
    chooseHex(`#${next.map((part) => part.toString(16).padStart(2, "0")).join("")}`);
  };
  const { EyeDropper } = window as ScreenColors;

  return (
    <div className="grid w-[24.5rem] max-w-full gap-3 py-1">
      <p className="text-sm font-medium">{label}</p>
      <div className="flex gap-3">
        <ColorSaturationValuePlane
          label={label}
          value={hsv}
          onChange={choose}
          className="h-auto min-h-52 min-w-0 flex-1 rounded-md"
        />
        <ColorHueSlider
          upright
          label={gt("{label} hue", { label })}
          value={hsv.h}
          onChange={(h) => choose({ ...hsv, h })}
        />
        <div className="grid w-34 content-start gap-2 text-xs text-muted-foreground">
          <div className="grid gap-1 text-center">
            {gt("New")}
            <div className="grid overflow-hidden rounded-md border border-black/15">
              <span className="h-7" style={{ backgroundColor: color }} />
              <button
                type="button"
                aria-label={gt("Back to the color from before")}
                title={gt("Back to the color from before")}
                className="h-7 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid"
                style={{ backgroundColor: before }}
                onClick={() => chooseHex(before)}
              />
            </div>
            {gt("Before")}
          </div>
          <div className="grid grid-cols-2 gap-x-2 gap-y-1">
            <Field
              letter="H"
              name={gt("Hue")}
              value={Math.round(hsv.h)}
              most={360}
              onChange={(h) => choose({ ...hsv, h })}
            />
            <Field
              letter="R"
              name={gt("Red")}
              value={rgb[0]}
              most={255}
              onChange={(value) => setChannel(0, value)}
            />
            <Field
              letter="S"
              name={gt("Saturation")}
              value={Math.round(hsv.s * 100)}
              most={100}
              onChange={(s) => choose({ ...hsv, s: s / 100 })}
            />
            <Field
              letter="G"
              name={gt("Green")}
              value={rgb[1]}
              most={255}
              onChange={(value) => setChannel(1, value)}
            />
            <Field
              letter="B"
              name={gt("Brightness")}
              value={Math.round(hsv.v * 100)}
              most={100}
              onChange={(v) => choose({ ...hsv, v: v / 100 })}
            />
            <Field
              letter="B"
              name={gt("Blue")}
              value={rgb[2]}
              most={255}
              onChange={(value) => setChannel(2, value)}
            />
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <HexField value={color} onChange={chooseHex} />
        {EyeDropper === undefined ? null : (
          <button
            type="button"
            className="ml-auto flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() =>
              void new EyeDropper().open().then(
                ({ sRGBHex }) => chooseHex(sRGBHex.toLowerCase()),
                // Stepping back with Escape changes nothing.
                () => undefined,
              )
            }
          >
            <EyedropperIcon aria-hidden="true" className="size-4" />
            {gt("Pick from the screen")}
          </button>
        )}
      </div>
    </div>
  );
}

const FIELD =
  "h-6 w-full min-w-0 rounded border border-input bg-background px-1 text-foreground tabular-nums outline-none focus:border-ring";

/** What is typed stays as it is until it is a number that fits. */
function Field({
  letter,
  name,
  value,
  most,
  onChange,
}: {
  readonly letter: string;
  readonly name: string;
  readonly value: number;
  readonly most: number;
  readonly onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const take = (text: string) => {
    setDraft(text);
    if (/^\d{1,3}$/.test(text) && Number(text) <= most) onChange(Number(text));
  };
  return (
    <label className="flex items-center gap-1" title={name}>
      <span aria-hidden="true" className="w-2.5 shrink-0">
        {letter}
      </span>
      <input
        inputMode="numeric"
        aria-label={name}
        className={FIELD}
        value={draft ?? String(value)}
        onFocus={(event) => event.target.select()}
        onChange={(event) => take(event.target.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(event) => {
          const step = { ArrowUp: 1, ArrowDown: -1 }[event.key];
          if (step === undefined) return;
          event.preventDefault();
          take(String(Math.max(0, Math.min(most, value + step * (event.shiftKey ? 10 : 1)))));
        }}
      />
    </label>
  );
}

function HexField({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (hex: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="flex items-center gap-1.5 text-sm text-muted-foreground">
      <span aria-hidden="true">#</span>
      <input
        aria-label={gt("Color code")}
        spellCheck={false}
        className={cn(FIELD, "h-8 w-24 px-2 text-sm")}
        value={draft ?? value.slice(1)}
        onFocus={(event) => event.target.select()}
        onChange={(event) => {
          const text = event.target.value.trim().replace(/^#/, "");
          setDraft(text);
          if (/^[0-9a-f]{6}$/i.test(text)) onChange(`#${text.toLowerCase()}`);
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}
