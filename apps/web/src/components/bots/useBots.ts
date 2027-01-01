/**
 * The daemon's bots: one snapshot from `bots.subscribe`, then the same snapshot pushed on the
 * `"bots"` topic after every change, with the mutation RPCs sent back.
 */
import type {
  Bot,
  BotAssignment,
  BotAssignmentArtifact,
  BotAssignmentArtifactMutationResult,
  BotAssignmentAttachArtifactInput,
  BotAssignmentCancelInput,
  BotAssignmentRetryStepInput,
  BotAssignmentCreateInput,
  BotAssignmentGetInput,
  BotAssignmentMutationResult,
  BotAssignmentReadArtifactInput,
  BotAssignmentReadArtifactResult,
  BotAssignmentSteerInput,
  BotAssignmentsListInput,
  BotAssignmentsListResult,
  BotSummariesListInput,
  BotSummariesListResult,
  BotSummarySnapshot,
  BotChatsListInput,
  BotChatsListResult,
  BotChatsNewInput,
  BotChatsNewResult,
  BotCreateInput,
  BotDeleteInput,
  BotDeleteResult,
  BotDiscoverableSkill,
  BotEventTrigger,
  BotEventTriggerDeleteInput,
  BotEventTriggerDeleteResult,
  BotEventTriggerMutationResult,
  BotEventTriggerRunNowInput,
  BotEventTriggerUpsertInput,
  BotEventTriggersListInput,
  BotEventTriggersListResult,
  BotHomeFile,
  BotItem,
  BotItemAnswerInput,
  BotItemCommentInput,
  BotItemMutationResult,
  BotItemSetStatusInput,
  BotItemShowInput,
  BotItemShowResult,
  BotItemStatus,
  BotItemsListInput,
  BotItemsListResult,
  BotKnowledgeAddFileInput,
  BotKnowledgeAddFolderInput,
  BotKnowledgeAddLinkInput,
  BotKnowledgeDeleteInput,
  BotKnowledgeDeleteResult,
  BotKnowledgeEntry,
  BotKnowledgeListInput,
  BotKnowledgeListResult,
  BotKnowledgeMutationResult,
  BotKnowledgeReadPreviewInput,
  BotKnowledgeReadPreviewResult,
  BotKnowledgeUpdateInput,
  BotListResult,
  BotMessage,
  BotMessagesListInput,
  BotMessagesListResult,
  BotMutationResult,
  BotReadHomeInput,
  BotReadHomeResult,
  BotRunNowInput,
  BotRunNowResult,
  BotRunsIn,
  BotRunsForThreadInput,
  BotRunsForThreadResult,
  BotRunsListInput,
  BotRunsListResult,
  BotSchedule,
  BotScheduleDeleteInput,
  BotScheduleDeleteResult,
  BotScheduleMutationResult,
  BotScheduleRunNowInput,
  BotScheduleUpsertInput,
  BotSchedulesListInput,
  BotSchedulesListResult,
  BotSetPausedInput,
  BotSkill,
  BotSkillCatalogInput,
  BotSkillCatalogResult,
  BotSkillDeleteInput,
  BotSkillDeleteResult,
  BotSkillImportPreview,
  BotSkillImportToBotInput,
  BotSkillImportToBotResult,
  BotSkillPreviewImportInput,
  BotSkillWriteInput,
  BotSkillWriteResult,
  BotSkillsListInput,
  BotSkillsListResult,
  BotTemplate,
  BotTemplatesResult,
  BotUpdateInput,
  BotWriteHomeInput,
  BotWriteHomeResult,
  TaskModelSelection,
} from "@kingscode/protocol";
import type { BotSummary } from "./botStatus.logic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isKingsCodeDaemonActive } from "@kingscode/client/daemonBootstrap";
import { getKingsCodeDaemonClient } from "../../client/webDaemonClient";
import { KINGSCODE_SUPPORTS } from "../../kingsCodeFeatures";

export interface BotsState {
  readonly bots: ReadonlyArray<Bot>;
  /** Whether the daemon's first snapshot has arrived. */
  readonly loaded: boolean;
  readonly offline: boolean;
  /** Why the list could not be read, if it could not. */
  readonly error: string | null;
}

