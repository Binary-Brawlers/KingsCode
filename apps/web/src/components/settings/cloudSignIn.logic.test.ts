import { describe, expect, it } from "vite-plus/test";

import {
  type SignInEvent,
  type SignInState,
  advanceSignIn,
  canSubmitSignIn,
  isLateSignIn,
  pollDelayMs,
  startSignIn,
} from "./cloudSignIn.logic";

const run = (state: SignInState, ...events: SignInEvent[]) => events.reduce(advanceSignIn, state);

const githubStarted: SignInEvent = {
  type: "githubStarted",
  attemptId: "g1",
  userCode: "ABCD-1234",
  verificationUri: "https://github.com/login/device",
  intervalSeconds: 5,
};

describe("signing in with GitHub", () => {
  it("shows the device code, then polls at the interval Cloud asks for", () => {
    const waiting = run(startSignIn("github"), githubStarted);
    expect(waiting.step).toEqual({
      kind: "github",
      attemptId: "g1",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
      intervalSeconds: 5,
    });
    expect(pollDelayMs(waiting.step)).toBe(5000);

    const slowedDown = run(waiting, {
      type: "answered",
      result: { status: "pending", intervalSeconds: 10 },
    });
    expect(pollDelayMs(slowedDown.step)).toBe(10_000);
  });

  it("schedules another poll even when the interval is unchanged", () => {
    const waiting = run(startSignIn("github"), githubStarted);
    const again = run(waiting, {
      type: "answered",
      result: { status: "pending", intervalSeconds: 5 },
    });
    // The dialog's poll timer restarts on a new step object.
    expect(again.step).not.toBe(waiting.step);
    expect(again.step).toEqual(waiting.step);
  });

  it("signs in once the user approves on GitHub, or goes to the authenticator code", () => {
    const waiting = run(startSignIn("github"), githubStarted);
    expect(run(waiting, { type: "answered", result: { status: "signed_in" } }).signedIn).toBe(true);
    expect(
      run(waiting, {
        type: "answered",
        result: { status: "two_factor_required", attemptId: "c1" },
      }).step,
    ).toEqual({ kind: "twoFactor", attemptId: "c1" });
  });

  it("ends when GitHub's code can't be had, expires or is denied", () => {
    expect(
      run(startSignIn("github"), { type: "requestFailed", message: "Cloud is down." }).step,
    ).toEqual({ kind: "failed", message: "Cloud is down." });
    const expired = run(startSignIn("github"), githubStarted, {
      type: "answered",
      result: { status: "failed", message: "The code expired." },
    });
    expect(expired.step).toEqual({ kind: "failed", message: "The code expired." });
    expect(pollDelayMs(expired.step)).toBe(null);
  });
});

describe("signing in by email", () => {
  it("sends a code, takes a retyped one after a mistake, then an authenticator code", () => {
    const sent = run(startSignIn("email"), {
      type: "emailSent",
      attemptId: "e1",
      email: "ada@example.com",
    });
    expect(sent.step).toEqual({ kind: "emailCode", attemptId: "e1", email: "ada@example.com" });

    const mistyped = run(sent, {
      type: "answered",
      result: { status: "failed", message: "That code is wrong." },
    });
    // The user can type it again: the step stays and the message shows under the field.
    expect(mistyped.step).toBe(sent.step);
    expect(mistyped.error).toBe("That code is wrong.");
    expect(run(mistyped, { type: "submitted" }).error).toBe(null);

    const twoFactor = run(
      mistyped,
      { type: "submitted" },
      {
        type: "answered",
        result: { status: "two_factor_required", attemptId: "c1" },
      },
    );
    expect(twoFactor).toEqual({
      step: { kind: "twoFactor", attemptId: "c1" },
      error: null,
      signedIn: false,
    });
    expect(run(twoFactor, { type: "answered", result: { status: "signed_in" } }).signedIn).toBe(
      true,
    );
  });

  it("keeps a failed request on the field so the user can try again", () => {
    const refused = run(startSignIn("email"), {
      type: "requestFailed",
      message: "That is not an email address.",
    });
    expect(refused.step).toEqual({ kind: "email" });
    expect(refused.error).toBe("That is not an email address.");

    const twoFactor = run(startSignIn("email"), {
      type: "answered",
      result: { status: "two_factor_required", attemptId: "c1" },
    });
    const wrong = run(twoFactor, {
      type: "answered",
      result: { status: "failed", message: "Wrong authenticator code." },
    });
    expect(wrong.step).toEqual({ kind: "twoFactor", attemptId: "c1" });
    expect(wrong.error).toBe("Wrong authenticator code.");
  });
});

describe("a finished sign-in", () => {
  it("ignores answers that arrive after it signed in or failed", () => {
    const signedIn = run(startSignIn("github"), githubStarted, {
      type: "answered",
      result: { status: "signed_in" },
    });
    expect(run(signedIn, { type: "requestFailed", message: "late" })).toBe(signedIn);

    const failed = run(startSignIn("github"), { type: "requestFailed", message: "down" });
    expect(run(failed, githubStarted)).toBe(failed);
  });

  it("treats only a signed-in answer as a late sign-in", () => {
    expect(isLateSignIn({ status: "signed_in" })).toBe(true);
    expect(isLateSignIn({ status: "pending", intervalSeconds: 5 })).toBe(false);
    expect(isLateSignIn({ status: "failed", message: "expired" })).toBe(false);
  });
});

describe("canSubmitSignIn", () => {
  const typed = { email: "", code: "", pending: false };

  it("needs an email address, or a code on the code steps", () => {
    expect(canSubmitSignIn({ kind: "email" }, typed)).toBe(false);
    expect(canSubmitSignIn({ kind: "email" }, { ...typed, email: " ada@example.com " })).toBe(true);
    const codeStep = { kind: "emailCode", attemptId: "e1", email: "ada@example.com" } as const;
    expect(canSubmitSignIn(codeStep, { ...typed, code: "  " })).toBe(false);
    expect(canSubmitSignIn(codeStep, { ...typed, code: "123456" })).toBe(true);
    expect(canSubmitSignIn({ kind: "twoFactor", attemptId: "c1" }, { ...typed, code: "1" })).toBe(
      true,
    );
  });

  it("is off while a request is out and on the steps with nothing to type", () => {
    expect(canSubmitSignIn({ kind: "email" }, { ...typed, email: "a@b", pending: true })).toBe(
      false,
    );
    expect(canSubmitSignIn({ kind: "starting" }, { ...typed, code: "1" })).toBe(false);
    expect(canSubmitSignIn({ kind: "failed", message: "x" }, { ...typed, code: "1" })).toBe(false);
  });
});
