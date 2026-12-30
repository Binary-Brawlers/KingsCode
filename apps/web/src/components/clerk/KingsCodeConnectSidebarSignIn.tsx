import { UserButton, useAuth } from "@clerk/react";
import { T, useMessages } from "gt-react";
import { SignInIcon, ArrowClockwiseIcon } from "@phosphor-icons/react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { KINGSCODE_SUPPORTS } from "../../kingsCodeFeatures";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { retryClerkLoad, useClerkLoadFailed } from "./clerkLoadFailure";
import { KINGSCODE_CONNECT_ACCOUNT_PAGES } from "./KingsCodeConnectAccountPages";
import { useKingsCodeConnectAuthPrompt } from "./useKingsCodeConnectAuthPrompt";

export function KingsCodeConnectSidebarSignIn() {
  if (!KINGSCODE_SUPPORTS.cloudRelay || !hasCloudPublicConfig()) return null;

  return <ConfiguredKingsCodeConnectSidebarSignIn />;
}

export function KingsCodeConnectSidebarAvatar() {
  if (!KINGSCODE_SUPPORTS.cloudRelay || !hasCloudPublicConfig()) return null;

  return <ConfiguredKingsCodeConnectSidebarAvatar />;
}

function ConfiguredKingsCodeConnectSidebarAvatar() {
  const { isLoaded, isSignedIn } = useAuth();
  const m = useMessages();

  if (!isLoaded || !isSignedIn) return null;

  return (
    <UserButton
      appearance={{
        elements: {
          avatarBox: "size-7",
          // Clerk's unlayered trigger reset (padding, radius, background) beats layered utilities.
          userButtonTrigger: "mb-1! rounded-lg! p-1! hover:bg-sidebar-row-hover!",
        },
      }}
    >
      {KINGSCODE_CONNECT_ACCOUNT_PAGES.map((page) => (
        <UserButton.UserProfilePage
          key={page.url}
          label={m(page.label)}
          labelIcon={page.icon}
          url={page.url}
        >
          {page.content}
        </UserButton.UserProfilePage>
      ))}
    </UserButton>
  );
}

function ConfiguredKingsCodeConnectSidebarSignIn() {
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useKingsCodeConnectAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryClerkLoad}>
            <ArrowClockwiseIcon />
            <span>
              <T>Retry KingsCode Connect</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <SignInIcon />
          <span>
            <T>Sign in to KingsCode Connect</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
