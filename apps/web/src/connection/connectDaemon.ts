/** The local daemon's owner API for sharing this computer through KingsCode Connect. */
import type { ConnectLink } from "@kingscode/client/connect";
import type { ConnectJoin } from "@kingscode/client/connectPairing";
import { getKingsCodeDaemonBootstrap } from "@kingscode/client/daemonBootstrap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

export type ConnectDaemonRequest =
  | { readonly action: "status" | "disable" | "cloud-cancel" | "desktop-link" }
  | {
      readonly action: "cloud-enable";
      readonly label?: string;
      readonly replace?: boolean;
    }
  | {
      readonly action: "cloud-confirm";
      readonly deviceId: string;
      readonly code: string;
    }
  | {
      readonly action: "cloud-join";
      readonly label?: string;
    }
  | {
      readonly action: "accept";
      readonly deviceId: string;
      readonly code: string;
    }
  | {
      readonly action: "reject";
      readonly deviceId: string;
    }
  | {
      readonly action: "enable";
      readonly origin: string;
      readonly label: string;
      readonly routes?: ReadonlyArray<string>;
      readonly secret?: string;
    }
  | {
      readonly action: "mcp-invite";
      readonly label: string;
      readonly projectIds: readonly string[];
      /** Projects on the owner's other machines, reached through this one. */
      readonly machines?: ReadonlyArray<ConnectMachineShare>;
      /** The highest permission mode threads started or steered through the connection may use. */
      readonly access: "read-only" | "approval-required" | "full-access";
    }
  | { readonly action: "mcp-revoke"; readonly deviceId: string }
  | { readonly action: "invite"; readonly label: string }
  | { readonly action: "approve" | "revoke" | "remove"; readonly deviceId: string };

const ConnectMachineShare = Schema.Struct({
  environmentId: Schema.String,
  projectIds: Schema.Array(Schema.String),
});
export type ConnectMachineShare = typeof ConnectMachineShare.Type;

const ConnectDevice = Schema.Struct({
  deviceId: Schema.String,
  label: Schema.String,
  approved: Schema.Boolean,
});
export type ConnectDevice = typeof ConnectDevice.Type;

const ConnectAccountMachine = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  online: Schema.Boolean,
});
export type ConnectAccountMachine = typeof ConnectAccountMachine.Type;

const ConnectPairingRequest = Schema.Struct({
  deviceId: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(["device", "computer"]),
  code: Schema.String,
});
export type ConnectPairingRequest = typeof ConnectPairingRequest.Type;

const ConnectJoiningMachine = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  progress: Schema.Literals(["offline", "connecting", "waiting", "accepted", "declined", "failed"]),
  code: Schema.NullOr(Schema.String),
});
export type ConnectJoiningMachine = typeof ConnectJoiningMachine.Type;

const ConnectJoinMachine = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  publicKey: Schema.String,
  online: Schema.Boolean,
});

const ConnectJoinSchema = Schema.Struct({
  origin: Schema.String,
  account: Schema.String,
  token: Schema.String,
  label: Schema.String,
  machines: Schema.Array(ConnectJoinMachine),
});

const McpClient = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  access: Schema.String,
  projectIds: Schema.Array(Schema.String),
  machines: Schema.optionalKey(Schema.Array(ConnectMachineShare)),
  expiresAt: Schema.Number,
});

const ConnectDaemonResponse = Schema.Struct({
  enabled: Schema.Boolean,
  signedIn: Schema.optionalKey(Schema.Boolean),
  cloud: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.NullOr(Schema.String)),
  joining: Schema.optionalKey(Schema.NullOr(Schema.Array(ConnectJoiningMachine))),
  requests: Schema.optionalKey(Schema.NullOr(Schema.Array(ConnectPairingRequest))),
  join: Schema.optionalKey(Schema.NullOr(ConnectJoinSchema)),
  reachable: Schema.optionalKey(Schema.Boolean),
  mcpCode: Schema.optionalKey(Schema.String),
  mcpClients: Schema.optionalKey(Schema.Array(McpClient)),
  origin: Schema.optionalKey(Schema.NullOr(Schema.String)),
  label: Schema.optionalKey(Schema.NullOr(Schema.String)),
  routes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  devices: Schema.optionalKey(Schema.NullOr(Schema.Array(ConnectDevice))),
  machines: Schema.optionalKey(Schema.NullOr(Schema.Array(ConnectAccountMachine))),
  link: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        origin: Schema.String,
        account: Schema.String,
        token: Schema.String,
        key: Schema.String,
      }),
    ),
  ),
  secret: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeResponse = Schema.decodeUnknownOption(ConnectDaemonResponse);

export interface ConnectHostStatus {
  readonly enabled: boolean;
  readonly signedIn: boolean;
  readonly cloud: boolean;
  readonly joining: ReadonlyArray<ConnectJoiningMachine> | null;
  readonly requests: ReadonlyArray<ConnectPairingRequest>;
  /** False while the service is down. `devices` then has only those approved on this computer. */
  readonly reachable: boolean;
  readonly mcpClients: ReadonlyArray<typeof McpClient.Type>;
  readonly origin: string | null;
  readonly label: string | null;
  readonly routes: ReadonlyArray<string>;
  readonly devices: ReadonlyArray<ConnectDevice>;
  readonly machines?: ReadonlyArray<ConnectAccountMachine>;
}