export function useBots(): BotsState {
  const daemonActive = isKingsCodeDaemonActive();
  const [bots, setBots] = useState<ReadonlyArray<Bot>>([]);
  const [offline, setOffline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applySnapshot = useCallback((raw: unknown) => {
    const snapshot = raw as BotListResult;
    setBots(snapshot.bots);
    setOffline(false);
    setLoaded(true);
    setError(null);
  }, []);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- daemon topic subscription: the snapshot, then live changes
  useEffect(() => {
    if (!KINGSCODE_SUPPORTS.bots || !daemonActive) {
      setBots([]);
      setLoaded(false);
      setError(null);
      return;
    }
    const client = getKingsCodeDaemonClient();
    let active = true;
    const load = () => {
      client
        .request<BotListResult>("bots.subscribe", {})
        .then((snapshot) => {
          if (active) applySnapshot(snapshot);
        })
        .catch((cause: unknown) => {
          if (!active) return;
          setLoaded(true);
          setError(cause instanceof Error ? cause.message : String(cause));
        });
    };
    const unlisten = client.subscribeTopic("bots", (payload) => {
      if (active) applySnapshot(payload);
    });
    load();
    // A dropped socket misses changes; ask again after it reconnects.
    let dropped = false;
    const unlistenConnection =
      typeof client.onConnectionStateChange === "function"
        ? client.onConnectionStateChange((state) => {
            if (state !== "connected") {
              setOffline(true);
              dropped = true;
              return;
            }
            if (!dropped) return;
            dropped = false;
            load();
          })
        : () => undefined;
    return () => {
      active = false;
      unlisten();
      unlistenConnection();
    };
  }, [daemonActive, applySnapshot]);

  return useMemo(
    () => ({ bots, loaded, error, offline: loaded && offline }),
    [bots, loaded, error, offline],
  );
}

function request<TResult>(method: string, params: unknown): Promise<TResult> {
  return getKingsCodeDaemonClient().request<TResult>(method, params);
}

/** The starter bots the gallery offers, in catalog order. */
export async function listBotTemplates(): Promise<ReadonlyArray<BotTemplate>> {
  const result = await request<BotTemplatesResult>("bots.templates", {});
  return result.templates;
}

/** Create a bot; the daemon also creates its home chat. */
export async function createBot(input: BotCreateInput): Promise<Bot> {
  const result = await request<BotMutationResult>("bots.create", input);
  return result.bot;
}

/** Change some of a bot's settings; omitted fields keep their stored value. */
export async function updateBot(input: BotUpdateInput): Promise<Bot> {
  const result = await request<BotMutationResult>("bots.update", input);
  return result.bot;
}

/** Pause or resume a bot. */
export async function setBotPaused(id: string, paused: boolean): Promise<Bot> {
  const input: BotSetPausedInput = { id, paused };
  const result = await request<BotMutationResult>("bots.setPaused", input);
  return result.bot;
}

/** Delete a bot; its chats are archived and its files kept aside. */
export function deleteBot(id: string): Promise<BotDeleteResult> {
  const input: BotDeleteInput = { id };
  return request<BotDeleteResult>("bots.delete", input);
}

/** Read one of a bot's home files: its `SOUL.md` or `MEMORY.md`. */
export function readBotHome(id: string, file: BotHomeFile): Promise<BotReadHomeResult> {
  const input: BotReadHomeInput = { id, file };
  return request<BotReadHomeResult>("bots.readHome", input);
}

/** Replace one of a bot's home files (at most 64 KB of content). */
export function writeBotHome(
  id: string,
  file: BotHomeFile,
  content: string,
): Promise<BotWriteHomeResult> {
  const input: BotWriteHomeInput = { id, file, content };
  return request<BotWriteHomeResult>("bots.writeHome", input);
}

/** List every `.md` playbook in a bot's `skills/` folder. */
export async function listBotSkills(id: string): Promise<ReadonlyArray<BotSkill>> {
  const input: BotSkillsListInput = { id };
  const result = await request<BotSkillsListResult>("bots.skills.list", input);
  return result.skills;
}

/** Create or replace one `.md` playbook in a bot's `skills/` folder. */
export async function writeBotSkill(id: string, name: string, content: string): Promise<BotSkill> {
  const input: BotSkillWriteInput = { id, name, content };
  const result = await request<BotSkillWriteResult>("bots.skills.write", input);
  return result.skill;
}

/** Delete one `.md` playbook from a bot's `skills/` folder. */
export function deleteBotSkill(id: string, name: string): Promise<BotSkillDeleteResult> {
  const input: BotSkillDeleteInput = { id, name };
  return request<BotSkillDeleteResult>("bots.skills.delete", input);
}

/** Discover local `SKILL.md` skills installed on this computer. */
export async function listDiscoverableSkills(
  projectCwd?: string,
): Promise<ReadonlyArray<BotDiscoverableSkill>> {
  const input: BotSkillCatalogInput = projectCwd === undefined ? {} : { projectCwd };
  const result = await request<BotSkillCatalogResult>("bots.skills.catalog", input);
  return result.skills;
}

/** Parse a local path, GitHub/raw URL, or pasted `SKILL.md` into a specialist draft. */
export function previewBotSkillImport(
  input: BotSkillPreviewImportInput,
): Promise<BotSkillImportPreview> {
  return request<BotSkillImportPreview>("bots.skills.previewImport", input);
}

/** Install a `SKILL.md` (and any local companion files) onto an existing specialist. */
export function importSkillToBot(
  input: BotSkillImportToBotInput,
): Promise<BotSkillImportToBotResult> {
  return request<BotSkillImportToBotResult>("bots.skills.importToBot", input);
}

/** List all files, images, links, and live folders attached to a specialist. */
export async function listBotKnowledge(id: string): Promise<ReadonlyArray<BotKnowledgeEntry>> {
  const input: BotKnowledgeListInput = { id };
  const result = await request<BotKnowledgeListResult>("bots.knowledge.list", input);
  return result.entries;
}

/** Attach a base64-encoded file or reference image to a specialist's knowledge pack. */
export async function addBotKnowledgeFile(
  input: BotKnowledgeAddFileInput,
): Promise<BotKnowledgeEntry> {
  const result = await request<BotKnowledgeMutationResult>("bots.knowledge.addFile", input);
  return result.entry;
}

/** Save a reference URL (with optional markdown snapshot) to a specialist's knowledge pack. */
export async function addBotKnowledgeLink(
  input: BotKnowledgeAddLinkInput,
): Promise<BotKnowledgeEntry> {
  const result = await request<BotKnowledgeMutationResult>("bots.knowledge.addLink", input);
  return result.entry;
}

/** Mount a local directory as a live read-only reference folder on a specialist. */
export async function addBotKnowledgeFolder(
  input: BotKnowledgeAddFolderInput,
): Promise<BotKnowledgeEntry> {
  const result = await request<BotKnowledgeMutationResult>("bots.knowledge.addFolder", input);
  return result.entry;
}

/** Edit an existing knowledge entry's title, note, or tag. */
export async function updateBotKnowledge(
  input: BotKnowledgeUpdateInput,
): Promise<BotKnowledgeEntry> {
  const result = await request<BotKnowledgeMutationResult>("bots.knowledge.update", input);
  return result.entry;
}

/** Remove an entry from a specialist's knowledge pack (never deletes live mounted folders). */
export function deleteBotKnowledge(id: string, entryId: string): Promise<BotKnowledgeDeleteResult> {
  const input: BotKnowledgeDeleteInput = { id, entryId };
  return request<BotKnowledgeDeleteResult>("bots.knowledge.delete", input);
}

/** Read an inline preview (image data URI payload, text snippet, or folder listing). */
export function readBotKnowledgePreview(
  id: string,
  entryId: string,
): Promise<BotKnowledgeReadPreviewResult> {
  const input: BotKnowledgeReadPreviewInput = { id, entryId };
  return request<BotKnowledgeReadPreviewResult>("bots.knowledge.readPreview", input);
}

/** A bot's chats and its home chat, which may not exist yet. */
export function listBotChats(id: string): Promise<BotChatsListResult> {
  const input: BotChatsListInput = { id };
  return request<BotChatsListResult>("bots.chats.list", input);
}

/** A bot's runs, newest first; `limit` caps how many come back. */
export function listBotRuns(id: string, limit?: number): Promise<BotRunsListResult> {
  const input: BotRunsListInput = limit === undefined ? { id } : { id, limit };
  return request<BotRunsListResult>("bots.runs.list", input);
}

export interface RunBotNowOptions {
  readonly prompt?: string | undefined;
  /** The user's own words, which the knight's chat shows in place of the prompt. */
  readonly asked?: string | undefined;
  readonly projectId?: string | undefined;
  readonly sourceThreadId?: string | undefined;
  readonly subject?: string | undefined;
  readonly runsIn?: BotRunsIn | undefined;
  readonly modelOverride?: TaskModelSelection | undefined;
}

/** The work knights were asked for in one thread, with their whole reports, oldest first. */
export function listThreadBotWork(threadId: string): Promise<BotRunsForThreadResult> {
  const input: BotRunsForThreadInput = { threadId };
  return request<BotRunsForThreadResult>("bots.runs.forThread", input);
}

/** The daemon admits the first run and owns every later handoff. */
export function runKnightOrder(steps: BotRunNowInput[]): Promise<BotRunNowResult> {
  return request<BotRunNowResult>("bots.runOrder", steps);
}

/** Start a run of a bot; the daemon refuses while it is paused or over its limits. */
export function runBotNow(
  id: string,
  promptOrOptions?: string | RunBotNowOptions,
): Promise<BotRunNowResult> {
  const input: BotRunNowInput =
    promptOrOptions === undefined
      ? { id }
      : typeof promptOrOptions === "string"
        ? { id, prompt: promptOrOptions }
        : {
            id,
            ...(promptOrOptions.prompt === undefined ? {} : { prompt: promptOrOptions.prompt }),
            ...(promptOrOptions.asked === undefined ? {} : { asked: promptOrOptions.asked }),
            ...(promptOrOptions.projectId === undefined
              ? {}
              : { projectId: promptOrOptions.projectId }),
            ...(promptOrOptions.sourceThreadId === undefined
              ? {}
              : { sourceThreadId: promptOrOptions.sourceThreadId }),
            ...(promptOrOptions.subject === undefined ? {} : { subject: promptOrOptions.subject }),
            ...(promptOrOptions.runsIn === undefined ? {} : { runsIn: promptOrOptions.runsIn }),
            ...(promptOrOptions.modelOverride === undefined
              ? {}
              : { modelOverride: promptOrOptions.modelOverride }),
          };
  return request<BotRunNowResult>("bots.runNow", input);
}

/** List recent inter-agent collaboration messages, newest first. */
export function listBotMessages(botId?: string, limit = 40): Promise<BotMessagesListResult> {
  const input: BotMessagesListInput = {
    ...(botId === undefined ? {} : { botId }),
    limit,
  };
  return request<BotMessagesListResult>("bots.messages.list", input);
}

export function listBotSummaries(runsLimit = 3): Promise<BotSummariesListResult> {
  return request("bots.summaries.list", { runsLimit } satisfies BotSummariesListInput);
}

export function listBotAssignments(
  input: BotAssignmentsListInput = {},
): Promise<BotAssignmentsListResult> {
  return request("bots.assignments.list", input);
}

export async function getBotAssignment(id: string): Promise<BotAssignment> {
  return (
    await request<BotAssignmentMutationResult>("bots.assignments.get", {
      id,
    } satisfies BotAssignmentGetInput)
  ).assignment;
}

export async function createBotAssignment(input: BotAssignmentCreateInput): Promise<BotAssignment> {
  return (await request<BotAssignmentMutationResult>("bots.assignments.create", input)).assignment;
}

export async function steerBotAssignment(input: BotAssignmentSteerInput): Promise<BotAssignment> {
  return (await request<BotAssignmentMutationResult>("bots.assignments.steer", input)).assignment;
}

export async function retryBotAssignmentStep(
  input: BotAssignmentRetryStepInput,
): Promise<BotAssignment> {
  return (await request<BotAssignmentMutationResult>("bots.assignments.retryStep", input))
    .assignment;
}

export async function cancelBotAssignment(input: BotAssignmentCancelInput): Promise<BotAssignment> {
  return (await request<BotAssignmentMutationResult>("bots.assignments.cancel", input)).assignment;
}

export async function attachBotAssignmentArtifact(
  input: BotAssignmentAttachArtifactInput,
): Promise<BotAssignmentArtifact> {
  return (
    await request<BotAssignmentArtifactMutationResult>("bots.assignments.attachArtifact", input)
  ).artifact;
}

export function readBotAssignmentArtifact(
  assignmentId: string,
  artifactId: string,
): Promise<BotAssignmentReadArtifactResult> {
  return request("bots.assignments.readArtifact", {
    assignmentId,
    artifactId,
  } satisfies BotAssignmentReadArtifactInput);
}

interface BotTopics {
  messages: BotMessagesListResult;
  summaries: BotSummariesListResult;
  assignments: BotAssignmentsListResult;
}

function useBotTopic<K extends keyof BotTopics>(key: K, limit: number): BotTopics[K] | undefined {
  const daemonActive = isKingsCodeDaemonActive();
  const [snapshot, setSnapshot] = useState<BotTopics[K]>();

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- subscribe to daemon snapshots and restore the subscription after reconnect
  useEffect(() => {
    if (!KINGSCODE_SUPPORTS.bots || !daemonActive) {
      setSnapshot(undefined);
      return;
    }
    const client = getKingsCodeDaemonClient();
    const params =
      key === "summaries"
        ? { runsLimit: limit }
        : key === "assignments"
          ? { includeClosed: true, limit }
          : { limit };
    let active = true;
    let revision = 0;
    const publish = (payload: unknown) => {
      if (!active || !Array.isArray((payload as Record<string, unknown>)?.[key])) return;
      revision++;
      setSnapshot(payload as BotTopics[K]);
    };
    const load = () => {
      const current = ++revision;
      client
        .request<BotTopics[K]>(`bots.${key}.subscribe`, params)
        .then((result) => {
          if (revision === current) publish(result);
        })
        .catch(() => undefined);
    };
    const unlisten = client.subscribeTopic(`bot_${key}`, publish);
    load();
    let dropped = false;
    const unlistenConnection =
      typeof client.onConnectionStateChange === "function"
        ? client.onConnectionStateChange((state) => {
            if (state !== "connected") {
              dropped = true;
              return;
            }
            if (!dropped) return;
            dropped = false;
            load();
          })
        : () => undefined;
    return () => {
      active = false;
      unlisten();
      unlistenConnection();
    };
  }, [daemonActive, key, limit]);

  return snapshot;
}

const EMPTY_MESSAGES: readonly BotMessage[] = [];
const EMPTY_ASSIGNMENTS: readonly BotAssignment[] = [];

export function useBotMessages(limit = 40): ReadonlyArray<BotMessage> {
  return useBotTopic("messages", limit)?.messages ?? EMPTY_MESSAGES;
}

export function useBotAssignments(limit = 30): ReadonlyArray<BotAssignment> {
  return useBotTopic("assignments", limit)?.assignments ?? EMPTY_ASSIGNMENTS;
}

// The daemon sends plain JSON, including nested question options, task schedules and automation actions.
function sameSummaryValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((entry, i) => sameSummaryValue(entry, b[i]))
    );
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameSummaryValue(left[key], right[key]))
  );
}

