import { describe, expect, it } from "vite-plus/test";

import { linkNeedsReplacement, linkRequestDefaultAccess } from "./linkRequest.ts";

describe("link requests for a thread", () => {
  it("starts read-only even when the agent suggests more", () => {
    expect(linkRequestDefaultAccess({})).toBe("read-only");
    expect(linkRequestDefaultAccess({ requestedAccess: "auto" })).toBe("read-only");
  });

  it("offers to replace a link that cannot fulfill the request", () => {
    const link = { access: "read-only", status: "reachable", projectIds: ["p1"] } as const;
    expect(linkNeedsReplacement(link, "p1", undefined)).toBe(false);
    expect(linkNeedsReplacement(link, "p2", undefined)).toBe(true);
    expect(linkNeedsReplacement(link, "p1", "auto")).toBe(true);
    expect(linkNeedsReplacement({ ...link, projectIds: null }, "p2", undefined)).toBe(false);
    expect(linkNeedsReplacement({ ...link, status: "unreachable" }, "p1", undefined)).toBe(true);

    // Adding folders needs full access to every project.
    const full = { ...link, access: "full-access", projectIds: null } as const;
    expect(linkNeedsReplacement(full, null, "full-access", true)).toBe(false);
    expect(linkNeedsReplacement({ ...full, access: "auto" }, null, undefined, true)).toBe(true);
    expect(linkNeedsReplacement({ ...full, projectIds: ["p1"] }, null, undefined, true)).toBe(true);
  });
});
