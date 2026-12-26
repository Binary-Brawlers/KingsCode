import { EnvironmentId, ProjectId } from "@kingscode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import "../index.css";
import {
  AddProjectToMachineDialogHost,
  openAddProjectToMachine,
} from "./AddProjectToMachineDialog";

const source = EnvironmentId.make("mac");
const target = EnvironmentId.make("linux");
const project = {
  id: ProjectId.make("local"),
  environmentId: source,
  title: "my-app",
  workspaceRoot: "/Users/dev/my-app",
};
let remote = "";
let supported = true;
const create = vi.fn(async () => ({ _tag: "Success", value: { id: "added" } }));
const open = vi.fn();
const confirmRemoval = vi.fn(async () => true);
vi.mock("../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: confirmRemoval } }),
}));
const request = vi.fn(async (_machine: string, method: string, _params: unknown) => {
  switch (method) {
    case "filesystem.transfer.scan":
      return {
        id: "scan",
        mode: 448,
        total: { files: 12, bytes: 8192 },
        folders: { target: { files: 4, bytes: 4096 } },
        optional: { uploads: { files: 2, bytes: 1024 } },
      };
    case "filesystem.transfer.begin":
      return { id: "receive" };
    case "filesystem.transfer.read":
      return { records: [], checksum: "abc", done: true };
    case "filesystem.transfer.write":
      return { files: 8, bytes: 4096 };
    case "filesystem.transfer.check":
      return { checksum: "abc" };
    case "filesystem.transfer.commit":
      return { root: "/home/dev/Projects/my-app", checksum: "abc" };
    default:
      return {};
  }
});
vi.mock("@kingscode/client/daemonClient", () => ({
  requestKingsCodeEnvironment: (...args: Parameters<typeof request>) => request(...args),
}));
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => open }));
vi.mock("../hooks/useLogicalProjectEnvironments", () => ({
  useLogicalProjectEnvironments: () => [],
}));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: { getState: () => ({}) } }));
vi.mock("../lib/seedDraftModelSelection", () => ({}));
vi.mock("../lib/addProjectToMachine", () => ({
  COPIED_FILES_MAX_COUNT: 200,
  COPYABLE_FILE_MAX_BYTES: 1048576,
}));
vi.mock("../state/projectClones", () => ({}));
vi.mock("../state/projects", () => ({ projectEnvironment: { create: {} } }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => create }));
vi.mock("../state/queries", () => ({ useDebouncedValue: () => "" }));
vi.mock("../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([source, target]),
}));
vi.mock("../state/entities", () => ({
  useProject: () => ({
    ...project,
    repositoryIdentity: remote ? { locator: { remoteUrl: remote } } : null,
  }),
  readProject: () => project,
  subscribeProject: () => () => {},
  useThreadShells: () => [],
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({
    environments: [source, target].map((environmentId) => ({
      environmentId,
      label: environmentId === source ? "Mac" : "VPS",
      connection: { phase: "connected" },
      serverConfig: {
        environment: {
          platform: { machine: "server", os: "linux" },
          capabilities: { projectTransfer: supported || environmentId === source },
        },
        settings: { addProjectBaseDirectory: "/home/dev" },
      },
    })),
  }),
}));
vi.mock("../state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true }),
  filesystemEnvironment: {
    browse: ({ input }: { input: { partialPath: string } }) => input.partialPath.replace(/\/$/, ""),
  },
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (path: string | null) => ({
    refresh: () => {},
    data: path
      ? {
          parentPath: path,
          entries:
            path === "/home/dev"
              ? [".local", "Projects"].map((name) => ({ name, fullPath: path + "/" + name }))
              : [],
        }
      : null,
  }),
}));

function show(url: string, compatible = true) {
  vi.clearAllMocks();
  remote = url;
  supported = compatible;
  openAddProjectToMachine({
    projectRef: { environmentId: source, projectId: project.id },
    targetEnvironmentId: target,
  });
  return render(<AddProjectToMachineDialogHost />);
}
const button = (name: string) => page.getByRole("button", { name, exact: true });

it("offers both methods, browses on the destination, and leaves source removal off", async () => {
  await page.viewport(720, 780);
  await using screen = await show("https://example.org/dev/my-app.git");
  await userEvent.click(button("Clone from Git"));
  await expect.element(button("Clone to VPS")).toBeVisible();
  await userEvent.click(button("Move the whole folder"));
  await expect.element(button(".local")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("checkbox", { name: "Show hidden" }));
  await expect.element(button(".local")).toBeVisible();
  await userEvent.click(button("Projects"));
  await expect
    .element(page.getByRole("textbox", { name: "Folder on VPS" }))
    .toHaveValue("/home/dev/Projects/my-app");
  await expect
    .element(page.getByRole("checkbox", { name: /Remove the original/ }))
    .not.toBeChecked();
  await expect.element(page.getByRole("checkbox", { name: /^target/ })).not.toBeChecked();
  await expect.element(page.getByRole("checkbox", { name: /^uploads/ })).toBeChecked();
  await userEvent.click(page.getByRole("checkbox", { name: /^uploads/ }));
  await expect.element(page.getByText(/^6 files/)).toBeVisible();
  await userEvent.click(button("Move to VPS"));
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  expect(request).toHaveBeenCalledWith(source, "filesystem.transfer.read", {
    id: "scan",
    skip: ["target", "uploads"],
  });
  expect(request).not.toHaveBeenCalledWith(source, "filesystem.transfer.trash", expect.anything());
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: target,
      input: expect.objectContaining({ workspaceRoot: "/home/dev/Projects/my-app" }),
    }),
  );
});

it("only offers Move without a remote and names a machine that needs an update", async () => {
  await using screen = await show("", false);
  await expect.element(button("Move the whole folder")).toBeVisible();
  await expect.element(button("Clone from Git")).not.toBeInTheDocument();
  await expect.element(page.getByText(/no Git remote/)).toBeVisible();
  expect(page.getByRole("alert").element().textContent).toBe(
    "Update KingsCode on VPS to move a folder.",
  );
});

it("creates a parent folder by keyboard and waits for confirmation after verification", async () => {
  await using screen = await show("");
  await userEvent.click(button("New folder"));
  await userEvent.type(page.getByRole("textbox", { name: "New folder name" }), "Projects{Enter}");
  await expect
    .element(page.getByRole("textbox", { name: "Folder on VPS" }))
    .toHaveValue("/home/dev/Projects/my-app");
  expect(request).toHaveBeenCalledWith(target, "filesystem.mkdir", { path: "/home/dev/Projects" });
  await userEvent.click(page.getByRole("checkbox", { name: /Remove the original/ }));
  expect(confirmRemoval).not.toHaveBeenCalled();
  await userEvent.click(button("Move to VPS"));
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  expect(create).toHaveBeenCalledBefore(confirmRemoval);
  expect(request).toHaveBeenCalledWith(source, "filesystem.transfer.trash", {
    id: "scan",
    checksum: "abc",
    confirmed: true,
  });
  expect(confirmRemoval).toHaveBeenCalledBefore(open);
});
