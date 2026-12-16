import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import { PetStage } from "./components/bots/PetStage";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";

// The pet window is see-through around the bot, so drop the app's page background.
for (const element of [document.documentElement, document.body]) {
  element.style.background = "transparent";
}

startI18n();
export const startup = whenLocaleReady().then(() => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <I18nProvider>
      <PetStage />
    </I18nProvider>,
  );
});
