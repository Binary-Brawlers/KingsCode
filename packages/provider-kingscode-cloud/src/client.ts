import { ProviderDriverKind } from "@kingscode/contracts";
import { defineProviderClient } from "@kingscode/provider-core/client";
import {
  KINGSCODE_BRAND_GRADIENT,
  KINGSCODE_CROWN_PATHS,
  KINGSCODE_CROWN_VIEW_BOX,
} from "@kingscode/shared/kingsCodeCrown";

import { KingsCodeCloudSettings } from "./settings.ts";

/** The daemon uses the existing KingsCode Cloud session. */
export const kingsCodeCloudClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("kingscodeCloud"),
  label: "KingsCode Cloud",
  settingsSchema: KingsCodeCloudSettings,
  icon: {
    viewBox: `0 0 ${KINGSCODE_CROWN_VIEW_BOX.width} ${KINGSCODE_CROWN_VIEW_BOX.height}`,
    fill: { light: KINGSCODE_BRAND_GRADIENT.from, dark: KINGSCODE_BRAND_GRADIENT.to },
    paths: KINGSCODE_CROWN_PATHS.map((d) => ({ d })),
  },
});
