import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import poster from "./assets/kingscode-bot.webp";
import { shouldPreloadKingsBot } from "./components/bots/kingsBotSettings";
import { desktopDrawsInSoftware } from "./components/bots/softwareGraphics";
import { PetStage } from "./components/bots/PetStage";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";

// The pet window is see-through around the bot, so drop the app's page background.
for (const element of [document.documentElement, document.body]) {
  element.style.background = "transparent";
}

// Don't wait for translation, the first stage snapshot and intersection
// observation in series before starting the pet's first frame.
new Image().src = poster;
if (!desktopDrawsInSoftware() && shouldPreloadKingsBot()) {
  void import("./components/bots/kingsBotRuntime")
    .then(({ loadKingsBot }) => loadKingsBot())
    .catch(() => undefined);
}

startI18n();
export const startup = whenLocaleReady().then(() => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <I18nProvider>
      <PetStage />
    </I18nProvider>,
  );
});
