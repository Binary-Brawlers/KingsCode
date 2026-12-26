import { Stack } from "expo-router";
import { Platform, Pressable } from "react-native";

import { useBrowserColors } from "./browserRows.tsx";
import { SymbolView, type SymbolName } from "./SymbolView.tsx";

type HeaderActionProps = {
  placement?: "left" | "right";
  icon: SymbolName;
  accessibilityLabel: string;
  onPress: () => void;
  disabled?: boolean;
};

/** Android's native Stack.Toolbar silently drops buttons with SF Symbol strings. */
export function HeaderAction({ placement = "right", ...button }: HeaderActionProps) {
  const colors = useBrowserColors();
  if (Platform.OS === "ios") {
    return (
      <Stack.Toolbar placement={placement}>
        <Stack.Toolbar.Button {...button} />
      </Stack.Toolbar>
    );
  }

  const renderButton = () => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={button.accessibilityLabel}
      accessibilityState={{ disabled: button.disabled }}
      disabled={button.disabled}
      onPress={button.onPress}
      style={({ pressed }) => ({
        width: 48,
        height: 48,
        alignItems: "center",
        justifyContent: "center",
        opacity: button.disabled ? 0.4 : pressed ? 0.65 : 1,
      })}
    >
      <SymbolView name={button.icon} size={24} tintColor={colors.accent} />
    </Pressable>
  );
  return (
    <Stack.Screen
      options={
        placement === "left"
          ? { headerLeft: renderButton, headerBackVisible: false }
          : { headerRight: renderButton }
      }
    />
  );
}
