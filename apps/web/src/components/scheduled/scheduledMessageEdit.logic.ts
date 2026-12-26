import type {
  ChatAttachment,
  OrchestrationMessageContext,
  ScheduledMessageSubmission,
} from "@kingscode/contracts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@kingscode/shared/composerContextReferences";

/** A message's text for a plain text field, with each context chip as a short `[label]`. */
export interface EditableScheduledText {
  readonly text: string;
  readonly placeholders: ReadonlyMap<string, string>;
}

export function editableScheduledText(text: string): EditableScheduledText {
  const placeholders = new Map<string, string>();
  const bySource = new Map<string, string>();
  const typed = replaceComposerContextReferences(text, () => "");
  const editable = replaceComposerContextReferences(text, (reference) => {
    const known = bySource.get(reference.source);
    if (known !== undefined) return known;
    let placeholder = `[${reference.label}]`;
    // Two chips can share a label, and the text may already say it.
    for (let count = 2; placeholders.has(placeholder) || typed.includes(placeholder); count += 1) {
      placeholder = `[${reference.label} ${count}]`;
    }
    placeholders.set(placeholder, reference.source);
    bySource.set(reference.source, placeholder);
    return placeholder;
  });
  return { text: editable, placeholders };
}

const contextIdsIn = (text: string) =>
  new Set(collectComposerContextReferences(text).map((reference) => reference.contextId));

/**
 * The submission after an edit. A chip whose placeholder was deleted takes its content along, as
 * does a removed attachment; everything else is sent as it was saved.
 */
export function editedScheduledSubmission(
  submission: ScheduledMessageSubmission,
  edit: {
    readonly text: string;
    readonly placeholders: ReadonlyMap<string, string>;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  },
): ScheduledMessageSubmission {
  let text = edit.text.trim();
  for (const [placeholder, source] of edit.placeholders) {
    text = text.split(placeholder).join(source);
  }
  const attachmentIds = new Set<string>(edit.attachments.map((attachment) => attachment.id));
  const removedAttachmentContextIds = new Set(
    (submission.context?.records ?? []).flatMap((record) =>
      "attachmentId" in record && !attachmentIds.has(record.attachmentId as string)
        ? [record.contextId]
        : [],
    ),
  );
  text = replaceComposerContextReferences(text, (reference) =>
    removedAttachmentContextIds.has(reference.contextId) ? "" : reference.source,
  ).trim();
  const before = contextIdsIn(submission.text);
  const after = contextIdsIn(text);
  const records = (submission.context?.records ?? []).filter((record) => {
    if ("attachmentId" in record) return !removedAttachmentContextIds.has(record.contextId);
    return !before.has(record.contextId) || after.has(record.contextId);
  });
  const context: OrchestrationMessageContext | null =
    submission.context === null || records.length === 0 ? null : { ...submission.context, records };
  return { ...submission, text, context, attachments: edit.attachments };
}
