"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check } from "../LineIcons";

/**
 * A choice inside a sentence. The current words open a list of the options,
 * each with a note such as what it would add to the price. Follows the
 * select-only combobox pattern: arrows move, Enter picks, Escape closes.
 */
export function Picker<T extends string | number>({
  label,
  value,
  options,
  format,
  note,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  format: (value: T) => string;
  note: (value: T) => string;
  onChange: (value: T) => void;
}) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const current = options.indexOf(value);

  function show(index = current) {
    setAt(index);
    setOpen(true);
  }
  function pick(index: number) {
    onChange(options[index]);
    setOpen(false);
  }

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  // Keep the list on the screen when its word sits near either edge. Measured
  // from the word, because the list itself is still animating in.
  useLayoutEffect(() => {
    const element = list.current;
    if (!open || !element) return;
    const margin = 14;
    const left = root.current!.getBoundingClientRect().left + element.offsetLeft;
    const most = document.documentElement.clientWidth - margin - element.offsetWidth;
    element.style.setProperty("--nudge", `${Math.max(margin, Math.min(left, most)) - left}px`);
  }, [open]);

  function onKeyDown(event: KeyboardEvent) {
    const last = options.length - 1;
    if (event.key === "Tab") return setOpen(false);
    if (event.key === "Escape") {
      if (open) event.preventDefault();
      return setOpen(false);
    }
    const moves: Record<string, number> = {
      ArrowDown: open ? Math.min(last, at + 1) : current,
      ArrowUp: open ? Math.max(0, at - 1) : current,
      Home: 0,
      End: last,
    };
    if (event.key in moves) {
      event.preventDefault();
      if (open) setAt(moves[event.key]);
      else show(moves[event.key]);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) pick(at);
      else show();
    }
  }

  return (
    <span className="picker" ref={root} data-open={open}>
      <button
        type="button"
        role="combobox"
        aria-label={`${label}: ${format(value)}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open ? `${id}-${at}` : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        {format(value)}
      </button>
      {open && (
        <span
          className="picker-list"
          ref={list}
          role="listbox"
          id={`${id}-list`}
          aria-label={label}
        >
          {options.map((option, i) => (
            <span
              key={option}
              role="option"
              id={`${id}-${i}`}
              aria-selected={i === current}
              data-at={i === at}
              onPointerMove={() => setAt(i)}
              onClick={() => pick(i)}
            >
              <i aria-hidden="true">{i === current && <Check size={18} animated={false} />}</i>
              {format(option)}
              <small>{note(option)}</small>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
