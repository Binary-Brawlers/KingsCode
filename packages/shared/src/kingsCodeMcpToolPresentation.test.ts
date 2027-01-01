import { describe, expect, it } from "vite-plus/test";

import {
  KINGSCODE_MCP_TOOL_NAMES,
  resolveKingsCodeMcpSummaryAction,
  resolveKingsCodeMcpToolDefinition,
  resolveKingsCodeMcpToolPresentation,
} from "./kingsCodeMcpToolPresentation.ts";

describe("resolveKingsCodeMcpToolPresentation", () => {
  it("recognizes every KingsCode tool across provider prefixes and completion suffixes", () => {
    for (const tool of KINGSCODE_MCP_TOOL_NAMES) {
      const presentation = resolveKingsCodeMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__kingscode__",
        "mcp__kingscode_code__",
        "mcp__kingscode__",
        "KingsCode.",
        "kingscode.",
        "kingscode-direct.",
        "mcp__kingscode_code_direct__",
        "kingscode_code/",
        "kingscode:",
        "mcp_kingscode_",
        "KingsCode ",
        "kingscode · ",
      ]) {
        expect(resolveKingsCodeMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveKingsCodeMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveKingsCodeMcpToolPresentation("kingscode-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveKingsCodeMcpToolPresentation("kingscode-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });
});

describe("resolveKingsCodeMcpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveKingsCodeMcpToolDefinition("mcp__kingscode__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveKingsCodeMcpToolDefinition("preview_type")?.labels);
    expect(resolveKingsCodeMcpToolDefinition("kingscode_thread_transfer", { action: "fork" })?.displayName).toBe(
      resolveKingsCodeMcpToolDefinition("kingscode_thread_fork")?.displayName,
    );
    expect(resolveKingsCodeMcpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });

  it("labels Cloud calls by the custom-domain operation they ran", () => {
    for (const [tool, displayName] of [
      ["set_site_address", "Set a free kingscode.site address"],
      ["delete_storage_file", "Delete storage file"],
      ["connect_storage", "Connect storage to app"],
      ["create_storage", "Create file store"],
      ["list_storage_files", "List storage files"],
      ["list_storage", "List file stores"],
      ["list_custom_domains", "List custom domains"],
      ["add_custom_domain", "Add a custom domain"],
      ["verify_custom_domain", "Verify a custom domain"],
      ["remove_custom_domain", "Remove a custom domain"],
    ] as const) {
      expect(
        resolveKingsCodeMcpToolPresentation("mcp__kingscode__cloud_call", { tool })?.displayName,
      ).toBe(displayName);
      expect(resolveKingsCodeMcpSummaryAction("mcp__kingscode__cloud_call", { tool })).toBe("cloud");
    }
    expect(
      resolveKingsCodeMcpToolPresentation("mcp__kingscode__cloud_call", { tool: "get_app" })?.displayName,
    ).toBe("Use KingsCode Cloud");
  });
});

describe("resolveKingsCodeMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveKingsCodeMcpSummaryAction("mcp__kingscode__kingscode_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveKingsCodeMcpSummaryAction("kingscode_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveKingsCodeMcpSummaryAction("kingscode_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveKingsCodeMcpSummaryAction("kingscode_thread_configure", {})).toBe("thread-configuration");
    expect(resolveKingsCodeMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveKingsCodeMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

describe("KingsCode's own MCP server", () => {
  it("presents the tools of the `kingscode` server like KingsCode's", () => {
    expect(resolveKingsCodeMcpToolPresentation("mcp__kingscode__request_secret")?.displayName).toBe(
      "Ask for a secret",
    );
    expect(resolveKingsCodeMcpToolPresentation("kingscode.send_to_user completed")?.displayName).toBe(
      "Send a message",
    );
    expect(resolveKingsCodeMcpSummaryAction("mcp__kingscode__thread_read", {})).toBe("thread-read");
    expect(resolveKingsCodeMcpSummaryAction("mcp__kingscode__project_list", {})).toBe("project-list");
    expect(resolveKingsCodeMcpToolDefinition("mcp__kingscode__thread_launch")?.summaryAction).toBe(
      "thread-create",
    );
    expect(resolveKingsCodeMcpToolDefinition("mcp__kingscode__thread_interrupt")?.summaryAction).toBe(
      "thread-interrupt",
    );
  });

  it("labels the desktop computer tools in thread activity", () => {
    expect(resolveKingsCodeMcpToolDefinition("mcp__kingscode__computer_snapshot")?.labels).toEqual([
      "Inspect",
      "Inspecting",
      "Inspected",
      "a desktop app",
    ]);
    expect(resolveKingsCodeMcpToolDefinition("kingscode.computer_act")?.displayName).toBe(
      "Use a desktop app",
    );
  });

  it("ignores unknown tools and other servers", () => {
    expect(resolveKingsCodeMcpToolPresentation("mcp__kingscode__not_a_tool")).toBeNull();
    expect(resolveKingsCodeMcpToolPresentation("mcp__kingscode-other__request_secret")).toBeNull();
  });
});
