import type { ImageSourcePropType } from "react-native";

import type { SymbolName } from "./SymbolView.tsx";

export const TAB_ICONS = {
  inbox: {
    default: require("../assets/icons/tray.png") as ImageSourcePropType,
    selected: require("../assets/icons/tray-fill.png") as ImageSourcePropType,
  },
  workspaces: {
    default: require("../assets/icons/desktop.png") as ImageSourcePropType,
    selected: require("../assets/icons/desktop-fill.png") as ImageSourcePropType,
  },
  settings: {
    default: require("../assets/icons/gear-six.png") as ImageSourcePropType,
    selected: require("../assets/icons/gear-six-fill.png") as ImageSourcePropType,
  },
} as const;

const TOOLBAR_ICONS = {
  checklist: require("../assets/icons/list-checks.png") as ImageSourcePropType,
  "chevron.left": require("../assets/icons/caret-left.png") as ImageSourcePropType,
  ellipsis: require("../assets/icons/dots-three.png") as ImageSourcePropType,
  folder: require("../assets/icons/folder.png") as ImageSourcePropType,
  plus: require("../assets/icons/plus.png") as ImageSourcePropType,
  "plus.forwardslash.minus": require("../assets/icons/git-diff.png") as ImageSourcePropType,
  safari: require("../assets/icons/compass.png") as ImageSourcePropType,
  "square.and.pencil": require("../assets/icons/note-pencil.png") as ImageSourcePropType,
  terminal: require("../assets/icons/terminal.png") as ImageSourcePropType,
  xmark: require("../assets/icons/x.png") as ImageSourcePropType,
} as const satisfies Partial<Record<SymbolName, ImageSourcePropType>>;

export type NativeToolbarIconName = keyof typeof TOOLBAR_ICONS;

export function nativeToolbarIcon(name: NativeToolbarIconName): ImageSourcePropType {
  return TOOLBAR_ICONS[name];
}
