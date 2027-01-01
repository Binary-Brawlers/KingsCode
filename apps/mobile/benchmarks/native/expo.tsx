// Inert stand-ins for the Expo and community native modules the benchmarked screens import.
import { createElement } from "react";

import { simulatedFetch } from "../simulatedDaemon.ts";
import { databaseWork, openSimulatedDatabase } from "./database.ts";

const nothing = () => null;
const subscription = { remove() {} };

export { databaseWork };
export const fetch = simulatedFetch;
export const isRunningInExpoGo = () => false;
export const PermissionStatus = {
  GRANTED: "granted",
  DENIED: "denied",
  UNDETERMINED: "undetermined",
};
export const randomUUID = () => crypto.randomUUID();
export const openDatabaseAsync = openSimulatedDatabase;

/** Which screen the router stand-in reports. */
export const route = { segments: ["(tabs)"] as string[], params: {} as Record<string, string> };
const router = { push() {}, navigate() {}, replace() {}, back() {}, setParams() {} };
export const useRouter = () => router;
export const useNavigation = () => router;
export const usePathname = () => "/";
export const useSegments = () => route.segments;
export const useGlobalSearchParams = () => route.params;
export const useLocalSearchParams = () => ({});
export const useRootNavigationState = () => ({ key: "root" });
export const useIsFocused = () => true;
export const useHeaderHeight = () => 96;
export const Link = nothing;
export const DarkTheme = { colors: {} };
export const DefaultTheme = { colors: {} };
export const ThemeProvider = ({ children }: any) => children;
export const Stack = Object.assign(({ children }: any) => children, {
  Screen: nothing,
  Toolbar: Object.assign(nothing, {
    Button: nothing,
    Menu: nothing,
    MenuAction: nothing,
  }),
});
export const NativeTabs = Object.assign(({ children }: any) => children, {
  Trigger: Object.assign(({ children }: any) => children, {
    Icon: nothing,
    Label: nothing,
    Badge: nothing,
  }),
});

export const useShareIntentContext = () => ({
  hasShareIntent: false,
  shareIntent: {},
  resetShareIntent() {},
});
export const ShareIntentProvider = ({ children }: any) => children;
export const SafeAreaView = (props: any) => createElement("RCTView", props);
export const useSafeAreaInsets = () => ({ top: 47, bottom: 34, left: 0, right: 0 });
export const GlassView = SafeAreaView;
export const isLiquidGlassAvailable = () => true;
export const SymbolView = (props: any) =>
  createElement("SymbolModule", { ...props, style: [{ height: props.size }, props.style] });
export const Svg = (props: any) => createElement("RNSVGSvgView", props);
export const Path = (props: any) => createElement("RNSVGPath", props);
export const G = (props: any) => createElement("RNSVGGroup", props);
export const Circle = (props: any) => createElement("RNSVGCircle", props);
export const Rect = (props: any) => createElement("RNSVGRect", props);
export const Line = (props: any) => createElement("RNSVGLine", props);
export const Polygon = (props: any) => createElement("RNSVGPolygon", props);
export const Polyline = (props: any) => createElement("RNSVGPolyline", props);
export const Ellipse = (props: any) => createElement("RNSVGEllipse", props);
export const Defs = nothing;
export const ClipPath = nothing;
export const Mask = nothing;
export const WebView = (props: any) => createElement("RNCWebView", props);

export const addListener = () => subscription;
export const setItems = async () => {};
export const initial = undefined;
export const addEventListener = () => subscription;
export const getLinkingURL = () => null;
export const getInitialURL = async () => null;
export const addNetworkStateListener = () => subscription;
export const getNetworkStateAsync = async () => ({ isConnected: true });

export const DEFAULT_ACTION_IDENTIFIER = "default";
export const AndroidImportance = { DEFAULT: 3 };
export const IosAuthorizationStatus = { AUTHORIZED: 2, PROVISIONAL: 3, EPHEMERAL: 4 };
export const setNotificationHandler = () => {};
export const getPermissionsAsync = async () => ({
  status: "denied",
  granted: false,
  canAskAgain: false,
});
export const addNotificationResponseReceivedListener = () => subscription;
export const addPushTokenListener = () => subscription;
export const getLastNotificationResponse = () => null;
export const clearLastNotificationResponse = () => {};

export const ImpactFeedbackStyle = { Light: "light" };
export const AndroidHaptics = {};
export const impactAsync = async () => {};
export const performAndroidHapticsAsync = async () => {};
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
export const getItemAsync = async () => "bench-token";
export const UploadType = {};
export const SaveFormat = {};
export const UIImagePickerPreferredAssetRepresentationMode = {};

/** Counts calls that rewrite a Home Screen widget. */
export const widgetWork = { updates: 0 };
export const createWidget = () => ({ updateSnapshot: () => void (widgetWork.updates += 1) });
export const createLiveActivity = () => ({ getInstances: () => [] });
export const HStack = nothing;
export const VStack = nothing;
export const Spacer = nothing;
export const ProgressView = nothing;
export const Text = nothing;
export const Image = nothing;

export const storage = new Map<string, string>();
export default {
  getItem: async (key: string) => storage.get(key) ?? null,
  setItem: async (key: string, value: string) => void storage.set(key, value),
};
