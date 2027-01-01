/**
 * Signing in to KingsCode Cloud from Settings → Deployments: GitHub's device code, or a code sent
 * by email, then an authenticator code when the account asks for one. The environment's daemon
 * talks to Cloud and keeps the session; this dialog only shows codes and passes on what the user
 * types.
 */
import type { EnvironmentId } from "@kingscode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import {
  type FormEvent,
  useEffect,
  useEffectEvent,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  type CloudSignInMethod,
  type SignInEvent,
  advanceSignIn,
  canSubmitSignIn,
  isLateSignIn,
  pollDelayMs,
  startSignIn,
} from "./cloudSignIn.logic";

export type { CloudSignInMethod } from "./cloudSignIn.logic";

export function CloudSignInDialog({
  environmentId,
  method,
  onClose,
  onSignedIn,
  onLateSignIn,
}: {
  readonly environmentId: EnvironmentId;
  /** The way the user chose to sign in; `null` keeps the dialog closed. */
  readonly method: CloudSignInMethod | null;
  readonly onClose: () => void;
  readonly onSignedIn: () => void;
  /** A sign-in finished after the dialog was closed: the daemon is signed in anyway. */
  readonly onLateSignIn: () => void;
}) {
  return (
    <Dialog
      open={method !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        {method === null ? null : (
          <SignInSteps
            key={method}
            environmentId={environmentId}
            method={method}
            onClose={onClose}
            onSignedIn={onSignedIn}
            onLateSignIn={onLateSignIn}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function SignInSteps({
  environmentId,
  method,
  onClose,
  onSignedIn,
  onLateSignIn,
}: {
  readonly environmentId: EnvironmentId;
  readonly method: CloudSignInMethod;
  readonly onClose: () => void;
  readonly onSignedIn: () => void;
  readonly onLateSignIn: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const startGithub = useAtomCommand(serverEnvironment.cloudSignInGithub, { reportFailure: false });
  const poll = useAtomCommand(serverEnvironment.cloudPoll, { reportFailure: false });
  const startEmail = useAtomCommand(serverEnvironment.cloudSignInEmail, { reportFailure: false });
  const verifyEmail = useAtomCommand(serverEnvironment.cloudVerifyEmail, { reportFailure: false });
  const verifyTwoFactor = useAtomCommand(serverEnvironment.cloudVerifyTwoFactor, {
    reportFailure: false,
  });
  const [state, dispatch] = useReducer(advanceSignIn, method, startSignIn);
  const { step, error } = state;
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  // False once this dialog closes, so a code checked after Cancel can't close the next dialog.
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  const failureMessage = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error ? failure.message : gt("An error occurred.");
  };

  /** Records Cloud's answer to a poll or a code. */
  const answer = (event: SignInEvent) => {
    if (event.type === "answered") setCode("");
    dispatch(event);
  };
  const signedIn = useEffectEvent(() => onSignedIn());
  useEffect(() => {
    if (state.signedIn) signedIn();
  }, [state.signedIn]);

  // GitHub: get a device code, open GitHub's page once, then wait for the user to finish there.
  const beginGithub = useEffectEvent((isCancelled: () => boolean) => {
    void startGithub({ environmentId, input: {} }).then((result) => {
      if (isCancelled() || isAtomCommandInterrupted(result)) return;
      if (result._tag !== "Success") {
        dispatch({ type: "requestFailed", message: failureMessage(result) });
        return;
      }
      const started = result.value;
      dispatch({
        type: "githubStarted",
        attemptId: started.attemptId,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        intervalSeconds: started.intervalSeconds,
      });
      void ensureLocalApi().shell.openExternal(started.verificationUri);
    });
  });
  useEffect(() => {
    if (method !== "github") return;
    let cancelled = false;
    beginGithub(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [method]);

  const pollGithub = useEffectEvent((attemptId: string, isCancelled: () => boolean) => {
    void poll({ environmentId, input: { attemptId } }).then((result) => {
      if (isAtomCommandInterrupted(result)) return;
      if (isCancelled()) {
        if (result._tag === "Success" && isLateSignIn(result.value)) onLateSignIn();
        return;
      }
      if (result._tag !== "Success") {
        dispatch({ type: "requestFailed", message: failureMessage(result) });
      } else {
        answer({ type: "answered", result: result.value });
      }
    });
  });
  useEffect(() => {
    const delay = pollDelayMs(step);
    if (step.kind !== "github" || delay === null) return;
    let cancelled = false;
    const timer = window.setTimeout(() => pollGithub(step.attemptId, () => cancelled), delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [step]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    dispatch({ type: "submitted" });
    if (step.kind === "email") {
      const result = await startEmail({ environmentId, input: { email: email.trim() } });
      if (!isOpen.current) return;
      if (result._tag === "Success") {
        dispatch({ type: "emailSent", attemptId: result.value.attemptId, email: email.trim() });
      } else if (!isAtomCommandInterrupted(result)) {
        dispatch({ type: "requestFailed", message: failureMessage(result) });
      }
    } else if (step.kind === "emailCode" || step.kind === "twoFactor") {
      const input = { attemptId: step.attemptId, code: code.trim() };
      const result =
        step.kind === "emailCode"
          ? await verifyEmail({ environmentId, input })
          : await verifyTwoFactor({ environmentId, input });
      if (!isOpen.current) {
        if (result._tag === "Success" && isLateSignIn(result.value)) onLateSignIn();
        return;
      }
      if (result._tag === "Success") answer({ type: "answered", result: result.value });
      else if (!isAtomCommandInterrupted(result)) {
        dispatch({ type: "requestFailed", message: failureMessage(result) });
      }
    }
    setPending(false);
  };

  const askingForCode = step.kind === "emailCode" || step.kind === "twoFactor";
  const canSubmit = canSubmitSignIn(step, { email, code, pending });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Sign in to KingsCode Cloud")}</DialogTitle>
        <DialogDescription>
          {step.kind === "twoFactor"
            ? gt("Enter the 6-digit code from your authenticator app.")
            : method === "github"
              ? gt("Approve KingsCode on GitHub. This page signs in as soon as you're done.")
              : gt("We'll email you a code. New here? Signing in creates your account.")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {step.kind === "starting" ? (
          <p className="text-sm text-muted-foreground" role="status">
            {gt("Getting a sign-in code…")}
          </p>
        ) : step.kind === "github" ? (
          <div className="grid gap-3">
            <p className="text-sm text-muted-foreground">
              {gt("On the GitHub page that opened, enter this code:")}
            </p>
            <div className="flex items-center gap-2">
              <code
                aria-label={gt("GitHub sign-in code")}
                className="rounded-md border border-border bg-muted/40 px-3 py-1.5 font-mono text-lg tracking-widest"
              >
                {step.userCode}
              </code>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={isCopied ? gt("Copied") : gt("Copy code")}
                onClick={() => copyToClipboard(step.userCode, undefined)}
              >
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground" role="status">
              {gt("Waiting for GitHub…")}
            </p>
          </div>
        ) : step.kind === "failed" ? (
          <p className="text-sm text-destructive" role="alert">
            {step.message}
          </p>
        ) : (
          <form id={formId} className="grid gap-3" onSubmit={(event) => void submit(event)}>
            {step.kind === "email" ? (
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-email`}>{gt("Email address")}</Label>
                <Input
                  id={`${formId}-email`}
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoFocus
                />
              </div>
            ) : (
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-code`}>
                  {step.kind === "emailCode"
                    ? gt("Code sent to {email}", { email: step.email })
                    : gt("Authenticator code")}
                </Label>
                <Input
                  id={`${formId}-code`}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={12}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  autoFocus
                />
              </div>
            )}
            {error === null ? null : (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            )}
          </form>
        )}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          {step.kind === "failed" ? gt("Close") : gt("Cancel")}
        </Button>
        {step.kind === "github" ? (
          <Button
            variant="outline"
            onClick={() => void ensureLocalApi().shell.openExternal(step.verificationUri)}
          >
            {gt("Open GitHub again")}
          </Button>
        ) : null}
        {step.kind === "email" || askingForCode ? (
          <Button type="submit" form={formId} disabled={!canSubmit}>
            {pending
              ? gt("Checking…")
              : step.kind === "email"
                ? gt("Send sign-in code")
                : gt("Sign in")}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}
