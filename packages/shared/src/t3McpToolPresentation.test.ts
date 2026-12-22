import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveT3McpToolPresentation("t3-code-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveT3McpToolPresentation("t3-code-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });
});

describe("resolveT3McpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveT3McpToolDefinition("mcp__t3-code__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveT3McpToolDefinition("preview_type")?.labels);
    expect(resolveT3McpToolDefinition("t3_thread_transfer", { action: "fork" })?.displayName).toBe(
      resolveT3McpToolDefinition("t3_thread_fork")?.displayName,
    );
    expect(resolveT3McpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });

  it("labels Cloud calls by the custom-domain operation they ran", () => {
    for (const [tool, displayName] of [
      ["set_site_address", "Set a free kingscode.site address"],
      ["list_custom_domains", "List custom domains"],
      ["add_custom_domain", "Add a custom domain"],
      ["verify_custom_domain", "Verify a custom domain"],
      ["remove_custom_domain", "Remove a custom domain"],
    ] as const) {
      expect(
        resolveT3McpToolPresentation("mcp__kingscode__cloud_call", { tool })?.displayName,
      ).toBe(displayName);
      expect(resolveT3McpSummaryAction("mcp__kingscode__cloud_call", { tool })).toBe("cloud");
    }
    expect(
      resolveT3McpToolPresentation("mcp__kingscode__cloud_call", { tool: "get_app" })?.displayName,
    ).toBe("Use KingsCode Cloud");
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

describe("KingsCode's own MCP server", () => {
  it("presents the tools of the `kingscode` server like T3's", () => {
    expect(resolveT3McpToolPresentation("mcp__kingscode__request_secret")?.displayName).toBe(
      "Ask for a secret",
    );
    expect(resolveT3McpToolPresentation("kingscode.send_to_user completed")?.displayName).toBe(
      "Send a message",
    );
    expect(resolveT3McpSummaryAction("mcp__kingscode__thread_read", {})).toBe("thread-read");
    expect(resolveT3McpSummaryAction("mcp__kingscode__project_list", {})).toBe("project-list");
    expect(resolveT3McpToolDefinition("mcp__kingscode__thread_launch")?.summaryAction).toBe(
      "thread-create",
    );
    expect(resolveT3McpToolDefinition("mcp__kingscode__thread_interrupt")?.summaryAction).toBe(
      "thread-interrupt",
    );
  });

  it("labels the desktop computer tools in thread activity", () => {
    expect(resolveT3McpToolDefinition("mcp__kingscode__computer_snapshot")?.labels).toEqual([
      "Inspect",
      "Inspecting",
      "Inspected",
      "a desktop app",
    ]);
    expect(resolveT3McpToolDefinition("kingscode.computer_act")?.displayName).toBe(
      "Use a desktop app",
    );
  });

  it("ignores unknown tools and other servers", () => {
    expect(resolveT3McpToolPresentation("mcp__kingscode__not_a_tool")).toBeNull();
    expect(resolveT3McpToolPresentation("mcp__kingscode-other__request_secret")).toBeNull();
  });
});
