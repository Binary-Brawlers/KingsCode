import { useAuth, useClerk } from "@clerk/react";
import { ChatIcon, HardDrivesIcon, DeviceMobileIcon } from "@phosphor-icons/react";
import { msg, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";

import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage";
import { KingsCodeChatUserProfilePage } from "./KingsCodeChatUserProfilePage";
import { KingsCodeConnectUserProfilePage } from "./KingsCodeConnectUserProfilePage";

export const KINGSCODE_CONNECT_ACCOUNT_PAGES = [
  {
    label: msg("Mobile clients"),
    url: "mobile-clients",
    icon: <DeviceMobileIcon className="size-4" />,
    content: <MobileClientsUserProfilePage />,
  },
  {
    label: "KingsCode Connect",
    url: "kingscode-connect",
    icon: <HardDrivesIcon className="size-4" />,
    content: <KingsCodeConnectUserProfilePage />,
  },
  {
    label: "KingsCode Chat",
    url: "kingscode-chat",
    icon: <ChatIcon className="size-4" />,
    content: <KingsCodeChatUserProfilePage />,
  },
] as const;

export type KingsCodeConnectAccountPageUrl = (typeof KINGSCODE_CONNECT_ACCOUNT_PAGES)[number]["url"];

type PortalTargets = Readonly<Record<string, HTMLDivElement | undefined>>;

/** Keep portals rendered while the modal can open; Clerk owns the custom-page DOM nodes. */
export function useKingsCodeConnectAccountPage(): {
  readonly open: ((page?: KingsCodeConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  const clerk = useClerk();
  const { isSignedIn } = useAuth();
  const m = useMessages();
  const [targets, setTargets] = useState<PortalTargets>({});

  const open = (page: KingsCodeConnectAccountPageUrl = "kingscode-connect") => {
    const setTarget = (key: string, element: HTMLDivElement | undefined) =>
      setTargets((current) => ({ ...current, [key]: element }));
    clerk.openUserProfile({
      __experimental_startPath: `/${page}`,
      customPages: KINGSCODE_CONNECT_ACCOUNT_PAGES.map((page) => ({
        label: m(page.label),
        url: page.url,
        mount: (element: HTMLDivElement) => setTarget(`content:${page.url}`, element),
        unmount: () => setTarget(`content:${page.url}`, undefined),
        mountIcon: (element: HTMLDivElement) => setTarget(`icon:${page.url}`, element),
        unmountIcon: () => setTarget(`icon:${page.url}`, undefined),
      })),
    });
  };

  const portals = KINGSCODE_CONNECT_ACCOUNT_PAGES.flatMap((page) => {
    const content = targets[`content:${page.url}`];
    const icon = targets[`icon:${page.url}`];
    return [
      content ? createPortal(page.content, content, `content:${page.url}`) : null,
      icon ? createPortal(page.icon, icon, `icon:${page.url}`) : null,
    ];
  });

  return { open: isSignedIn ? open : null, portals };
}
