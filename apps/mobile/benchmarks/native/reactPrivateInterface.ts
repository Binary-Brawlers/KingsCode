// The internals React Native's Fabric renderer imports, backed by the benchmark host.
import { fabricUIManager } from "./host.ts";

const attributes = new Proxy({}, { get: () => true });
export const ReactNativeViewConfigRegistry = {
  customBubblingEventTypes: {},
  customDirectEventTypes: {},
  get: (name: string) => ({ uiViewClassName: name, validAttributes: attributes }),
};
export const ReactFiberErrorDialog = {
  showErrorDialog({ error }: { error: unknown }) {
    console.error(error);
    return false;
  },
};
export const ReactNativeFeatureFlags = new Proxy({}, { get: () => () => false });
export const RawEventEmitter = { emit() {} };
export const createAttributePayload = ({ children: _children, ...props }: any) => props;

export function diffAttributePayloads(previous: any, next: any) {
  let payload: Record<string, unknown> | null = null;
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (key === "children" || isSame(previous[key], next[key])) continue;
    (payload ??= {})[key] = next[key];
  }
  return payload;
}

// React Native also treats functions as unchanged and compares style values, not identities.
function isSame(left: any, right: any): boolean {
  if (left === right) return true;
  if (typeof left === "function" && typeof right === "function") return false;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length && keys.every((key) => isSame(left[key], right[key]))
  );
}

export const createPublicInstance = (tag: number) => ({
  __nativeTag: tag,
  focus() {},
  blur() {},
  measure() {},
  measureLayout() {},
  setNativeProps() {},
});
export const createPublicRootInstance = () => ({});
export const createPublicTextInstance = () => ({});
export const getNativeTagFromPublicInstance = (instance: any) => instance?.__nativeTag;
export const getNodeFromPublicInstance = () => null;
export const dispatchNativeEvent = () => {};
export { fabricUIManager };
