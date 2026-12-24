import type { ProjectIconColor, ProjectIconOverride } from "@kingscode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { createElement, useState } from "react";

import { lucideIconByName } from "../lib/lucideIconByName";
import { cn } from "~/lib/utils";
import { deriveProjectIdentity } from "../projectIdentity";
import {
  filterProjectIconNames,
  firstEmoji,
  isValidProjectMonogram,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLORS,
  projectIconColorClassName,
} from "../projectIconOptions";
import { textDirection } from "~/textDirection";
import { ThreadGroupIcon } from "./ProjectFavicon";
import { ProjectMonogram } from "./ProjectMonogram";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { ScrollArea } from "./ui/scroll-area";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

const DEFAULT_ICON = "folder-code";

function PickerIcon({ name }: { name: string }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { className: "size-5" }) : null;
}

function iconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** The Edit group fields. `onIconChange` gets null while the draft is not a valid icon. */
export default function ThreadGroupIconEditor(props: {
  name: string;
  onNameChange: (name: string) => void;
  fallbackName: string;
  icon: ProjectIconOverride | null | undefined;
  onIconChange: (icon: ProjectIconOverride | null | undefined) => void;
  count: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const automatic = deriveProjectIdentity(props.fallbackName);
  const [mode, setMode] = useState<ProjectIconOverride["kind"]>(props.icon?.kind ?? "lucide");
  const [iconName, setIconName] = useState<string>(
    props.icon?.kind === "lucide" ? props.icon.name : DEFAULT_ICON,
  );
  const [color, setColor] = useState<ProjectIconColor>(
    props.icon && props.icon.kind !== "emoji" ? props.icon.color : automatic.color,
  );
  const [letters, setLetters] = useState(
    props.icon?.kind === "monogram" ? props.icon.text : automatic.monogram,
  );
  const [emoji, setEmoji] = useState(props.icon?.kind === "emoji" ? props.icon.emoji : "💻");
  const [query, setQuery] = useState("");
  const [customEmoji, setCustomEmoji] = useState("");

  const previewName = props.name.trim() || props.fallbackName;
  const icons = filterProjectIconNames(query);
  const selectedColorClassName = projectIconColorClassName(color);
  const monogram = letters.normalize("NFKC").trim().toUpperCase();
  const validMonogram = isValidProjectMonogram(monogram);

  const emitIcon = (next: {
    mode: ProjectIconOverride["kind"];
    iconName: string;
    color: ProjectIconColor;
    letters: string;
    emoji: string;
  }) => {
    if (next.mode === "lucide") {
      props.onIconChange({ kind: "lucide", name: next.iconName, color: next.color });
      return;
    }
    if (next.mode === "emoji") {
      const parsed = firstEmoji(next.emoji);
      props.onIconChange(parsed ? { kind: "emoji", emoji: parsed } : null);
      return;
    }
    const text = next.letters.normalize("NFKC").trim().toUpperCase();
    props.onIconChange(
      isValidProjectMonogram(text) ? { kind: "monogram", text, color: next.color } : null,
    );
  };

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="thread-group-name">
          <T>Name</T>
        </Label>
        <Input
          id="thread-group-name"
          dir="auto"
          autoFocus
          value={props.name}
          maxLength={80}
          autoComplete="off"
          aria-invalid={props.name.trim() === ""}
          onChange={(event) => props.onNameChange(event.currentTarget.value)}
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex h-6 items-center justify-between">
          <Label render={<div />}>
            <T>Preview</T>
          </Label>
          {props.icon !== undefined ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-destructive"
              onClick={() => props.onIconChange(undefined)}
            >
              <T>Remove icon</T>
            </Button>
          ) : null}
        </div>
        <div
          aria-hidden
          className="flex h-9 items-center gap-2 rounded-lg border border-border/60 px-2 text-sm font-medium"
        >
          {props.icon ? <ThreadGroupIcon icon={props.icon} className="size-4 shrink-0" /> : null}
          <span className="min-w-0 flex-1 truncate" dir={textDirection(previewName)}>
            {previewName}
          </span>
          <span className="text-xs font-normal text-secondary-label tabular-nums">
            {props.count}
          </span>
        </div>
      </div>

      <ToggleGroup
        aria-label={gt("Icon type")}
        variant="segmented"
        value={[mode]}
        onValueChange={(next) => {
          const value = next[0];
          if (value === "lucide" || value === "emoji" || value === "monogram") {
            setMode(value);
            emitIcon({ mode: value, iconName, color, letters, emoji });
          }
        }}
      >
        <Toggle value="lucide">
          <T>Icons</T>
        </Toggle>
        <Toggle value="emoji">
          <T>Emoji</T>
        </Toggle>
        <Toggle value="monogram">
          <T>Monogram</T>
        </Toggle>
      </ToggleGroup>

      {mode !== "emoji" ? (
        <div>
          <div className="mb-2 text-xs font-medium text-muted-foreground">
            <T>Color</T>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt("Icon color")}>
            {PROJECT_ICON_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={m(option.label)}
                aria-pressed={color === option.value}
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  color === option.value && "border-foreground/64",
                )}
                onClick={() => {
                  setColor(option.value);
                  emitIcon({ mode, iconName, color: option.value, letters, emoji });
                }}
              >
                <span className={cn("size-4 rounded-full", option.swatchClassName)} />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {mode === "lucide" ? (
        <div className="space-y-2">
          <Input
            type="text"
            role="searchbox"
            value={query}
            aria-label={gt("Search Lucide icons")}
            placeholder={gt("Search all Lucide icons")}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (
                event.key !== "Escape" ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229
              ) {
                return;
              }
              if (!query && !event.repeat) return;
              event.stopPropagation();
              setQuery("");
            }}
          />
          <div className="h-56">
            <ScrollArea scrollFade>
              {icons.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  <T>No icons found.</T>
                </p>
              ) : (
                <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
                  {icons.map((name) => (
                    <button
                      key={name}
                      type="button"
                      aria-label={iconLabel(name)}
                      aria-pressed={props.icon?.kind === "lucide" && iconName === name}
                      className={cn(
                        "flex aspect-square items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        props.icon?.kind === "lucide" &&
                          iconName === name &&
                          "border-border bg-accent",
                        selectedColorClassName,
                      )}
                      onClick={() => {
                        setIconName(name);
                        emitIcon({ mode: "lucide", iconName: name, color, letters, emoji });
                      }}
                    >
                      <PickerIcon name={name} />
                    </button>
                  ))}
                </div>
              )}
            </ScrollArea>
          </div>
        </div>
      ) : mode === "monogram" ? (
        <div className="flex items-center gap-4 py-2">
          <ProjectMonogram
            text={validMonogram ? monogram : automatic.monogram}
            color={color}
            className="size-12"
          />
          <div className="flex-1 space-y-2">
            <label htmlFor="thread-group-monogram" className="text-sm font-medium">
              <T>Letters</T>
            </label>
            <Input
              id="thread-group-monogram"
              value={letters}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setLetters(value);
                emitIcon({ mode: "monogram", iconName, color, letters: value, emoji });
              }}
              aria-describedby="thread-group-monogram-hint"
              aria-invalid={!validMonogram}
              autoComplete="off"
            />
            <p id="thread-group-monogram-hint" className="text-xs text-muted-foreground">
              <T>One or two letters or numbers.</T>
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <ScrollArea scrollFade className="max-h-56">
            <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
              {PROJECT_EMOJIS.map((option) => (
                <button
                  key={option.emoji}
                  type="button"
                  aria-label={m(option.label)}
                  aria-pressed={emoji === option.emoji}
                  className={cn(
                    "flex aspect-square items-center justify-center rounded-md border border-transparent text-xl outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    emoji === option.emoji && "border-border bg-accent",
                  )}
                  onClick={() => {
                    setEmoji(option.emoji);
                    emitIcon({ mode: "emoji", iconName, color, letters, emoji: option.emoji });
                  }}
                >
                  {option.emoji}
                </button>
              ))}
            </div>
          </ScrollArea>
          <div>
            <div className="mb-2 text-xs font-medium text-muted-foreground">
              <T>Or paste any emoji</T>
            </div>
            <Input
              value={customEmoji}
              aria-label={gt("Custom emoji")}
              placeholder={gt("Paste an emoji")}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setCustomEmoji(value);
                const nextEmoji = firstEmoji(value);
                if (nextEmoji) {
                  setEmoji(nextEmoji);
                  emitIcon({ mode: "emoji", iconName, color, letters, emoji: nextEmoji });
                }
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
