/** The parts the create and the edit screen are both made of. */
import { CaretDownIcon } from "@phosphor-icons/react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "../../../lib/utils";
import { Checkbox } from "../../ui/checkbox";
import { PICK_CLASS, PICKED_CLASS, UNPICKED_CLASS } from "./formStyles";

export type KnightRowId = "look" | "job" | "when" | "limits";

/** Stays mounted once it was open: closing it must not lose what was typed inside. */
function useOpened(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened || open;
}

/** One line that says how something is set, and opens to change it. */
export function KnightRow({
  title,
  line,
  open,
  onToggle,
  children,
}: {
  readonly title: string;
  readonly line: string;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children: ReactNode;
}) {
  const id = useId();
  const opened = useOpened(open);
  return (
    <section className={cn("rounded-2xl transition-colors", open && "bg-foreground/6")}>
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className="grid w-full grid-cols-[4.5rem_minmax(0,1fr)_1.125rem] items-center gap-3 rounded-2xl p-4 text-left text-base leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:text-[15px]"
          onClick={onToggle}
        >
          <span className="font-medium">{title}</span>
          <span className={cn("wrap-anywhere", !open && "line-clamp-2")}>{line}</span>
          <CaretDownIcon
            aria-hidden="true"
            className={cn(
              "size-4.5 transition-transform motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </button>
      </h3>
      <div id={id} hidden={!open} className={cn(open && "grid gap-4 px-4 pb-4")}>
        {opened ? children : null}
      </div>
    </section>
  );
}

export function Picks<T extends string>({
  label,
  options,
  value,
  onPick,
  disabled = false,
}: {
  /** Read out for the group; the choices themselves say enough on screen. */
  readonly label: string;
  readonly options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  readonly value: T;
  readonly onPick: (value: T) => void;
  readonly disabled?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          aria-pressed={option.value === value}
          className={cn(PICK_CLASS, option.value === value ? PICKED_CLASS : UNPICKED_CLASS)}
          onClick={() => onPick(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Tick({
  label,
  checked,
  onChange,
  disabled = false,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly disabled?: boolean;
}) {
  return (
    <label className="flex min-h-9 cursor-pointer items-center gap-3 text-base sm:text-[15px] pointer-coarse:min-h-11">
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onChange(next === true)}
      />
      {label}
    </label>
  );
}

export function Labelled({
  label,
  htmlFor,
  children,
}: {
  readonly label: string;
  /** Leave out for a group of controls. */
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  const Label = htmlFor === undefined ? "span" : "label";
  return (
    <div className="grid content-start gap-1.5">
      <Label
        className="text-sm text-muted-foreground"
        {...(htmlFor === undefined ? {} : { htmlFor })}
      >
        {label}
      </Label>
      {children}
    </div>
  );
}

/** Settings few people need, out of the way until asked for. */
export function More({
  label,
  initiallyOpen = false,
  children,
}: {
  readonly label: string;
  readonly initiallyOpen?: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const opened = useOpened(open);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-9 items-center gap-1.5 justify-self-start rounded-md text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen(!open)}
      >
        {label}
        <CaretDownIcon
          aria-hidden="true"
          className={cn("size-4 transition-transform", open && "rotate-180")}
        />
      </button>
      <div hidden={!open} className={cn(open && "grid gap-6")}>
        {opened ? children : null}
      </div>
    </>
  );
}
