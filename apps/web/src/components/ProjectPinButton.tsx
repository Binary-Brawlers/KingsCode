import type { ResolvedKeybindingsConfig } from "@kingscode/contracts";
import { useGT } from "gt-react";
import { PushPinIcon, PushPinSlashIcon } from "@phosphor-icons/react";
import type { KeyboardEvent } from "react";

import { resolveShortcutCommand } from "../keybindings";

import { cn } from "~/lib/utils";
import { Button } from "./ui/button";

/** The thread pin shortcut, which pins the highlighted row in a project list. */
export function isProjectPinShortcut(
  event: KeyboardEvent,
  keybindings: ResolvedKeybindingsConfig,
): boolean {
  return (
    resolveShortcutCommand(event.nativeEvent, keybindings, {
      platform: navigator.platform,
      context: { modelPickerOpen: false, editableFocus: true },
    }) === "thread.pin"
  );
}

/**
 * Pin toggle for a project row in a menu or list. A pinned project always shows its pin;
 * an unpinned one shows it only on the highlighted row. Keyboard users get a shortcut
 * from the list that hosts it, so the button stays out of the tab order.
 */
export function ProjectPinButton(props: {
  readonly name: string;
  readonly pinned: boolean;
  readonly onToggle: () => void;
  readonly shortcutLabel?: string | null;
}) {
  const gt = useGT();
  const action = props.pinned
    ? gt("Unpin {name}", { name: props.name })
    : gt("Pin {name}", { name: props.name });
  return (
    <span
      className={cn(
        "group/pin ml-auto flex",
        !props.pinned && "opacity-0 in-data-highlighted:opacity-100 pointer-coarse:opacity-100",
      )}
    >
      <Button
        size="icon-xs"
        variant="ghost-muted"
        tabIndex={-1}
        aria-hidden="true"
        title={
          props.shortcutLabel
            ? gt("{action} ({shortcut})", { action, shortcut: props.shortcutLabel })
            : action
        }
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          props.onToggle();
        }}
      >
        {props.pinned ? (
          <>
            <PushPinIcon className="size-3.5 group-hover/pin:hidden" />
            <PushPinSlashIcon className="hidden size-3.5 group-hover/pin:block" />
          </>
        ) : (
          <PushPinIcon className="size-3.5" />
        )}
      </Button>
    </span>
  );
}
