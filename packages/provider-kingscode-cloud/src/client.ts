import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import {
  KINGSCODE_BRAND_GRADIENT,
  KINGSCODE_CROWN_PATHS,
  KINGSCODE_CROWN_VIEW_BOX,
} from "@t3tools/shared/kingsCodeCrown";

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
