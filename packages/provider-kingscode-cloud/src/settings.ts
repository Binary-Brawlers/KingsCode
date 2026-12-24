// Shared with the client settings form; keep schema code browser-safe.
import { CustomModelSetting, makeProviderSettingsSchema } from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Cloud models are offered by the account and require no local configuration. */
export const KingsCodeCloudSettings = makeProviderSettingsSchema({
  enabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
  customModels: Schema.Array(CustomModelSetting).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
    Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
  ),
});
export type KingsCodeCloudSettings = typeof KingsCodeCloudSettings.Type;
