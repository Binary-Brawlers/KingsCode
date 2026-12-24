// The steps of signing in to KingsCode Cloud, kept free of React so the unit tests cover them.
// The dialog sends the requests and runs the poll timer; this decides what comes next.

import type { CloudSignInResult } from "@kingscode/contracts";

export type CloudSignInMethod = "github" | "email";

export type SignInStep =
  /** Waiting for GitHub's device code. */
  | { readonly kind: "starting" }
  /** The user is entering `userCode` on GitHub; poll `attemptId` every `intervalSeconds`. */
  | {
      readonly kind: "github";
      readonly attemptId: string;
      readonly userCode: string;
      readonly verificationUri: string;
      readonly intervalSeconds: number;
    }
  /** Asking for the email address to send a code to. */
  | { readonly kind: "email" }
  /** Asking for the code Cloud emailed to `email`. */
  | { readonly kind: "emailCode"; readonly attemptId: string; readonly email: string }
  /** Asking for the authenticator code of an account with two-factor sign-in. */
  | { readonly kind: "twoFactor"; readonly attemptId: string }
  /** The sign-in ended; only closing is left. */
  | { readonly kind: "failed"; readonly message: string };

export interface SignInState {
  readonly step: SignInStep;
  /** Shown under a field the user can type again, such as a mistyped code. */
  readonly error: string | null;
  /** Cloud accepted the sign-in; the dialog closes. */
  readonly signedIn: boolean;
}

/** What happened while signing in: an answer from KingsCode Cloud, or a request that failed. */
export type SignInEvent =
  | {
      readonly type: "githubStarted";
      readonly attemptId: string;
      readonly userCode: string;
      readonly verificationUri: string;
      readonly intervalSeconds: number;
    }
  | { readonly type: "emailSent"; readonly attemptId: string; readonly email: string }
  /** The user sent what they typed; the last error is cleared while it is checked. */
  | { readonly type: "submitted" }
  /** Cloud's answer to a poll or a code. */
  | { readonly type: "answered"; readonly result: CloudSignInResult }
  /** A request failed before Cloud could answer it. */
  | { readonly type: "requestFailed"; readonly message: string };

export function startSignIn(method: CloudSignInMethod): SignInState {
  return {
    step: method === "github" ? { kind: "starting" } : { kind: "email" },
    error: null,
    signedIn: false,
  };
}

/** Steps where the user types something, so a failure is shown for them to try again. */
function isRetypable(step: SignInStep): boolean {
  return step.kind === "email" || step.kind === "emailCode" || step.kind === "twoFactor";
}

/** Where the sign-in goes after `event`. */
export function advanceSignIn(state: SignInState, event: SignInEvent): SignInState {
  if (state.signedIn || state.step.kind === "failed") return state;
  switch (event.type) {
    case "githubStarted":
      return {
        ...state,
        error: null,
        step: {
          kind: "github",
          attemptId: event.attemptId,
          userCode: event.userCode,
          verificationUri: event.verificationUri,
          intervalSeconds: event.intervalSeconds,
        },
      };
    case "emailSent":
      return {
        ...state,
        error: null,
        step: { kind: "emailCode", attemptId: event.attemptId, email: event.email },
      };
    case "submitted":
      return { ...state, error: null };
    case "requestFailed":
      return isRetypable(state.step)
        ? { ...state, error: event.message }
        : { ...state, step: { kind: "failed", message: event.message } };
    case "answered":
      return afterAnswer(state, event.result);
  }
}

function afterAnswer(state: SignInState, result: CloudSignInResult): SignInState {
  switch (result.status) {
    case "signed_in":
      return { ...state, error: null, signedIn: true };
    case "two_factor_required":
      return { ...state, error: null, step: { kind: "twoFactor", attemptId: result.attemptId } };
    case "pending":
      // A new step object even when the interval is unchanged, so the next poll is scheduled.
      return state.step.kind === "github"
        ? { ...state, step: { ...state.step, intervalSeconds: result.intervalSeconds } }
        : state;
    case "failed":
      return isRetypable(state.step)
        ? { ...state, error: result.message }
        : { ...state, step: { kind: "failed", message: result.message } };
  }
}

/** How long to wait before the next GitHub poll, or `null` when nothing is polled. */
export function pollDelayMs(step: SignInStep): number | null {
  return step.kind === "github" ? step.intervalSeconds * 1000 : null;
}

/** Whether the form's button can send what the user typed. */
export function canSubmitSignIn(
  step: SignInStep,
  typed: { readonly email: string; readonly code: string; readonly pending: boolean },
): boolean {
  if (typed.pending) return false;
  if (step.kind === "email") return typed.email.trim().includes("@");
  if (step.kind === "emailCode" || step.kind === "twoFactor") return typed.code.trim().length > 0;
  return false;
}

/** Whether an answer that arrived after the dialog closed still signed the daemon in. */
export function isLateSignIn(result: CloudSignInResult): boolean {
  return result.status === "signed_in";
}