export interface ConnectDaemonResult {
  readonly status: ConnectHostStatus;
  readonly error: string | null;
  readonly join: ConnectJoin | null;
  readonly mcpCode: string | null;
  /** Only on `invite`. Not kept with the status. */
  readonly link: ConnectLink | null;
  /** Only on `enable`, once. Not kept with the status. */
  readonly secret: string | null;
}

const ShareableProject = Schema.Struct({ id: Schema.String, name: Schema.String });
const ShareableMachine = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
  online: Schema.Boolean,
  projects: Schema.Array(ShareableProject),
});
export type ShareableMachine = typeof ShareableMachine.Type;
const decodeShareable = Schema.decodeUnknownOption(
  Schema.Struct({ machines: Schema.optionalKey(Schema.Array(ShareableMachine)) }),
);

/** Only the desktop app holds the launch token this API needs. */
export function canManageConnectHost(): boolean {
  return getKingsCodeDaemonBootstrap() !== null;
}

/**
 * The owner's other linked machines and their projects, which an assistant connection can be
 * given through this computer. Empty when the daemon cannot say.
 */
export async function requestShareableMachines(): Promise<ReadonlyArray<ShareableMachine>> {
  const bootstrap = getKingsCodeDaemonBootstrap();
  if (bootstrap === null) return [];
  try {
    const response = await fetch(`${bootstrap.httpUrl.replace(/\/+$/, "")}/api/connect`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${bootstrap.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "mcp-projects" }),
    });
    if (!response.ok) return [];
    const decoded = decodeShareable(await response.json().catch(() => null));
    return Option.isSome(decoded) ? (decoded.value.machines ?? []) : [];
  } catch {
    return [];
  }
}

/** Errors carry the HTTP status only: a request or response body can hold secrets. */
export async function requestConnectDaemon(
  request: ConnectDaemonRequest,
): Promise<ConnectDaemonResult> {
  const bootstrap = getKingsCodeDaemonBootstrap();
  if (bootstrap === null) {
    throw new Error(m(msg("KingsCode isn't running on this computer.")));
  }
  let response: Response;
  try {
    response = await fetch(`${bootstrap.httpUrl.replace(/\/+$/, "")}/api/connect`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${bootstrap.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
    });
  } catch {
    throw new Error(m(msg("Could not reach KingsCode on this computer.")));
  }
  if (!response.ok) {
    throw new Error(
      m(msg("KingsCode Connect request failed (HTTP {status}).", { status: response.status })),
    );
  }
  const decoded = decodeResponse(await response.json().catch(() => null));
  if (Option.isNone(decoded)) {
    throw new Error(m(msg("KingsCode Connect sent an unexpected answer.")));
  }
  const {
    enabled,
    signedIn,
    cloud,
    error,
    joining,
    requests,
    join,
    origin,
    label,
    routes,
    devices,
    machines,
    link,
    secret,
  } = decoded.value;
  return {
    status: {
      enabled,
      signedIn: signedIn ?? false,
      cloud: cloud ?? false,
      joining: joining ?? null,
      requests: requests ?? [],
      reachable: decoded.value.reachable ?? true,
      mcpClients: decoded.value.mcpClients ?? [],
      origin: origin ?? null,
      label: label ?? null,
      routes: routes ?? [],
      devices: devices ?? [],
      machines: machines ?? [],
    },
    error: error ?? null,
    join: join ?? null,
    mcpCode: decoded.value.mcpCode ?? null,
    link: link ?? null,
    secret: secret ?? null,
  };
}

/** The daemon accepts at most this many direct addresses. */
const MAX_ROUTES = 12;

/** The origin of an https URL that is nothing more than an origin, or null. */
function parseHttpsOrigin(text: string): string | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === "https:" && url.href === `${url.origin}/` ? url.origin : null;
  } catch {
    return null;
  }
}

export interface ConnectHostForm {
  readonly origin: string;
  readonly label: string;
  /** One address per line, in the order to try them. */
  readonly routes: string;
  readonly secret: string;
}

export type ConnectHostFormError = "origin" | "label" | "routes" | "secret";

export function parseConnectHostForm(
  form: ConnectHostForm,
):
  | { readonly request: Extract<ConnectDaemonRequest, { readonly action: "enable" }> }
  | { readonly error: ConnectHostFormError } {
  const origin = parseHttpsOrigin(form.origin);
  if (origin === null) return { error: "origin" };
  const label = form.label.trim();
  if (label === "") return { error: "label" };
  const routes: string[] = [];
  for (const line of form.routes.split("\n")) {
    if (line.trim() === "") continue;
    const route = parseHttpsOrigin(line);
    if (route === null) return { error: "routes" };
    if (!routes.includes(route)) routes.push(route);
  }
  if (routes.length > MAX_ROUTES) return { error: "routes" };
  const secret = form.secret.trim();
  if (secret !== "" && !/^[0-9a-f]{64}$/iu.test(secret)) return { error: "secret" };
  return {
    request: {
      action: "enable",
      origin,
      label,
      ...(routes.length === 0 ? {} : { routes }),
      ...(secret === "" ? {} : { secret: secret.toLowerCase() }),
    },
  };
}
