import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import {
  isScheduledSubmissionEditable,
  type ChatAttachment,
  type EnvironmentId,
  type ScheduledMessage,
  type ScheduledMessageId,
} from "@kingscode/contracts";
import {
  restoreAttachmentOnlyBootstrapPrompt,
  stripAttachmentOnlyBootstrapPrompt,
} from "@kingscode/shared/composerContextReferences";
import { T, useGT, useMessages } from "gt-react";
import { PaperclipIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import {
  editableScheduledText,
  editedScheduledSubmission,
  type EditableScheduledText,
} from "./scheduledMessageEdit.logic";
import { scheduleErrorMessage } from "./scheduledMessages.logic";

/** Changes what a waiting message says. The composer and its draft are left alone. */
export function EditScheduledMessageDialog({
  environmentId,
  messageId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly messageId: ScheduledMessageId;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const load = useAtomCommand(serverEnvironment.getScheduledMessage, { reportFailure: false });
  const [message, setMessage] = useState<ScheduledMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- loads the full message once when the dialog opens; the live list carries only a preview
  useEffect(() => {
    let closed = false;
    void load({ environmentId, input: { id: messageId } }).then((result) => {
      if (closed) return;
      if (result._tag === "Success") setMessage(result.value.message);
      else setError(scheduleErrorMessage(squashAtomCommandFailure(result), m));
    });
    return () => {
      closed = true;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a later revision must not replace what is being typed
  }, [environmentId, messageId]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Edit scheduled message</T>
          </DialogTitle>
          <DialogDescription>
            <T>Its time and agent stay the same.</T>
          </DialogDescription>
        </DialogHeader>
        {message !== null && isScheduledSubmissionEditable(message.submission) ? (
          <EditForm environmentId={environmentId} message={message} onClose={onClose} />
        ) : (
          <>
            <DialogPanel>
              {error !== null || message !== null ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {error ?? <T>Update KingsCode to edit this message.</T>}
                </p>
              ) : (
                <Spinner />
              )}
            </DialogPanel>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                <T>Close</T>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function EditForm({
  environmentId,
  message,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly message: ScheduledMessage;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const update = useAtomCommand(serverEnvironment.updateScheduledMessage, { reportFailure: false });
  const { submission } = message;
  const [original] = useState<EditableScheduledText>(() =>
    editableScheduledText(stripAttachmentOnlyBootstrapPrompt(submission.text)),
  );
  const [text, setText] = useState(original.text);
  const [attachments, setAttachments] = useState<ReadonlyArray<ChatAttachment>>(
    submission.attachments,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = text.trim() === "" && attachments.length === 0;
  const unchanged = text === original.text && attachments.length === submission.attachments.length;

  const save = async () => {
    if (saving || empty) return;
    if (unchanged) {
      onClose();
      return;
    }
    setSaving(true);
    const edited = editedScheduledSubmission(submission, {
      text,
      placeholders: original.placeholders,
      attachments,
    });
    const result = await update({
      environmentId,
      input: {
        id: message.id,
        expectedRevision: message.revision,
        submission: {
          ...edited,
          text: restoreAttachmentOnlyBootstrapPrompt(edited.text, attachments.length > 0),
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") onClose();
    else if (!isAtomCommandInterrupted(result)) {
      setError(scheduleErrorMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogPanel>
        <div className="flex flex-col gap-3">
          <Label className="flex flex-col items-stretch" htmlFor={`${id}-text`}>
            <T>Message</T>
            <Textarea
              id={`${id}-text`}
              autoFocus
              readOnly={saving}
              value={text}
              rows={6}
              onChange={(event) => {
                setText(event.target.value);
                setError(null);
              }}
            />
          </Label>
          {original.placeholders.size > 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>Names in brackets stand for attached context. Delete one to remove it.</T>
            </p>
          ) : null}
          {attachments.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5" aria-label={gt("Attachments")}>
              {attachments.map((attachment) => {
                const name = "name" in attachment ? attachment.name : gt("Attachment");
                return (
                  <li
                    key={attachment.id}
                    className="flex max-w-full items-center gap-1 rounded-md border border-border ps-2 text-xs"
                  >
                    <PaperclipIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                    <span className="truncate">{name}</span>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={saving}
                      aria-label={gt("Remove {name}", { name })}
                      onClick={() =>
                        setAttachments((current) =>
                          current.filter((candidate) => candidate.id !== attachment.id),
                        )
                      }
                    >
                      <XIcon />
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {error !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={empty || saving}>
          {saving ? <Spinner size="sm" aria-hidden="true" /> : null}
          <T>Save</T>
        </Button>
      </DialogFooter>
    </form>
  );
}
