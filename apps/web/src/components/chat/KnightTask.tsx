import { useMemo, useState } from "react";
import { useGT } from "gt-react";
import { KnightAssignmentCard } from "../bots/KnightAssignmentsPanel";
import { isAssignmentActive, matchAssignmentsForScope } from "../bots/knightAssignments.logic";
import { useBotDirectory } from "../bots/BotDirectory";

interface KnightTaskProps {
  scope: string;
  threadId?: string | null;
  follow: (handles: string) => void;
}

export function KnightTask({ scope, threadId, follow }: KnightTaskProps) {
  const gt = useGT();
  const { botAssignments } = useBotDirectory();
  const matches = useMemo(
    () => matchAssignmentsForScope(botAssignments, scope, threadId),
    [botAssignments, scope, threadId],
  );
  const [chosen, choose] = useState<string>();
  const task = matches.find((a) => a.id === chosen) ?? matches[0];
  if (!task) return null;
  return (
    <section data-testid="knight-task" className="mb-2 max-h-[42vh] overflow-y-auto">
      {matches.length > 1 && (
        <select
          aria-label={gt("Assignments")}
          className="mb-1 max-w-full rounded border bg-background p-1 text-xs"
          value={task.id}
          onChange={(e) => choose(e.target.value)}
        >
          {matches.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
      )}
      <KnightAssignmentCard
        key={task.id}
        assignment={task}
        follow={follow}
        defaultOpen={isAssignmentActive(task)}
      />
    </section>
  );
}
