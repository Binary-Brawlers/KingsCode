import { describe, expect, it } from "vite-plus/test";
import { isArchivedMembersPending } from "./ThreadGroupDialog.logic";

describe("isArchivedMembersPending", () => {
  it("blocks submission after a failed load until a retry succeeds", () => {
    expect(isArchivedMembersPending({ isLoading: false, error: "Failed to load." })).toBe(true);
    expect(isArchivedMembersPending({ isLoading: true, error: null })).toBe(true);
    expect(isArchivedMembersPending({ isLoading: false, error: null })).toBe(false);
  });
});
