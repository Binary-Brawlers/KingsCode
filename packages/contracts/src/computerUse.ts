/**
 * Computer use: whether agents can see and operate other apps on the machine running the
 * server, and the operating system permissions it needs there. Mirrors `ComputerUseStatus` in
 * `crates/protocol/src/rpc.rs`.
 */
import * as Schema from "effect/Schema";

export const ComputerUsePermission = Schema.Literals(["screenRecording", "accessibility"]);
export type ComputerUsePermission = typeof ComputerUsePermission.Type;

export const ComputerUseStatus = Schema.Struct({
  /** The `computerUseEnabled` setting. */
  enabled: Schema.Boolean,
  /** This machine and host can run computer use, permissions aside. */
  supported: Schema.Boolean,
  /** Why `supported` is false, for people to read. */
  unsupportedReason: Schema.NullOr(Schema.String),
  /** `macos`, `windows` or `linux`. */
  platform: Schema.String,
  /** Empty where the operating system asks for no permissions. */
  permissions: Schema.Array(
    Schema.Struct({ permission: ComputerUsePermission, granted: Schema.Boolean }),
  ),
});
export type ComputerUseStatus = typeof ComputerUseStatus.Type;

export const ComputerUseRequestPermissionInput = Schema.Struct({
  permission: ComputerUsePermission,
});
export type ComputerUseRequestPermissionInput = typeof ComputerUseRequestPermissionInput.Type;
