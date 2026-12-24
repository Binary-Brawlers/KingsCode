import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CloudAccountResult,
  CloudAppAction,
  CloudAppsResult,
  CloudSignInResult,
  CloudStatus,
} from "./cloud.ts";

const decodeSignIn = Schema.decodeUnknownSync(CloudSignInResult);
const decodeAccount = Schema.decodeUnknownSync(CloudAccountResult);
const decodeStatus = Schema.decodeUnknownSync(CloudStatus);

describe("KingsCode Cloud contracts", () => {
  it("reads every sign-in state the daemon sends", () => {
    expect(decodeSignIn({ status: "pending", intervalSeconds: 5 })).toEqual({
      status: "pending",
      intervalSeconds: 5,
    });
    expect(decodeSignIn({ status: "signed_in" })).toEqual({ status: "signed_in" });
    expect(decodeSignIn({ status: "two_factor_required", attemptId: "a2" })).toEqual({
      status: "two_factor_required",
      attemptId: "a2",
    });
    expect(decodeSignIn({ status: "failed", message: "That code is wrong." })).toEqual({
      status: "failed",
      message: "That code is wrong.",
    });
    expect(() => decodeSignIn({ status: "signed_in_elsewhere" })).toThrow();
  });

  it("reads a signed-out account as null and a status without a region", () => {
    expect(decodeAccount(null)).toBeNull();
    expect(
      decodeAccount({
        email: "ada@example.com",
        login: null,
        plan: "payg",
        balanceMicros: 12_400_000,
        isSuspended: false,
        renewalsDue: [
          {
            label: "api",
            periodEnd: "2027-01-20T00:00:00Z",
            priceMicros: 6_820_000,
            isCovered: false,
          },
        ],
        staticDeploys: 4,
        deployLimit: 30,
      })?.balanceMicros,
    ).toBe(12_400_000);
    expect(decodeStatus({ signedIn: false, defaultRegion: null })).toEqual({
      signedIn: false,
      defaultRegion: null,
    });
  });

  it("reads apps with a database that has no address, and only known actions", () => {
    const service = {
      serviceTag: "weur-db",
      name: "db",
      serviceType: "database",
      isRunning: true,
      region: "weur",
      url: null,
      periodEnd: null,
    };
    const app = {
      appId: "app-1",
      name: "shop",
      isStatic: false,
      linkedFolders: [{ projectId: "project-1", directory: "." }],
      services: [service],
    };
    expect(Schema.decodeSync(CloudAppsResult)([app])).toEqual([app]);

    const decodeAction = Schema.decodeUnknownSync(CloudAppAction);
    const rollback = { type: "rollback", deploymentId: "d1" };
    expect(decodeAction(rollback)).toEqual(rollback);
    expect(() => decodeAction({ type: "delete", serviceTag: "weur-db" })).toThrow();
  });
});