export function sameBotSummary(a: BotSummary, b: BotSummary): boolean {
  return (
    a === b ||
    (a.awaitingApproval === b.awaitingApproval &&
      a.awaitingAnswer === b.awaitingAnswer &&
      sameSummaryValue(a.runs, b.runs) &&
      sameSummaryValue(a.items, b.items) &&
      sameSummaryValue(a.schedules, b.schedules) &&
      sameSummaryValue(a.triggers, b.triggers))
  );
}

export function reconcileBotSummaries(
  prev: ReadonlyMap<string, BotSummary>,
  nextList: ReadonlyArray<BotSummarySnapshot> | undefined,
): ReadonlyMap<string, BotSummary> {
  let next: Map<string, BotSummary> | undefined;
  for (const summary of nextList ?? []) {
    const before = prev.get(summary.botId);
    if (before && sameBotSummary(before, summary)) continue;
    next ??= new Map(prev);
    next.set(summary.botId, summary);
  }
  if ((next ?? prev).size !== (nextList?.length ?? 0)) {
    const ids = new Set(nextList?.map((s) => s.botId));
    next ??= new Map(prev);
    for (const id of prev.keys()) if (!ids.has(id)) next.delete(id);
  }
  return next ?? prev;
}

export function useBatchedBotSummaries(runsLimit = 3): ReadonlyMap<string, BotSummary> {
  const summaries = useBotTopic("summaries", runsLimit)?.summaries;
  const prevRef = useRef<ReadonlyMap<string, BotSummary>>(new Map());
  return useMemo(() => {
    const next = reconcileBotSummaries(prevRef.current, summaries);
    prevRef.current = next;
    return next;
  }, [summaries]);
}

