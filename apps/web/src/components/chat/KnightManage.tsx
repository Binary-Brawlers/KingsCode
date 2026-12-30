import { useState } from "react";
import { useGT } from "gt-react";
import type { ModelSelection } from "@kingscode/contracts";
import type { BotAvatarReaction } from "../bots/botAvatar.logic";
import { useBotDirectory } from "../bots/BotDirectory";
import { EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import { KnightEditor } from "../bots/KnightEditor";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

export interface ManageRequest {
  id: string;
  section: string;
  model: ModelSelection | null;
}
export function KnightManage({ request, close }: { request: ManageRequest; close: () => void }) {
  const gt = useGT();
  const { bots, summaries } = useBotDirectory();
  const [reaction, react] = useState<BotAvatarReaction>("none");
  const bot = bots.find((b) => b.id === request.id);
  if (!bot) return null;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="flex h-[min(50rem,92dvh)] flex-col overflow-hidden bg-background p-0 sm:max-w-[min(78rem,calc(100vw-3rem))]">
        <DialogTitle className="sr-only">{gt("Edit knight")}</DialogTitle>
        <KnightEditor
          bot={bot}
          bots={bots}
          summary={summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY}
          section={request.section}
          reaction={reaction}
          onReaction={react}
          initialModel={request.model}
        />
      </DialogPopup>
    </Dialog>
  );
}
