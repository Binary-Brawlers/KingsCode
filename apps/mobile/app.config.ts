import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ConfigContext } from "expo/config";

/** Only offer Android push registration in builds that actually include Firebase. */
export default function configure({ config }: ConfigContext) {
  const googleServicesFile = "./google-services.json";
  const androidPushConfigured = existsSync(join(__dirname, googleServicesFile));
  return {
    ...config,
    extra: { ...config.extra, androidPushConfigured },
    android: androidPushConfigured ? { ...config.android, googleServicesFile } : config.android,
  };
}