/** Start another chat with a bot. */
export function createBotChat(id: string, title?: string): Promise<BotChatsNewResult> {
  const input: BotChatsNewInput = title === undefined ? { id } : { id, title };
  return request<BotChatsNewResult>("bots.chats.new", input);
}

/** A bot's time, reminder and webhook triggers, newest first. */
export function listBotSchedules(id: string): Promise<BotSchedulesListResult> {
  const input: BotSchedulesListInput = { id };
  return request<BotSchedulesListResult>("bots.schedules.list", input);
}

/** Create a schedule, or edit one of the bot's own when `input.id` is set. */
export async function upsertBotSchedule(input: BotScheduleUpsertInput): Promise<BotSchedule> {
  const result = await request<BotScheduleMutationResult>("bots.schedules.upsert", input);
  return result.schedule;
}

/** Delete one of a bot's schedules. */
export function deleteBotSchedule(id: string): Promise<BotScheduleDeleteResult> {
  const input: BotScheduleDeleteInput = { id };
  return request<BotScheduleDeleteResult>("bots.schedules.delete", input);
}

/** Wake the bot for one of its schedules at once, leaving the schedule itself alone. */
export async function runBotScheduleNow(id: string): Promise<BotSchedule> {
  const input: BotScheduleRunNowInput = { id };
  const result = await request<BotScheduleMutationResult>("bots.schedules.runNow", input);
  return result.schedule;
}

