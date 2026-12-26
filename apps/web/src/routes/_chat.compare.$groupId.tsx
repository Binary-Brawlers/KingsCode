import { createFileRoute } from "@tanstack/react-router";

import { ComparePage } from "../components/compare/ComparePage";

export const Route = createFileRoute("/_chat/compare/$groupId")({
  component: ComparePage,
});
