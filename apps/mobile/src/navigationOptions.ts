import type { NativeStackNavigationOptions } from "expo-router/native-stack";
import { Platform } from "react-native";

const sharedOptions: NativeStackNavigationOptions = {
  headerBackButtonDisplayMode: "minimal",
  headerShadowVisible: false,
  headerTransparent: false,
};

// Only iOS scroll views adjust their content under a transparent native header.
// On Android the navigator must reserve the full height of the status bar and toolbar.
export const glassHeaderOptions: NativeStackNavigationOptions =
  Platform.OS === "ios"
    ? { ...sharedOptions, headerTransparent: true, scrollEdgeEffects: { top: "soft" } }
    : sharedOptions;

export const largeTitleHeaderOptions: NativeStackNavigationOptions = {
  ...glassHeaderOptions,
  headerLargeTitleEnabled: Platform.OS === "ios",
  headerLargeTitleShadowVisible: false,
};

/** Detail screens with composers, terminals or web views always sit below the bar. */
export function solidHeaderOptions(backgroundColor: string): NativeStackNavigationOptions {
  return { ...sharedOptions, headerStyle: { backgroundColor } };
}