/** A bot's KingsCode event triggers, oldest first. */
export function listBotEventTriggers(id: string): Promise<BotEventTriggersListResult> {
  const input: BotEventTriggersListInput = { id };
  return request<BotEventTriggersListResult>("bots.eventTriggers.list", input);
}

/** Create an event trigger, or edit one of the bot's own when `input.id` is set. */
export async function upsertBotEventTrigger(
  input: BotEventTriggerUpsertInput,
): Promise<BotEventTrigger> {
  const result = await request<BotEventTriggerMutationResult>("bots.eventTriggers.upsert", input);
  return result.trigger;
}

/** Delete one of a bot's event triggers. */
export function deleteBotEventTrigger(id: string): Promise<BotEventTriggerDeleteResult> {
  const input: BotEventTriggerDeleteInput = { id };
  return request<BotEventTriggerDeleteResult>("bots.eventTriggers.delete", input);
}

/** Run an event trigger's prompt now, as if its event had just happened. */
export async function runBotEventTriggerNow(id: string): Promise<BotEventTrigger> {
  const input: BotEventTriggerRunNowInput = { id };
  const result = await request<BotEventTriggerMutationResult>("bots.eventTriggers.runNow", input);
  return result.trigger;
}

/** A bot's items, open first; `includeClosed` adds the done and canceled ones. */
export function listBotItems(id: string, includeClosed = false): Promise<BotItemsListResult> {
  const input: BotItemsListInput = includeClosed ? { id, includeClosed } : { id };
  return request<BotItemsListResult>("bots.items.list", input);
}

/** One item with its history, oldest first. */
export function showBotItem(id: string): Promise<BotItemShowResult> {
  const input: BotItemShowInput = { id };
  return request<BotItemShowResult>("bots.items.show", input);
}

/** Move an item to another status. */
export async function setBotItemStatus(id: string, status: BotItemStatus): Promise<BotItem> {
  const input: BotItemSetStatusInput = { id, status };
  const result = await request<BotItemMutationResult>("bots.items.setStatus", input);
  return result.item;
}

/** Add a comment to an item's history. */
export async function commentBotItem(id: string, body: string): Promise<BotItem> {
  const input: BotItemCommentInput = { id, body };
  const result = await request<BotItemMutationResult>("bots.items.comment", input);
  return result.item;
}

/** Answer a `needs_you` item's question, which wakes its bot. */
export async function answerBotItem(id: string, answer: string): Promise<BotItem> {
  const input: BotItemAnswerInput = { id, answer };
  const result = await request<BotItemMutationResult>("bots.items.answer", input);
  return result.item;
}
