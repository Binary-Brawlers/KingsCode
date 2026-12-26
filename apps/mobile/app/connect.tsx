// Links this phone to a KingsCode Connect account and shows how each of its computers is reached.
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import {
  browserStyles,
  CapsuleButton,
  spacing,
  useBrowserColors,
  withAlpha,
} from "../src/browserRows.tsx";
import type { ConnectMachineStatus } from "../src/connect.ts";
import { HeaderAction } from "../src/HeaderAction.tsx";
import { useConnectState, useMobileEnvironments } from "../src/mobileEnvironments.tsx";

const ROUTE_LABELS: Record<ConnectMachineStatus["route"], string> = {
  direct: "Direct",
  relay: "Relay",
  pending: "Waiting for approval on this computer",
  offline: "Offline",
};

export default function ConnectScreen() {
  const router = useRouter();
  const colors = useBrowserColors();
  const { connect, environments, isLoading, storageError } = useMobileEnvironments();
  const state = useConnectState();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [link, setLink] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState("");
  const isBlocked = isLoading || storageError !== null;
  const shownError = error || storageError || state.error;

  async function run(action: () => Promise<void>) {
    if (isBusy) return;
    Keyboard.dismiss();
    setIsBusy(true);
    setError("");
    try {
      await action();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (failure) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError(failure instanceof Error ? failure.message : "Something went wrong. Try again.");
    } finally {
      setIsBusy(false);
    }
  }

  function submitLink() {
    void run(async () => {
      await connect.connect(link);
      // The link is a credential, so drop it from the screen once it is stored.
      setLink("");
    });
  }

  function confirmDisconnect() {
    Alert.alert(
      "Disconnect KingsCode Connect?",
      "Computers added by Connect will be removed from this phone. Computers you paired directly stay.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Disconnect",
          style: "destructive",
          onPress: () => void run(() => connect.disconnect()),
        },
      ],
    );
  }

  const disconnectButton = (
    <CapsuleButton
      title="Disconnect"
      prominent={false}
      disabled={isBlocked || isBusy}
      onPress={confirmDisconnect}
    />
  );

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={styles.content}
    >
      <HeaderAction
        placement="left"
        icon="xmark"
        accessibilityLabel="Close"
        onPress={() => router.back()}
      />
      {shownError && (
        <Text accessibilityRole="alert" style={[styles.note, { color: colors.danger }]}>
          {shownError}
        </Text>
      )}
      {state.status === "loading" ? (
        // An unreadable link can still be removed.
        state.error ? (
          disconnectButton
        ) : (
          !storageError && (
            <ActivityIndicator
              style={browserStyles.empty}
              accessibilityLabel="Loading KingsCode Connect"
            />
          )
        )
      ) : state.status === "unlinked" ? (
        <>
          <Text style={[styles.body, { color: colors.text }]}>
            Scan or paste your Connect link once to add every computer on your account. The phone
            connects directly when it can and uses the relay otherwise.
          </Text>
          <CapsuleButton
            title={scanning ? "Cancel scan" : "Scan Connect QR code"}
            prominent={false}
            disabled={isBusy || isBlocked}
            onPress={async () => {
              if (scanning) return setScanning(false);
              if (permission?.granted || (await requestPermission()).granted) setScanning(true);
              else setError("Allow camera access in Settings or paste the link below.");
            }}
          />
          {scanning && (
            <CameraView
              style={{ height: 280 }}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => {
                setScanning(false);
                setLink(data);
                setError("");
              }}
            />
          )}
          <TextInput
            accessibilityLabel="Connect link"
            placeholder="Paste Connect link"
            placeholderTextColor={withAlpha(colors.muted, 0.6)}
            value={link}
            onChangeText={(value) => {
              setLink(value);
              setError("");
            }}
            onSubmitEditing={() => {
              if (link.trim() && !isBlocked) submitLink();
            }}
            editable={!isBusy}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            returnKeyType="go"
            style={[styles.input, { color: colors.text, backgroundColor: colors.card }]}
          />
          <CapsuleButton
            title={isBusy ? "Connecting…" : "Connect"}
            icon="link"
            isLoading={isBusy}
            disabled={isBlocked || !link.trim()}
            onPress={submitLink}
          />
          <Text style={[styles.note, { color: colors.muted }]}>
            The link gives access to your computers. It is kept in this phone’s secure storage.
          </Text>
        </>
      ) : (
        <>
          <Text accessibilityLiveRegion="polite" style={[styles.note, { color: colors.muted }]}>
            {state.lastSyncedAtMs === undefined
              ? "Not synced yet"
              : `Last synced at ${new Date(state.lastSyncedAtMs).toLocaleTimeString()}`}
          </Text>
          {state.machines.length === 0 && state.lastSyncedAtMs !== undefined && (
            <Text style={[browserStyles.empty, { color: colors.muted }]}>
              No computers on this account yet.
            </Text>
          )}
          {state.machines.map((machine) => {
            const saved = environments.find(({ id }) => id === machine.environmentId);
            const isPairedDirectly = saved !== undefined && !saved.connect;
            return (
              <View
                key={machine.environmentId}
                style={[styles.machine, { backgroundColor: colors.card }]}
              >
                <Text style={[styles.machineTitle, { color: colors.text }]}>
                  {machine.label.trim() || "Computer"}
                </Text>
                <Text style={{ color: machine.online ? colors.online : colors.muted }}>
                  {machine.online ? "Online" : "Offline"} · {ROUTE_LABELS[machine.route]}
                </Text>
                <Text style={{ color: colors.muted }}>{machine.kind}</Text>
                {isPairedDirectly && (
                  <Text style={{ color: colors.muted }}>
                    Paired directly, so this phone uses that pairing.
                  </Text>
                )}
              </View>
            );
          })}
          <CapsuleButton
            title="Sync now"
            isLoading={state.isSyncing}
            disabled={isBlocked || isBusy}
            onPress={() => void connect.sync()}
          />
          {disconnectButton}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.lg, padding: spacing.lg, paddingBottom: spacing.xxl },
  body: { fontSize: 16, lineHeight: 22 },
  note: { fontSize: 13, lineHeight: 18, paddingHorizontal: spacing.xs },
  input: {
    minHeight: 52,
    borderRadius: 18,
    borderCurve: "continuous",
    paddingHorizontal: spacing.lg,
    fontSize: 16,
  },
  machine: { gap: spacing.xs, borderRadius: 18, borderCurve: "continuous", padding: spacing.lg },
  machineTitle: { fontSize: 17, fontWeight: "600" },
});
