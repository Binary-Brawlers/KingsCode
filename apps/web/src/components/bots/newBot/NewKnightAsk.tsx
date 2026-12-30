/** The first question: what the knight should do. A template or a skill can answer it too. */
import type { BotDiscoverableSkill, BotTemplate, BotTemplateCategory } from "@kingscode/protocol";
import { useGT, useMessages } from "gt-react";
import { type FormEvent, useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "../../../lib/utils";
import { knightLookFor } from "../../knights/knightLook.logic";
import { KnightPicture } from "../../knights/KnightPicture";
import { Button } from "../../ui/button";
import { DialogTitle } from "../../ui/dialog";
import { Input } from "../../ui/input";
import {
  groupBotTemplates,
  TEMPLATE_CATEGORY_ORDER,
  templateCategoryLabel,
} from "../botTemplates.logic";
import { Picks } from "../knightForm/FormParts";
import { PICK_CLASS, PICKED_CLASS } from "../knightForm/formStyles";
import { listBotTemplates, listDiscoverableSkills, previewBotSkillImport } from "../useBots";
import { errorText, type SkillImport } from "./newBotTypes";

type Extra = "templates" | "skills";

export function NewKnightAsk({
  sentence,
  initialTemplateId,
  startWithSkills,
  onSentenceChange,
  onDraft,
  onTemplate,
  onSkill,
}: {
  readonly sentence: string;
  readonly initialTemplateId: string | undefined;
  readonly startWithSkills: boolean;
  readonly onSentenceChange: (sentence: string) => void;
  readonly onDraft: (sentence: string) => void;
  readonly onTemplate: (template: BotTemplate) => void;
  readonly onSkill: (skill: SkillImport) => void;
}) {
  const gt = useGT();
  const [extra, setExtra] = useState<Extra | null>(startWithSkills ? "skills" : null);
  const examples = [
    gt("Check new pull requests every weekday at 9 and tell me what matters"),
    gt("Write release notes every Friday at 4 pm"),
    gt("Watch for errors every night and wake me only if it is bad"),
  ];
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (sentence.trim().length > 0) onDraft(sentence);
  };
  return (
    <div className="my-auto grid max-w-xl gap-6">
      <DialogTitle className="text-3xl leading-tight font-medium tracking-tight sm:pr-10">
        {gt("What should this knight do?")}
      </DialogTitle>
      <form className="grid gap-1.5 rounded-2xl bg-foreground/6 p-2.5" onSubmit={submit}>
        <textarea
          rows={3}
          autoFocus
          aria-label={gt("What should this knight do?")}
          placeholder={gt("Say it in one sentence")}
          value={sentence}
          className="block w-full resize-none rounded-lg bg-transparent px-3 py-2 text-lg leading-normal outline-none placeholder:text-muted-foreground"
          onChange={(event) => onSentenceChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submit();
          }}
        />
        <Button
          type="submit"
          size="xl"
          className="justify-self-end"
          disabled={sentence.trim().length === 0}
        >
          {gt("Continue")}
        </Button>
      </form>
      <ul className="-ml-3 grid justify-items-start">
        {examples.map((example) => (
          <li key={example}>
            <button
              type="button"
              className="rounded-lg px-3 py-2 text-left text-base text-muted-foreground transition-colors hover:bg-foreground/6 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-[15px]"
              onClick={() => onDraft(example)}
            >
              {example}
            </button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        {(["templates", "skills"] as const).map((which) => (
          <button
            key={which}
            type="button"
            aria-expanded={extra === which}
            className={cn(PICK_CLASS, extra === which ? PICKED_CLASS : "bg-foreground/6 hover:bg-foreground/10")}
            onClick={() => setExtra(extra === which ? null : which)}
          >
            {which === "templates" ? gt("Start from a template") : gt("Import a skill")}
          </button>
        ))}
      </div>
      {extra === "templates" || initialTemplateId !== undefined ? (
        <Templates initialTemplateId={initialTemplateId} onPick={onTemplate} />
      ) : null}
      {extra === "skills" ? <Skills onUse={onSkill} /> : null}
    </div>
  );
}

function Templates({
  initialTemplateId,
  onPick,
}: {
  readonly initialTemplateId: string | undefined;
  readonly onPick: (template: BotTemplate) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [templates, setTemplates] = useState<ReadonlyArray<BotTemplate> | null>(null);
  const [category, setCategory] = useState<BotTemplateCategory>("coding");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loaded = useEffectEvent((all: ReadonlyArray<BotTemplate>) => {
    const wanted = all.find((template) => template.id === initialTemplateId);
    if (wanted) onPick(wanted);
    else setTemplates(all);
  });

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the templates from the daemon
  useEffect(() => {
    let active = true;
    listBotTemplates()
      .then((all) => {
        if (active) loaded(all);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  if (error !== null) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
        {error}
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setError(null);
            setAttempt(attempt + 1);
          }}
        >
          {gt("Try again")}
        </Button>
      </div>
    );
  }
  if (templates === null) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {gt("Loading templates…")}
      </p>
    );
  }
  const groups = groupBotTemplates(templates);
  const shown = groups.find((group) => group.category === category) ?? groups[0];
  return (
    <div className="grid gap-3">
      <Picks
        label={gt("Kind of work")}
        options={TEMPLATE_CATEGORY_ORDER.filter((entry) =>
          groups.some((group) => group.category === entry),
        ).map((entry) => ({ value: entry, label: templateCategoryLabel(entry, messages) }))}
        value={shown?.category ?? category}
        onPick={setCategory}
      />
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
        {shown?.templates.map((template) => (
          <li key={template.id} className="grid">
            <button
              type="button"
              className="flex flex-col gap-1.5 rounded-xl bg-foreground/6 p-2.5 pb-3.5 text-left transition-colors hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onPick(template)}
            >
              <KnightPicture
                look={knightLookFor(template.id, template.summary, template.avatar.color)}
                className="aspect-square w-full"
              />
              <span className="text-base font-medium sm:text-[15px]">{template.name}</span>
              <span className="line-clamp-3 text-sm leading-snug text-muted-foreground">
                {template.summary}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Finds a `SKILL.md`: one that is installed, behind a link, or a file. */
function Skills({ onUse }: { readonly onUse: (skill: SkillImport) => void }) {
  const gt = useGT();
  const [installed, setInstalled] = useState<ReadonlyArray<BotDiscoverableSkill>>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const isLink = /^https?:\/\//i.test(text.trim());

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- looks for skills installed on this computer
  useEffect(() => {
    let active = true;
    listDiscoverableSkills()
      .then((skills) => {
        if (active) setInstalled(skills);
      })
      // A link or a file still works without the list.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const read = async (source: SkillImport["source"]) => {
    setBusy(true);
    setError(null);
    try {
      onUse({ preview: await previewBotSkillImport(source), source });
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };

  const wanted = isLink ? "" : text.trim().toLowerCase();
  const found = installed.filter((skill) =>
    `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(wanted),
  );
  return (
    <div className="grid gap-3">
      <form
        className="flex flex-wrap gap-2 rounded-xl bg-foreground/6 p-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (isLink && !busy) void read({ sourceUrl: text.trim() });
        }}
      >
        <Input
          aria-label={gt("Link to a SKILL.md, or the name of an installed skill")}
          placeholder={
            installed.length === 0
              ? gt("Link to a SKILL.md")
              : gt("Link to a SKILL.md, or search installed skills")
          }
          className="min-w-52 flex-1 bg-background"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" disabled={!isLink || busy}>
          {busy ? gt("Reading…") : gt("Use it")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => file.current?.click()}
        >
          {gt("Choose a file")}
        </Button>
        <input
          ref={file}
          type="file"
          accept=".md,.markdown,.txt"
          hidden
          onChange={(event) => {
            const picked = event.target.files?.[0];
            event.target.value = "";
            if (!picked) return;
            picked.text().then(
              (rawMarkdown) => read({ rawMarkdown, fileName: picked.name }),
              (cause: unknown) => setError(errorText(cause)),
            );
          }}
        />
      </form>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {found.length === 0 ? null : (
        <ul className="max-h-64 overflow-y-auto">
          {found.map((skill) => (
            <li key={skill.path}>
              <button
                type="button"
                disabled={busy}
                className="grid w-full gap-0.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-foreground/6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60"
                onClick={() => void read({ sourcePath: skill.path })}
              >
                <span className="text-base font-medium sm:text-[15px]">{skill.name}</span>
                {skill.description ? (
                  <span className="line-clamp-1 text-sm text-muted-foreground">
                    {skill.description}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
