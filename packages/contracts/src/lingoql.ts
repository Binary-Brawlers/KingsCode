/**
 * LingoQL, where KingsCode deploys projects by default. Mirrors `LingoqlStatus` and
 * `LingoqlConnectParams` in `crates/protocol/src/rpc.rs`.
 */
import * as Schema from "effect/Schema";

export const LingoqlStatus = Schema.Struct({
  /** An API key is saved on the server's machine. The key itself is never sent back. */
  connected: Schema.Boolean,
});
export type LingoqlStatus = typeof LingoqlStatus.Type;

export const LingoqlConnectInput = Schema.Struct({ apiKey: Schema.String });
export type LingoqlConnectInput = typeof LingoqlConnectInput.Type;

/** LingoQL refused the key or could not be reached, or the key could not be saved or deleted. */
export class LingoqlConnectionError extends Schema.TaggedError<LingoqlConnectionError>()(
  "LingoqlConnectionError",
  { message: Schema.String },
) {}
