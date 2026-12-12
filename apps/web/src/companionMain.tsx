import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import { CompanionStage } from "./components/bots/CompanionStage";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";

startI18n();
export const startup = whenLocaleReady().then(() => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <I18nProvider>
      <CompanionStage />
    </I18nProvider>,
  );
});
