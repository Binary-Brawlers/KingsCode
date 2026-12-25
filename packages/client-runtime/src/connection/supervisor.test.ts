import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@kingscode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as Connectivity from "./connectivity.ts";
import { ConnectionDriver } from "./driver.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type ConnectionAttemptError,
} from "./model.ts";
import * as Supervisor from "./supervisor.ts";
import * as Wakeups from "./wakeups.ts";

const failingSupervisor = Effect.fnUntraced(function* (
  failure: ConnectionAttemptError,
  isVisible?: Effect.Effect<boolean>,
) {
  const changes = yield* Queue.unbounded<Wakeups.ConnectionWakeup>();
  const target = new SshConnectionTarget({
    connectionId: "ssh-1",
    environmentId: EnvironmentId.make("environment-1"),
    label: "SSH",
  });
  const supervisor = yield* Supervisor.make(
    { target, profile: Option.none(), enabled: true },
    { initiallyDesired: true },
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
        Wakeups.layer({
          changes: Stream.fromQueue(changes),
          ...(isVisible === undefined ? {} : { isVisible }),
        }),
        Layer.mock(ConnectionDriver, {
          connect: (_, report) =>
            report({ stage: "preparing" }).pipe(Effect.andThen(Effect.fail(failure))),
        }),
      ),
    ),
  );
  const read = TestClock.adjust(0).pipe(Effect.andThen(SubscriptionRef.get(supervisor.state)));
  const focus = Queue.offer(changes, "application-focused").pipe(Effect.andThen(read));
  return { read, focus };
});

const unreachable = new ConnectionTransientError({
  reason: "remote-unavailable",
  detail: "Offline",
});

describe("connection retry policy", () => {
  it.effect("caps visible backoff at 30 seconds and retains the longer background ladder", () =>
    Effect.gen(function* () {
      let visible = false;
      const { read } = yield* failingSupervisor(
        unreachable,
        Effect.sync(() => visible),
      );
      const delay = Effect.gen(function* () {
        const state = yield* read;
        expect(state.phase).toBe("backoff");
        return state.retryAt! - (yield* Clock.currentTimeMillis);
      });
      for (let attempt = 1; attempt < 9; attempt++) yield* TestClock.adjust(yield* delay);
      const hiddenDelay = yield* delay;
      expect(hiddenDelay).toBeGreaterThanOrEqual(150_000);
      expect(hiddenDelay).toBeLessThanOrEqual(300_000);
      visible = true;
      yield* TestClock.adjust(hiddenDelay);
      const visibleDelay = yield* delay;
      expect(visibleDelay).toBeGreaterThanOrEqual(15_000);
      expect(visibleDelay).toBeLessThanOrEqual(30_000);
    }),
  );

  it.effect("focus wakes backoff at most once per ten seconds without resetting the ladder", () =>
    Effect.gen(function* () {
      const { read, focus } = yield* failingSupervisor(unreachable);
      expect((yield* read).attempt).toBe(1);
      const retry = yield* focus;
      expect(retry.attempt).toBe(2);
      expect(yield* focus).toEqual(retry);
      yield* TestClock.adjust("10 seconds");
      const later = yield* read;
      expect((yield* focus).attempt).toBe(later.attempt + 1);
    }),
  );

  it.effect("focus leaves blocked and approval-pending hosts alone", () =>
    Effect.gen(function* () {
      for (const failure of [
        new ConnectionBlockedError({ reason: "configuration", detail: "Host key changed" }),
        new ConnectionTransientError({ reason: "approval-pending", detail: "Pending" }),
      ]) {
        const { read, focus } = yield* failingSupervisor(failure);
        const before = yield* read;
        expect(before.lastFailure).toBe(failure);
        expect(yield* focus).toEqual(before);
      }
    }),
  );
});
