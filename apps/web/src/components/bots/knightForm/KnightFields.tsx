/** What is inside the Job, When and Limits rows, the same for a new knight and an old one. */
import type { ModelSelection } from "@kingscode/contracts";
import type { ProjectListResult } from "@kingscode/protocol";
import { useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";

import { getKingsCodeDaemonClient } from "../../../client/webDaemonClient";
import { runtimeModeOptions } from "../../chat/runtimeModeConfig";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { BotModelPicker } from "../BotModelPicker";
import { Labelled, Picks, Tick } from "./FormParts";
import { FREEDOM_LABELS, type KnightLimits, MAX_BACKUPS } from "./knightLimits.logic";
import { hasTime, type KnightWhen, type KnightWhenKind, whenLine } from "./knightWhen.logic";

export type KnightProject = ProjectListResult["projects"][number];

/** The projects on this computer, `null` until they are read. */
export function useProjects(wanted: boolean) {
  const [projects, setProjects] = useState<ReadonlyArray<KnightProject> | null>(null);
  const [error, setError] = useState<string | null>(null);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the daemon's project list once it is needed
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    getKingsCodeDaemonClient()
      .request<ProjectListResult>("project.list", {})
      .then((result) => {
        if (!active) return;
        setProjects(result.projects);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, [wanted]);
  return { projects, error };
}

export function JobText({
  purpose,
  instructions,
  instructionsHint,
  disabled = false,
  onPurposeChange,
  onInstructionsChange,
}: {
  readonly purpose: string;
  /** `null` while they are being read. */
  readonly instructions: string | null;
  /** Stands in the empty field. */
  readonly instructionsHint?: string | undefined;
  readonly disabled?: boolean;
  readonly onPurposeChange: (value: string) => void;
  readonly onInstructionsChange: (value: string) => void;
}) {
  const gt = useGT();
  const id = useId();
  return (
    <>
      <Labelled label={gt("In one sentence")} htmlFor={`${id}-purpose`}>
        <Textarea
          id={`${id}-purpose`}
          rows={2}
          className="bg-background"
          value={purpose}
          disabled={disabled}
          onChange={(event) => onPurposeChange(event.target.value)}
        />
      </Labelled>
      <Labelled label={gt("How they should work")} htmlFor={`${id}-how`}>
        <Textarea
          id={`${id}-how`}
          rows={6}
          className="max-h-80 overflow-y-auto bg-background"
          value={instructions ?? ""}
          disabled={disabled || instructions === null}
          placeholder={instructions === null ? gt("Loading…") : instructionsHint}
          onChange={(event) => onInstructionsChange(event.target.value)}
        />
      </Labelled>
    </>
  );
}

export interface KnownThing {
  readonly key: string;
  readonly name: string;
}

/** Files, links and folders the knight can look things up in. */
export function KnowledgeField({
  things,
  busy = false,
  onAddText,
  onAddFiles,
  onRemove,
}: {
  readonly things: ReadonlyArray<KnownThing>;
  readonly busy?: boolean;
  /** A link or a folder. Resolves to whether it was taken, so the field can be emptied. */
  readonly onAddText: (text: string) => boolean | Promise<boolean>;
  readonly onAddFiles: (files: ReadonlyArray<File>) => void;
  readonly onRemove: (key: string) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const add = async () => {
    const wanted = text.trim();
    if (wanted.length > 0 && (await onAddText(wanted))) setText("");
  };
  return (
    <Labelled label={gt("What they know")}>
      {things.length === 0 ? null : (
        <ul>
          {things.map((thing) => (
            <li
              key={thing.key}
              className="flex items-center justify-between gap-2 text-base sm:text-[15px]"
            >
              <span className="min-w-0 wrap-anywhere">{thing.name}</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={gt("Remove {name}", { name: thing.name })}
                onClick={() => onRemove(thing.key)}
              >
                {gt("Remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void add();
        }}
      >
        <Input
          aria-label={gt("Link or folder")}
          placeholder={gt("Link or folder")}
          className="min-w-40 flex-1 bg-background"
          value={text}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" variant="secondary" disabled={busy || text.trim().length === 0}>
          {gt("Add")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => file.current?.click()}
        >
          {gt("Choose files")}
        </Button>
        <input
          ref={file}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) onAddFiles(files);
          }}
        />
      </form>
    </Labelled>
  );
}

export function WhenChoices({
  when,
  tell,
  disabled = false,
  onChange,
  onTellChange,
}: {
  readonly when: KnightWhen;
  readonly tell: boolean;
  readonly disabled?: boolean;
  readonly onChange: (when: KnightWhen) => void;
  readonly onTellChange: (tell: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const options: Array<{ readonly value: KnightWhenKind; readonly label: string }> = [
    { value: "ask", label: gt("Only when I ask") },
    { value: "day", label: gt("Every day") },
    { value: "weekdays", label: gt("Weekdays") },
    { value: "friday", label: gt("Fridays") },
    { value: "pull_request", label: gt("When a pull request opens") },
  ];
  // Kept on offer after another choice, so trying one does not lose what the sentence said.
  if (when.other !== null) {
    options.push({ value: "other", label: whenLine({ ...when, kind: "other" }, messages) });
  }
  return (
    <>
      <Picks
        label={gt("When they work")}
        options={options}
        value={when.kind}
        disabled={disabled}
        onPick={(kind) => onChange({ ...when, kind })}
      />
      {hasTime(when.kind) ? (
        <label htmlFor={id} className="flex items-center gap-3 text-base sm:text-[15px]">
          {gt("At")}
          <Input
            id={id}
            type="time"
            className="w-36 bg-background"
            value={when.time}
            disabled={disabled}
            onChange={(event) => {
              // Emptying the field would leave no time to work at.
              if (event.target.value) onChange({ ...when, time: event.target.value });
            }}
          />
        </label>
      ) : null}
      <Tick
        label={gt("Tell me when they finish")}
        checked={tell}
        disabled={disabled}
        onChange={onTellChange}
      />
    </>
  );
}

export function LimitChoices({
  limits,
  defaultModel,
  projects,
  projectsError,
  disabled = false,
  onChange,
}: {
  readonly limits: KnightLimits;
  /** Shown while no model of its own is chosen. */
  readonly defaultModel: ModelSelection | null;
  readonly projects: ReadonlyArray<KnightProject> | null;
  readonly projectsError: string | null;
  readonly disabled?: boolean;
  readonly onChange: (limits: KnightLimits) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const change = (part: Partial<KnightLimits>) => onChange({ ...limits, ...part });
  const model = limits.model ?? defaultModel;
  // A project that was removed can still be let go of.
  const gone =
    projects === null
      ? []
      : limits.projectIds.filter((id) => !projects.some((project) => project.id === id));
  return (
    <>
      <Picks
        label={gt("Before changing something")}
        options={runtimeModeOptions.map((mode) => ({
          value: mode,
          label: messages(FREEDOM_LABELS[mode]),
        }))}
        value={limits.runtimeMode}
        disabled={disabled}
        onPick={(runtimeMode) => change({ runtimeMode })}
      />
      <div className="grid gap-1.5">
        <Picks
          label={gt("Workspaces")}
          options={[
            { value: "all", label: gt("Every workspace") },
            { value: "some", label: gt("Only some") },
          ]}
          value={limits.scope}
          disabled={disabled}
          onPick={(scope) => change({ scope })}
        />
        {limits.scope === "some" ? (
          projectsError !== null ? (
            <p role="alert" className="text-sm text-destructive">
              {projectsError}
            </p>
          ) : projects === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              {gt("Loading workspaces…")}
            </p>
          ) : projects.length + gone.length === 0 ? (
            <p className="text-sm text-muted-foreground">{gt("No workspaces added yet.")}</p>
          ) : (
            <div className="flex flex-wrap gap-x-6">
              {[
                ...projects.map(({ id, name }) => ({ id, name })),
                ...gone.map((id) => ({ id, name: gt("A workspace that was removed") })),
              ].map(({ id, name }) => (
                <Tick
                  key={id}
                  label={name}
                  checked={limits.projectIds.includes(id)}
                  disabled={disabled}
                  onChange={(on) =>
                    change({
                      projectIds: on
                        ? [...limits.projectIds, id]
                        : limits.projectIds.filter((entry) => entry !== id),
                    })
                  }
                />
              ))}
            </div>
          )
        ) : null}
      </div>
      <div>
        <Tick
          label={gt("Look things up on the web")}
          checked={limits.network}
          disabled={disabled}
          onChange={(network) => change({ network })}
        />
        <Tick
          label={gt("Read GitHub")}
          checked={limits.githubRead}
          disabled={disabled}
          onChange={(githubRead) =>
            change({ githubRead, githubWrite: githubRead && limits.githubWrite })
          }
        />
        <Tick
          label={gt("Comment and open pull requests on GitHub")}
          checked={limits.githubWrite}
          disabled={disabled}
          onChange={(githubWrite) =>
            change({ githubWrite, githubRead: githubWrite || limits.githubRead })
          }
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Labelled label={gt("AI model")}>
          {model === null ? (
            <p className="text-sm">{gt("Your default assistant")}</p>
          ) : (
            <BotModelPicker
              value={model}
              ariaLabel={gt("AI model")}
              disabled={disabled}
              onChange={(next) => change({ model: next })}
            />
          )}
        </Labelled>
        <Labelled label={gt("If it runs out")}>
          {limits.backups.map((backup, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- the order is what a backup is
            <div key={index} className="flex flex-wrap items-center gap-1.5">
              <BotModelPicker
                value={backup}
                ariaLabel={gt("Backup model {number}", { number: index + 1 })}
                disabled={disabled}
                onChange={(next) =>
                  change({
                    backups: limits.backups.map((entry, at) => (at === index ? next : entry)),
                  })
                }
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() =>
                  change({ backups: limits.backups.filter((_, at) => at !== index) })
                }
              >
                {gt("Remove")}
              </Button>
            </div>
          ))}
          {limits.backups.length < MAX_BACKUPS && model !== null ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="justify-self-start"
              disabled={disabled}
              onClick={() => change({ backups: [...limits.backups, model] })}
            >
              {gt("Use another model")}
            </Button>
          ) : null}
          <Tick
            label={gt("Wait until it is back")}
            checked={limits.waitForReset}
            disabled={disabled}
            onChange={(waitForReset) => change({ waitForReset })}
          />
        </Labelled>
      </div>
    </>
  );
}
