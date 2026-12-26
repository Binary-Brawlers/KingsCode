# Send Later implementation plan

**Status** — Implemented for KingsCode desktop and web, across local and connected environments. The [contract](#contract) describes what was built. [What is left](#what-is-left) lists the known gaps.

**Goal** — A user can write a message, choose when it should run, close the conversation, and later see exactly what happened. Scheduling the first message starts a new thread when the message is due. Scheduling a reply continues the selected thread with its conversation as it exists at delivery.

| Phase | What the user gets | Depends on |
| --- | --- | --- |
| 1. Send Later | Time picker, durable text messages, pending list and controls for new threads and replies | Existing daemon, scheduler and queue |
| 2. Scheduled inbox | Sidebar count, history, notifications, attachments and composer context | Phase 1 delivery records and events |
| 3. Intelligent scheduling | Usage reset, thread completion and natural language scheduling | Phase 1 delivery path and Phase 2 status and recovery UI |

## Product decisions

The defaults the implementation follows.

- **Time means earliest dispatch.** A busy thread may start later. Show both the intended time and actual start. Never interrupt a turn, skip worktree setup or answer an approval automatically.
- **The execution environment owns the schedule.** Store it on the daemon that will run the agent. A remote daemon can run while the client is disconnected. Local execution requires an awake machine and a running daemon. Quitting the desktop app shuts down its managed daemon. Show this in the picker, with the environment name.
- **Missed times use the current one-hour grace period.** Dispatch on recovery up to and including 60 minutes late. After that, mark the message missed and offer Send now or Reschedule. The grace period applies before queue admission. An admitted message follows the normal queue.
- **Freeze the submission, keep the conversation live.** Preserve the prompt, selected agent, model, options, workspace strategy and requested modes. Later draft edits cannot change a scheduled message. Explain that files and conversation history can change before delivery. Never silently switch agents, branches, environments or permission levels.
- **A scheduled send is one occurrence.** Keep recurring tasks in Automations. Recurrence, quiet hours, a permanently running desktop service and native mobile UI are separate follow-ups outside these three phases.

## Shared design

Use the [daemon scheduler](../crates/daemon/src/scheduler.rs) for wake-ups, clock injection and missed-run timing. Give scheduled messages their own SQLite records and commands. This keeps personal messages out of automation lists and avoids two existing behaviors. [Manual task runs](../crates/core/src/automation.rs) leave the next occurrence intact, and the [task schema](../crates/core/migrations/0019_scheduling_automation.sql) clears a deleted thread reference. A missing reply destination must never become a new thread.

### Data and lifecycle

| Record | Persisted fields and constraints |
| --- | --- |
| Scheduled message | Stable ID, client request ID unique per creator and environment, owner, project, explicit destination kind, target thread or reserved new thread ID, revision, creation and update times |
| Submission | Versioned text and launch settings in Phase 1. Add provider-facing text, attachment references and structured context in Phase 2. Keep the original displayed text intact. |
| Trigger | Tagged union starting with `at` and a UTC instant plus display zone. Add `usage_reset` and `after_turn` in Phase 3. Index pending deadlines and source IDs. |
| Delivery | Stable message ID, scheduled time, state, queue ID, thread ID, turn ID, transition timestamps, actionable error code and outcome. Preserve previous attempts when a user explicitly retries. |

```text
Pending ── due or Send now ──> Dispatching
   ├── Cancelled                  ├── Busy thread ──> Queued ──> Running
   ├── Missed                     ├── Idle thread ─────────────> Running
   └── Needs review               └── Pending again or Needs review

Running ──> Completed, Agent failed or Interrupted
```

- Record delivery and agent outcome separately. If a turn starts and then fails, show **Sent · Agent failed**. Never resend that turn automatically. Track queue removal, interruption and cancellation as distinct outcomes.
- Before claiming, allow Edit, Reschedule, Cancel and Send now. After admission, link to the normal queue or active turn controls. Once claimed, reject stale changes and refresh the item. Send now on a missed item explicitly authorizes late delivery.
- Order due messages by deadline, creation time and ID. Serialize admission per destination and append behind earlier queued work. Independent threads can proceed without waiting for another turn to finish.
- Cancel pending replies on thread deletion. Pause for review on archive, lost access, incompatible settings or missing workspace. Project deletion must clean up pending records and owned attachment references. Never recreate a deleted destination.

### Delivery and recovery rules

1. The client generates a request ID once per submission. Retrying after a lost acknowledgement must return the saved item. Reject a reused ID with different content. Use revision checks for edits from multiple clients.
2. The timer and Send now use the same transactional claim, conditional on the current revision and pending state. Only an explicit Send now can also claim a missed item. Consume the deadline and record the delivery ID together. Cancellation competes for the same state. Only one action can win.
3. Recheck project membership, thread ownership, current policy and agent availability at dispatch. Apply the stricter of saved and current permission constraints. Never accept computer-use authority from the client. Block for review if the saved execution settings cannot be honored.
4. Resolve existing targets by ID. Create a new thread only for an explicit new-thread destination, using its reserved ID. Use the [agent manager's queue_message](../crates/agents/src/manager.rs) for both idle and busy threads. Persist the delivery ID with the [queue entry](../crates/core/src/queue.rs) or turn in the same transaction that admits it. Guard against duplicate admission with a uniqueness constraint.
5. On daemon startup or lost events, reconcile dispatches with durable thread, queue and turn records. Reuse a thread created before a crash. Resume work only when non-delivery is established. A turn row is written before the provider is contacted, so its presence means started and the message is never sent again. Never promise exactly-once execution by an external provider.

### Contract

This is the single source of truth for names and shapes. The Rust types live in `crates/protocol/src/scheduled_messages.rs`, generate the TypeScript bindings, and are mirrored by the schemas in `packages/contracts/src/scheduledMessage.ts`. Fields are camelCase, times are epoch milliseconds, and unions are tagged by `type`.

```ts
type ScheduledMessageTrigger =
  | { type: "at"; sendAtMs: number; timeZone: string } // IANA zone, for display only
  | { type: "usage_reset"; providerInstanceId: string; limitId: string | null;
      sourceThreadId: string | null; sourceTurnId: string | null; expectedAtMs: number } // Phase 3
  | { type: "after_turn"; sourceThreadId: string; sourceTurnId: string }; // Phase 3

type ScheduledMessageDestination =
  | { type: "thread"; threadId: string; runtimeMode: RuntimeMode; interactionMode: InteractionMode }
  | { type: "new_thread"; threadId: string; // reserved by the daemon at save, never by the client
      title: string | null; runtimeMode: RuntimeMode; interactionMode: InteractionMode;
      workspaceMode: WorkspaceMode; branch: string | null; baseRef: string | null;
      worktreePath: string | null; startFromOrigin: boolean | null;
      worktreeSubmodules?: WorktreeSubmodulesMode }; // filled in by the adapter

type ScheduledMessageSubmission = {
  version: 1 | 2; // 2 adds providerText, contextJson and attachments
  text: string; providerText: string | null; contextJson: unknown | null;
  attachments: AttachmentRef[];
  providerAgentId: string; model: string | null; configValues: AgentConfigValue[];
};

type ScheduledMessageStatus =
  | "pending" | "missed" | "needs_review"                     // user can still act
  | "dispatching" | "queued" | "running"                      // admitted or being admitted
  | "completed" | "agent_failed" | "interrupted"              // sent; outcome of the turn
  | "cancelled" | "removed_from_queue";                       // never ran

type ScheduledMessageDelivery = {
  id: string; attempt: number; cause: "trigger" | "send_now"; dueAtMs: number | null;
  claimedAtMs: number; admittedAtMs: number | null; startedAtMs: number | null;
  finishedAtMs: number | null; threadId: string | null; turnId: string | null;
  queuedMessageId: string | null; error: ScheduledMessageError | null;
};

type ScheduledMessageError = { code: ScheduledMessageErrorCode; message: string };
type ScheduledMessageErrorCode =
  | "target_deleted" | "target_archived" | "project_unavailable" | "permission_changed"
  | "access_revoked"
  | "agent_unavailable" | "workspace_unavailable" | "attachment_unavailable"
  | "source_failed" | "source_unavailable" | "usage_still_limited"
  | "internal";

type ScheduledMessage = {
  id: string; clientRequestId: string; projectId: string; revision: number;
  destination: ScheduledMessageDestination; trigger: ScheduledMessageTrigger;
  submission: ScheduledMessageSubmission; status: ScheduledMessageStatus;
  dueAtMs: number | null; error: ScheduledMessageError | null;
  delivery: ScheduledMessageDelivery | null; // the latest attempt
  createdAtMs: number; updatedAtMs: number;
};

// The list and stream carry summaries. `preview` is at most 280 characters of `text`.
type ScheduledMessageSummary = Omit<ScheduledMessage, "submission"> & {
  preview: string; providerAgentId: string; model: string | null; attachmentCount: number;
};
```

| Method | Input | Result | Scope |
| --- | --- | --- | --- |
| `scheduledMessages.create` | `clientRequestId`, `projectId`, `destination` (without `threadId` for `new_thread`), `trigger`, `submission` | `{ message }` | operate |
| `scheduledMessages.get` | `id` | `{ message }` | read |
| `scheduledMessages.list` | `projectId?`, `threadId?`, `view: "upcoming" \| "attention" \| "history"`, `limit?`, `cursor?` | `{ messages, nextCursor }` | read |
| `scheduledMessages.subscribe` | none | topic `scheduledMessages`: `{ messages }`, every open item | read |
| `scheduledMessages.update` | `id`, `expectedRevision`, `trigger?`, `submission?` | `{ message }` | operate |
| `scheduledMessages.cancel` | `id`, `expectedRevision` | `{ message }` | operate |
| `scheduledMessages.sendNow` | `id`, `expectedRevision` | `{ message }` | operate |
| `scheduledMessages.delete` | `id` (history only) | `{ id }` | operate |

**Views** — Upcoming is `pending`, `dispatching`, `queued` and `running`. Attention is `missed`, `needs_review` and `agent_failed`, until dismissed by `delete` or retried. History is everything terminal. The stream carries Upcoming and Attention.

**In the UI contract** — The adapter turns `providerAgentId` into the `providerInstanceId` the UI knows, and a submission's launch fields into a `modelSelection`. It works out `providerText` from the composer's context when the message is saved, exactly as an immediate send does.

**RPC error codes** — `invalid_params`, `not_found`, `revision_conflict`, `already_claimed`, `request_id_reused`, `unsupported_trigger`, `unsupported_payload`.

**Capability** — `scheduledMessages: { triggers: string[]; payloadVersions: number[] }` in the environment descriptor. Absent means the daemon cannot schedule messages, and clients hide the feature.

**Invariants**

1. `turns.scheduled_delivery_id` and `queued_messages.scheduled_delivery_id` are nullable with partial unique indexes. The ID is written in the same statement that inserts the row, and moves from the queue row to the turn row. The same transaction sets the delivery's `admitted_at_ms`, which stays when the row goes. The turn row is written before the provider is contacted, so for a claimed delivery: a turn row means started, a queue row means queued, and no `admitted_at_ms` means never sent and safe to retry. A message the user took out of the queue is therefore never sent again.
2. Status after admission is derived from those rows by one idempotent reconcile operation, run on startup, after turn and queue changes, and on the poll interval. Nothing holds a long-lived waiter per message.
3. `delete_thread` settles every unadmitted or queued message for that thread ID in its own transaction. This includes a reserved new-thread ID whose thread already exists, so a crash can never recreate a deleted thread.
4. Delivery goes ahead only when the thread's current runtime and interaction modes are as strict as the saved ones or stricter. This is checked with the modes the turn starts with, so it also holds for a message that waited in the queue and for a new thread made before a crash. Otherwise the message becomes `needs_review` with `permission_changed`, and the queue moves on to the next one. The thread's modes are never changed to fit the message. Send now, on the scheduled message or in the queue, and Reschedule are the user's acceptance of the thread's current modes, which are then saved with the message.
5. A scheduled message never carries computer-use authority.
6. A reply whose thread was deleted becomes `cancelled` with `target_deleted`. A usage-reset message is put off at most three times while the limit is still in place, then waits for the user with `usage_still_limited`.
7. A message is not sent unasked once the access of the client that last saved it was revoked. This is checked again when its turn starts, so it also holds for one that waited in the queue. It becomes `needs_review` with `access_revoked`, and anyone who may operate threads can send or reschedule it. An expired session does not count.
8. Pausing also holds back a claimed message that is not sent yet, and the hour of grace always counts from when the message was due. Both are checked again right before sending, since a message can wait behind a slow one for the same thread or for its worktree.
9. A thread ID reserved for a scheduled message cannot be used to create or fork another thread.
10. `ThreadBusy` during admission means not admitted. Keep the claim and retry shortly.

## Phase 1 — Send Later

### 1.1 Storage and contracts

- [x] Add a migration and core store operations for the shared records, pending queries, state transitions and reconciliation. Leave existing scheduled tasks and their history untouched.
- [x] Define `scheduledMessages.create`, `list`, `subscribe`, `update`, `cancel` and `sendNow`. Include scoped filters, revisions and stable result IDs. Validate future dates, non-empty messages, destination ownership and supported launch settings on the daemon.
- [x] Add Rust protocol types, TypeScript contracts, adapter mappings and runtime commands. Run `pnpm protocol:generate` after protocol edits. Advertise supported triggers and payload versions per environment. Hide unsupported actions on older daemons. Enforce read and operate scopes on snapshots, streams and mutations.

### 1.2 Dispatch and recovery

- [x] Extend the scheduler loop to wake at the earlier of the next task and message deadlines, and wake on changes. Reuse normal thread creation and workspace setup. Implement the claim, admission and restart rules above before enabling the UI.
- [x] Publish changes after commit. Rebuild pending state on reconnect. Preserve the original trigger time when Send now wins. Avoid running automation hooks that would misclassify user messages as automation runs.

### 1.3 Composer and pending messages

- [x] Add a keyboard-accessible dropdown beside Send in [ComposerPrimaryActions](../apps/web/src/components/chat/ComposerPrimaryActions.tsx). Keep Enter, Send, Queue, Steer, Stop and approval controls unchanged. Offer scheduling for eligible follow-ups even while another turn is running.
- [x] Offer 5, 15 and 30 minutes, 1 and 3 hours, tomorrow at 9 AM, custom days/hours/minutes and a date/time picker. Show the resolved local time and zone. Calculate delays from confirmation. Reject past or nonexistent local times and disambiguate repeated times during daylight saving changes.
- [x] Share validation and draft capture with [useComposerSend](../apps/web/src/components/chat/useComposerSend.ts). Start with single-agent text. Explain why unsupported content, multi-model sends, answer forms and special actions cannot be scheduled. Never strip unsupported input or fall back to immediate send.
- [x] Clear only the submitted draft revision after acknowledgement. Preserve edits typed while saving. Keep the draft on failure. Show a confirmation with Undo backed by cancellation.
- [x] Show upcoming replies above the composer. Provide a lightweight project-level pending list reachable from the scheduling menu even with an empty draft. Include future new threads, missed sends and errors. Support Edit, Reschedule, Cancel and Send now without overwriting another draft.

**Exit check** — Schedule a new thread and multiple replies, restart the daemon, and verify the right messages arrive in order. Race Send now, Cancel and the timer. Confirm one admission at most, no stray new thread after deletion, and no change to ordinary sends or automations.

## Phase 2 — Scheduled inbox and complete submissions

### 2.1 Inbox and history

- [x] Promote the Phase 1 list into **Scheduled** in the [sidebar](../apps/web/src/components/sidebar/SidebarChrome.tsx). Count pending messages once per environment and ID. Show disconnected environments as stale. Replace the project list with a filtered view of this inbox.
- [x] Provide Upcoming, Needs attention and History views. Group by date, filter by project and environment, and page history. Show prompt preview, destination, agent, time, trigger, status and available actions. Link to the created thread or specific turn after delivery.
- [x] Use existing notification preferences and the in-app inbox for missed, failed and blocked sends. Deduplicate notifications by delivery and transition. Avoid exposing prompt text in system notifications. Let normal turn notifications handle completions.

### 2.2 Attachments and context

- [x] Extract a shared submission builder from the composer. Inventory images, files, replies, mentions, selected terminal output, diff comments, annotations and thread or environment references. Compare the displayed prompt, provider text and structured context to immediate sends for each supported item.
- [x] Finish uploads before save. Persist daemon-owned blob references and protect them from [unbound blob cleanup](../crates/core/src/blobs.rs) before clearing the draft. Transfer ownership to queue or turn on delivery. Release unused references on edit, cancel, deletion and history cleanup. Never persist browser object URLs or expiring upload tokens.
- [x] Snapshot selected content at save time. Validate live references, sizes and access again at delivery. If a reference is missing or unavailable on the target machine, preserve the message for repair. Explain any context that cannot be captured reliably before accepting the schedule.
- [x] Support rich-content preview and editing. Keep sensitive content under existing project access rules. Provide history deletion and define retention before launch, including when retryable attachments expire.

**Exit check** — Schedule a prompt with a file, image and code comment, clear the draft, restart and verify both immediate and queued delivery match a normal send. Confirm cancellation releases only unshared blobs. Verify history, badge counts and one notification per failure across reconnects.

## Phase 3 — Intelligent scheduling

All three entry points use the same saved submission, confirmation, cancellation, permissions, delivery and recovery rules. Show the exact trigger in the inbox. Let users replace a waiting condition with a fixed time.

### 3.1 When usage resets

- [x] Offer **When usage resets** when a reliable reset is available for the selected provider account and relevant limit. Show the source and expected time. If unknown, offer a fixed time and explain why.
- [x] Save the provider instance, limit identity, reset estimate and source turn when applicable. Recheck on usage updates and restart. Follow a revised reset and use a short grace period. Check availability again before dispatch. A reset estimate alone cannot guarantee remaining capacity.
- [x] Coordinate with [automatic resume](../crates/daemon/src/usage_limit_resume.rs). For the same limited turn, explicitly offer to replace its generic continuation with the user's scheduled prompt. Record that choice atomically. Prevent both from firing and restore the prior choice on cancellation only if the same limit is still current.
- [x] Bound pre-admission retries and show Needs attention if the limit persists, the account changes or the signal goes stale. Never switch providers or retry an already-started prompt silently.

### 3.2 After another thread finishes

- [x] Offer a source picker for active threads in the same environment. Label the initial condition **After the current turn succeeds**. Capture the exact source thread and turn IDs. A later turn, an older completion or an idle thread must not satisfy it.
- [x] Reuse [turn-end events](../crates/daemon/src/automation_events.rs) and reconcile against durable outcomes on save and restart. Handle a turn ending while the picker is open. Waiting for approval is still active. Failure, cancellation, deletion or loss of access requires review.
- [x] Keep dependencies one-way. Reject self-dependencies and unresolved chains. Do not automatically copy the source conversation into the target. Show the source and outcome in history. Apply the missed-run window from the successful completion time.

### 3.3 Natural language scheduling

- [x] Register `/schedule` in [composer slash commands](../packages/client-runtime/src/composerSlashCommands.ts). Support a leading command line followed by the prompt, or open the picker over an existing draft. Preserve the prompt and rich content when the trigger changes.
- [x] Start with deterministic parsing of phrases such as `in 45 minutes`, `in 2 hours 15 minutes`, `tomorrow at 9am` and explicit dates with times. Route `when usage resets` and `after thread` to their respective pickers. Localize the UI. Phrases are understood in English only; anything else opens the picker with the message intact.
- [x] Preview the normalized date, time zone or source condition. Require confirmation. Ambiguous dates, unknown phrases, invalid times and command conflicts keep the draft intact and open a correction path. Never send a failed command as an ordinary prompt.

**Exit check** — Simulate reset changes, competing auto-resume, missed and duplicate completion events, failed dependencies, ambiguous dates and daylight saving transitions. Confirm every trigger delivers at most once and remains editable while waiting.

## Verification and rollout

| Boundary | Targeted checks |
| --- | --- |
| Core and daemon | Add focused cases to existing automation, queue and usage-limit tests. Use an injected clock and fake agent. Test migration, concurrent claims, shutdown before and after admission, permission changes and the 60-minute boundary. |
| Adapter and UI | Cover capability negotiation, protocol round trips, stale edits, drafts, ordering, rich submission parity, inbox counts and parser fixtures. Run only affected Vitest files and package typechecks. |
| Desktop and remote | Manually verify minimized, full quit, sleep, reconnect, differing zones and an older daemon. Use targeted browser tests only for browser-specific controls and focus behavior. |

Ship storage and daemon support first, then enable each capability independently. A UI rollback should stop new scheduling while leaving existing items visible and cancellable. Keep a daemon switch to pause dispatch without deleting work. Reconcile pending items before resuming. Track counts and lateness by trigger and outcome without logging prompts, file paths or attachment data.

## What is left

- **Titles and branch names.** A thread started by a schedule keeps the title made from its message. The automatic title and worktree branch name are asked for by the client after a send, and no client may be there.
- **Thread groups.** A new thread scheduled from a draft in a thread group is created outside the group.
- **Metrics.** Lateness and outcomes can be read from the delivery records, but nothing reports them.
- **Manual checks.** Sleep and wake, a full quit of the desktop app, and a remote environment in another time zone have not been tried on real machines.
