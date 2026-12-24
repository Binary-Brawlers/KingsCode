// The `react-native` surface the benchmarked screens use. Lists are React Native's own.
import { createElement, useImperativeHandle, useRef, useState } from "react";

import { scrollNative } from "./host.ts";

declare function require(name: string): any;
// The lists import `react-native` themselves, so load them on first use as React Native does.
const lists = {
  get VirtualizedList() {
    return require("@react-native/virtualized-lists/Lists/VirtualizedList").default;
  },
  get VirtualizedSectionList() {
    return require("@react-native/virtualized-lists/Lists/VirtualizedSectionList").default;
  },
};
const host = (name: string) => (props: any) => createElement(name, props);

export const View = host("RCTView");
export const Text = host("RCTText");
export const Image = host("RCTImageView");
export const TextInput = host("RCTTextInput");
export const ActivityIndicator = host("RCTActivityIndicator");
export const KeyboardAvoidingView = host("RCTView");
export const RefreshControl = () => null;
export const Modal = ({ visible = true, children }: any) => (visible ? children : null);

export function Pressable({ style, children, ...props }: any) {
  const [pressed] = useState(false);
  return createElement(
    "RCTView",
    { ...props, style: typeof style === "function" ? style({ pressed }) : style },
    typeof children === "function" ? children({ pressed }) : children,
  );
}

export function ScrollView({
  ref,
  children,
  contentContainerStyle,
  refreshControl: _refreshControl,
  ...props
}: any) {
  const node = useRef<any>(null);
  useImperativeHandle(ref, () => {
    const tag = () => node.current.__nativeTag;
    const handle = {
      getScrollRef: () => handle,
      getScrollResponder: () => handle,
      getNativeScrollRef: () => handle,
      getScrollableNode: tag,
      scrollTo: ({ y }: { y: number }) => scrollNative(tag(), y),
      scrollToEnd: () => scrollNative(tag(), Number.MAX_SAFE_INTEGER),
    };
    return handle;
  }, []);
  return createElement(
    "RCTScrollView",
    { ...props, ref: node },
    createElement("RCTScrollContentView", { style: contentContainerStyle }, children),
  );
}

/** FlatList with one column, which only adapts these props for VirtualizedList. */
export function FlatList({ data, renderItem, ref, ...props }: any) {
  const { VirtualizedList } = lists;
  const list = useRef<any>(null);
  useImperativeHandle(ref, () => ({
    getNativeScrollRef: () => list.current?.getScrollRef(),
    scrollToEnd: (options: any) => list.current?.scrollToEnd(options),
    scrollToOffset: (options: any) => list.current?.scrollToOffset(options),
  }));
  return (
    <VirtualizedList
      {...props}
      ref={list}
      data={data}
      renderItem={renderItem}
      getItem={(items: any, index: number) => items[index]}
      getItemCount={(items: any) => items?.length ?? 0}
    />
  );
}

export function SectionList(props: any) {
  const List = lists.VirtualizedSectionList;
  return (
    <List
      {...props}
      getItemCount={(items: any) => items.length}
      getItem={(items: any, index: number) => items[index]}
    />
  );
}

export const StyleSheet = {
  create: (styles: any) => styles,
  flatten: (style: any): any =>
    Array.isArray(style) ? Object.assign({}, ...style.map(StyleSheet.flatten)) : (style ?? {}),
  compose: (left: any, right: any) => (left && right ? [left, right] : (left ?? right)),
  hairlineWidth: 0.33,
  absoluteFill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
};
export const Platform = {
  OS: "ios",
  isPad: false,
  select: (options: any) => options.ios ?? options.default,
};
export const I18nManager = { isRTL: false };
export const findNodeHandle = () => null;
export const useColorScheme = () => "light";
export const useWindowDimensions = () => ({ width: 390, height: 844, scale: 3, fontScale: 1 });
export const PlatformColor = (name: string) => name;

const appStateListeners = new Set<(state: string) => void>();
export const AppState = {
  currentState: "active",
  addEventListener(_event: string, listener: (state: string) => void) {
    appStateListeners.add(listener);
    return { remove: () => appStateListeners.delete(listener) };
  },
};
/** Moves the app between the foreground and background. */
export function setAppState(state: "active" | "inactive" | "background") {
  AppState.currentState = state;
  for (const listener of [...appStateListeners]) listener(state);
}

export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
export const Linking = { openURL: async () => {}, openSettings: async () => {} };
export const Alert = { alert() {} };
export const Share = { share: async () => {} };
export const ActionSheetIOS = { showActionSheetWithOptions() {} };
export const AccessibilityInfo = {
  announceForAccessibility() {},
  isReduceMotionEnabled: async () => false,
  addEventListener: () => ({ remove() {} }),
};
export const PanResponder = { create: () => ({ panHandlers: {} }) };
export const NativeModules = {};
