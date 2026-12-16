import { createFileRoute } from "@tanstack/react-router";
import { DeploymentsSettingsPanel } from "../components/settings/DeploymentsSettings";

export const Route = createFileRoute("/_chat/settings/deployments")({
  component: DeploymentsSettingsPanel,
});
