import {
  formatKingsCodeFileLink,
  formatKingsCodeThreadLink,
  sanitizeExcalidrawLink,
} from "@kingscode/shared/excalidraw";
import { T, useGT } from "gt-react";
import { FileCodeIcon, GlobeIcon, LinkSimpleIcon, ChatIcon, LinkBreakIcon } from "@phosphor-icons/react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";

export interface BoardLinkThreadOption {
  readonly id: string;
  readonly title: string;
}

export function BoardLinkPopover(props: {
  readonly disabled: boolean;
  readonly selectedCount: number;
  readonly threads?: ReadonlyArray<BoardLinkThreadOption>;
  readonly onApplyLink: (link: string | null) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"file" | "thread" | "url">("file");
  const [filePath, setFilePath] = useState("");
  const [fileLine, setFileLine] = useState("");
  const [threadId, setThreadId] = useState("");
  const [externalUrl, setExternalUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleApply = () => {
    setError(null);
    if (mode === "file") {
      const parsedLine = fileLine.trim() ? Number(fileLine.trim()) : undefined;
      const link = formatKingsCodeFileLink(
        filePath.trim(),
        parsedLine !== undefined && Number.isInteger(parsedLine) && parsedLine > 0
          ? parsedLine
          : undefined,
      );
      if (!link) {
        setError(gt("Enter a valid workspace-relative file path."));
        return;
      }
      props.onApplyLink(link);
      setOpen(false);
      return;
    }
    if (mode === "thread") {
      const link = formatKingsCodeThreadLink(threadId.trim());
      if (!link) {
        setError(gt("Select or enter a valid thread ID."));
        return;
      }
      props.onApplyLink(link);
      setOpen(false);
      return;
    }
    const safe = sanitizeExcalidrawLink(externalUrl.trim());
    if (!safe) {
      setError(gt("Enter a valid https:// or kingscode:// URL."));
      return;
    }
    props.onApplyLink(safe);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            disabled={props.disabled || props.selectedCount === 0}
            title={gt("Link selected shape to a file, thread, or URL")}
          />
        }
      >
        <LinkSimpleIcon className="size-3.5" />
        <span className="hidden sm:inline">
          <T>Link</T>
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" className="w-80 p-3">
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-xs">
              <T>Link selected shape</T>
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                props.onApplyLink(null);
                setOpen(false);
              }}
            >
              <LinkBreakIcon className="size-3" />
              <T>Clear</T>
            </Button>
          </div>
          <div className="flex gap-1">
            <Button
              size="xs"
              variant={mode === "file" ? "secondary" : "ghost"}
              onClick={() => setMode("file")}
            >
              <FileCodeIcon className="size-3" />
              <T>File</T>
            </Button>
            <Button
              size="xs"
              variant={mode === "thread" ? "secondary" : "ghost"}
              onClick={() => setMode("thread")}
            >
              <ChatIcon className="size-3" />
              <T>Thread</T>
            </Button>
            <Button
              size="xs"
              variant={mode === "url" ? "secondary" : "ghost"}
              onClick={() => setMode("url")}
            >
              <GlobeIcon className="size-3" />
              <T>URL</T>
            </Button>
          </div>

          {mode === "file" ? (
            <div className="flex flex-col gap-2">
              <Input
                size="sm"
                placeholder={gt("src/auth/jwt.ts")}
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleApply();
                }}
              />
              <Input
                size="sm"
                placeholder={gt("Optional line number (e.g. 42)")}
                value={fileLine}
                onChange={(e) => setFileLine(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleApply();
                }}
              />
            </div>
          ) : mode === "thread" ? (
            <div className="flex flex-col gap-2">
              {props.threads && props.threads.length > 0 ? (
                <div className="flex max-h-36 flex-col gap-1 overflow-y-auto rounded-md border border-border p-1">
                  {props.threads.slice(0, 15).map((thread) => (
                    <button
                      key={thread.id}
                      type="button"
                      className={`truncate rounded px-2 py-1 text-left text-xs hover:bg-accent ${
                        threadId === thread.id ? "bg-accent font-medium" : ""
                      }`}
                      onClick={() => setThreadId(thread.id)}
                    >
                      {thread.title}
                    </button>
                  ))}
                </div>
              ) : null}
              <Input
                size="sm"
                placeholder={gt("Thread ID")}
                value={threadId}
                onChange={(e) => setThreadId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleApply();
                }}
              />
            </div>
          ) : (
            <Input
              size="sm"
              placeholder="https://..."
              value={externalUrl}
              onChange={(e) => setExternalUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleApply();
              }}
            />
          )}

          {error ? <p className="text-destructive text-xs">{error}</p> : null}

          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button size="xs" onClick={handleApply}>
              <T>Apply link</T>
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
