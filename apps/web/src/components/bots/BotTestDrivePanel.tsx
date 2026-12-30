import type { Bot } from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronDownIcon, MessageCircleIcon, PlayIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { runBotNow } from "./useBots";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function BotTestDrivePanel({
  bot,
  hasUnsavedInstructions,
  onSaveInstructionsFirst,
}: {
  readonly bot: Bot;
  readonly hasUnsavedInstructions: boolean;
  readonly onSaveInstructionsFirst: () => Promise<boolean>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startedThreadId, setStartedThreadId] = useState<string | null | undefined>(undefined);

  const samplePrompts = [
    gt("Introduce yourself and summarize how you work"),
    gt("What would you check first on a new task?"),
    gt("Give me a sample status update"),
  ];

  const runTest = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy || bot.paused) return;
    setBusy(true);
    setError(null);
    setStartedThreadId(undefined);
    try {
      if (hasUnsavedInstructions) {
        const saved = await onSaveInstructionsFirst();
        if (!saved) {
          setBusy(false);
          return;
        }
      }
      const result = await runBotNow(bot.id, {
        prompt: trimmed,
        subject: "Test drive",
        runsIn: "new_chat",
      });
      setPrompt("");
      setStartedThreadId(result.run.threadId ?? null);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runTest(prompt);
  };

  return (
    <div className="rounded-2xl border border-border/70 bg-muted/15">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setOpen((current) => !current)}
      >
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            <PlayIcon aria-hidden="true" className="size-3.5 text-primary" />
            {gt("Test drive")}
          </p>
          <p className="text-xs text-muted-foreground">
            {gt("Send a quick test prompt to check tone and rules.")}
          </p>
        </div>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
        />
      </button>

      {open ? (
        <div className="space-y-3 border-t border-border/50 px-4 py-3.5">
          {bot.paused ? (
            <p className="rounded-xl border border-border/70 bg-background/60 px-3 py-2 text-xs text-muted-foreground">
              {gt("Resume this knight first to run a test prompt.")}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5">
                {samplePrompts.map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    disabled={busy}
                    className="rounded-full border border-border/70 bg-background/80 px-2.5 py-1 text-2xs text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setPrompt(sample)}
                  >
                    {sample}
                  </button>
                ))}
              </div>
              <form className="flex flex-col gap-2 sm:flex-row" onSubmit={handleSubmit}>
                <Input
                  value={prompt}
                  disabled={busy}
                  placeholder={gt("Ask a quick sample prompt…")}
                  aria-label={gt("Test drive prompt")}
                  className="flex-1 bg-background"
                  onChange={(event) => setPrompt(event.target.value)}
                />
                <Button type="submit" size="sm" disabled={busy || !prompt.trim()}>
                  <PlayIcon aria-hidden="true" className="size-3.5" />
                  {busy
                    ? gt("Running…")
                    : hasUnsavedInstructions
                      ? gt("Save & run test")
                      : gt("Run test")}
                </Button>
              </form>
            </>
          )}

          {error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          {startedThreadId !== undefined ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/[0.04] px-3 py-2 text-xs">
              <span className="font-medium text-foreground">{gt("Test run started")}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  void navigate({
                    to: "/bots",
                    search: {
                      bot: bot.id,
                      tab: "chat",
                      ...(startedThreadId ? { chat: startedThreadId } : {}),
                    },
                  })
                }
              >
                <MessageCircleIcon aria-hidden="true" className="size-3" />
                {gt("Open test chat")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
