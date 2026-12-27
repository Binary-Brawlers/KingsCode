// Links this phone to a KingsCode Connect account and shows how each of its computers is reached.
import {
  createConnectCloud,
  type CloudGithubStart,
  type CloudSignIn,
} from "@kingscode/client/connectCloud";
import { requestConnectKey, type ConnectRequest } from "@kingscode/client/connectPairing";
import { CameraView, useCameraPermissions } from "expo-camera";
import Constants from "expo-constants";
import { getRandomBytes } from "expo-crypto";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Linking,
  Platform,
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

const PAIRING_LABELS: Record<ConnectRequest["progress"], string> = {
  connecting: "Connecting…",
  waiting: "Approve this phone on that computer if the codes match.",
  accepted: "Approved on this computer. Confirm the codes matched to finish.",
  declined: "Declined on this computer.",
  offline: "Offline",
  failed: "Could not reach this computer.",
};

type CloudStep =
  | { readonly kind: "choose" }
  | { readonly kind: "github"; readonly start: CloudGithubStart }
  | { readonly kind: "email" }
  | { readonly kind: "emailCode"; readonly requestId: string; readonly email: string }
  | { readonly kind: "twoFactor"; readonly challengeId: string }
  | { readonly kind: "pairing" };

function defaultDeviceLabel(): string {
  const name = Constants.deviceName?.trim();
  if (name && name.length <= 100) return name;
  return Platform.OS === "ios" ? "iPhone" : "Android";
}

export default function ConnectScreen() {
  const router = useRouter();
  const colors = useBrowserColors();
  const { connect, environments, isLoading, storageError } = useMobileEnvironments();
  const state = useConnectState();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [showManualLink, setShowManualLink] = useState(false);
  const [link, setLink] = useState("");
  const [step, setStep] = useState<CloudStep>({ kind: "choose" });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [pairingRequests, setPairingRequests] = useState<readonly ConnectRequest[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState("");
  const pairingRef = useRef<ReturnType<typeof requestConnectKey> | null>(null);
  // Changes when the flow is cancelled or the screen closes, so a late answer is ignored.
  const joinAttempt = useRef(0);
  const cloud = useMemo(() => createConnectCloud({ deviceLabel: defaultDeviceLabel() }), []);
  const isBlocked = isLoading || storageError !== null;
  const shownError = error || storageError || state.error;

  useEffect(() => {
    return () => {
      joinAttempt.current += 1;
      pairingRef.current?.cancel();
      pairingRef.current = null;
    };
  }, []);

  function resetCloudFlow() {
    joinAttempt.current += 1;
    pairingRef.current?.cancel();
    pairingRef.current = null;
    setPairingRequests([]);
    setCode("");
    setError("");
    setStep({ kind: "choose" });
  }

  async function finishCloudSignIn(session: string, attempt: number) {
    // Even a cancelled attempt gets here, because joining is what ends the Cloud session.
    const joined = await cloud.join(session, getRandomBytes);
    if (attempt !== joinAttempt.current) return;
    pairingRef.current?.cancel();
    pairingRef.current = requestConnectKey(joined, getRandomBytes, setPairingRequests);
    setCode("");
    setStep({ kind: "pairing" });
  }

  async function handleSignInAnswer(answer: CloudSignIn, attempt: number) {
    if (answer.status === "signedIn") {
      await finishCloudSignIn(answer.session, attempt);
    } else if (answer.status === "twoFactor") {
      setCode("");
      setStep({ kind: "twoFactor", challengeId: answer.challengeId });
    }
  }

  // Poll GitHub device sign-in while waiting for the user to approve it in the browser.
  useEffect(() => {
    if (step.kind !== "github") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (start: CloudGithubStart) => {
      timer = setTimeout(() => {
        void cloud
          .pollGithub(start)
          .then(async (answer) => {
            if (cancelled) return;
            if (answer.status === "pending") {
              poll({ ...start, intervalSeconds: answer.intervalSeconds });
              return;
            }
            setIsBusy(true);
            try {
              await handleSignInAnswer(answer, joinAttempt.current);
              void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            } catch (failure) {
              if (!cancelled) {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
                setError(
                  failure instanceof Error ? failure.message : "Something went wrong. Try again.",
                );
                setStep({ kind: "choose" });
              }
            } finally {
              if (!cancelled) setIsBusy(false);
            }
          })
          .catch((failure: unknown) => {
            if (cancelled) return;
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
            setError(failure instanceof Error ? failure.message : "Sign-in failed. Try again.");
            setStep({ kind: "choose" });
          });
      }, start.intervalSeconds * 1000);
    };
    poll(step.start);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [cloud, step]);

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

  function startGithub() {
    void run(async () => {
      const started = await cloud.startGithub();
      setStep({ kind: "github", start: started });
      void Linking.openURL(started.verificationUri).catch(() => {});
    });
  }

  function submitEmail() {
    void run(async () => {
      const trimmed = email.trim();
      const requestId = await cloud.startEmail(trimmed);
      setCode("");
      setStep({ kind: "emailCode", requestId, email: trimmed });
    });
  }

  function submitCode() {
    if (step.kind === "emailCode") {
      const { requestId } = step;
      void run(async () => {
        const attempt = joinAttempt.current;
        await handleSignInAnswer(await cloud.verifyEmail(requestId, code), attempt);
      });
    } else if (step.kind === "twoFactor") {
      const { challengeId } = step;
      void run(async () => {
        const attempt = joinAttempt.current;
        await handleSignInAnswer(await cloud.verifyTwoFactor(challengeId, code), attempt);
      });
    }
  }

  function confirmPairedMachine(environmentId: string) {
    void run(async () => {
      const session = pairingRef.current;
      if (!session) return;
      // Kept until connected, so a failed connection can be retried without a new approval.
      await connect.connect(session.confirm(environmentId));
      pairingRef.current = null;
      setPairingRequests([]);
      setStep({ kind: "choose" });
    });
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
        step.kind === "github" ? (
          <>
            <Text style={[styles.body, { color: colors.text }]}>
              Enter this code on GitHub to sign in to KingsCode Cloud:
            </Text>
            <View style={[styles.codeBox, { backgroundColor: colors.card }]}>
              <Text selectable style={[styles.codeText, { color: colors.text }]}>
                {step.start.userCode}
              </Text>
            </View>
            <Text style={[styles.note, { color: colors.muted }]}>Waiting for GitHub approval…</Text>
            <CapsuleButton
              title="Open GitHub"
              disabled={isBusy}
              onPress={() => void Linking.openURL(step.start.verificationUri).catch(() => {})}
            />
            <CapsuleButton
              title="Cancel"
              prominent={false}
              disabled={isBusy}
              onPress={resetCloudFlow}
            />
          </>
        ) : step.kind === "email" ? (
          <>
            <Text style={[styles.body, { color: colors.text }]}>
              Enter your KingsCode Cloud email address and we’ll send a sign-in code.
            </Text>
            <TextInput
              accessibilityLabel="Email address"
              placeholder="you@example.com"
              placeholderTextColor={withAlpha(colors.muted, 0.6)}
              value={email}
              onChangeText={(value) => {
                setEmail(value);
                setError("");
              }}
              onSubmitEditing={() => {
                if (email.trim().includes("@") && !isBlocked) submitEmail();
              }}
              editable={!isBusy}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              returnKeyType="send"
              style={[styles.input, { color: colors.text, backgroundColor: colors.card }]}
            />
            <CapsuleButton
              title={isBusy ? "Sending…" : "Send sign-in code"}
              isLoading={isBusy}
              disabled={isBlocked || !email.trim().includes("@")}
              onPress={submitEmail}
            />
            <CapsuleButton
              title="Cancel"
              prominent={false}
              disabled={isBusy}
              onPress={resetCloudFlow}
            />
          </>
        ) : step.kind === "emailCode" || step.kind === "twoFactor" ? (
          <>
            <Text style={[styles.body, { color: colors.text }]}>
              {step.kind === "emailCode"
                ? `Enter the sign-in code sent to ${step.email}.`
                : "Enter the 6-digit code from your authenticator app."}
            </Text>
            <TextInput
              accessibilityLabel={step.kind === "emailCode" ? "Sign-in code" : "Authenticator code"}
              placeholder="123456"
              placeholderTextColor={withAlpha(colors.muted, 0.6)}
              value={code}
              onChangeText={(value) => {
                setCode(value);
                setError("");
              }}
              onSubmitEditing={() => {
                if (code.trim() && !isBlocked) submitCode();
              }}
              editable={!isBusy}
              keyboardType="number-pad"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="one-time-code"
              returnKeyType="go"
              style={[styles.input, { color: colors.text, backgroundColor: colors.card }]}
            />
            <CapsuleButton
              title={isBusy ? "Checking…" : "Continue"}
              isLoading={isBusy}
              disabled={isBlocked || !code.trim()}
              onPress={submitCode}
            />
            <CapsuleButton
              title="Cancel"
              prominent={false}
              disabled={isBusy}
              onPress={resetCloudFlow}
            />
          </>
        ) : step.kind === "pairing" ? (
          <>
            <Text style={[styles.body, { color: colors.text }]}>
              Approve this phone on one of your computers, then confirm the matching code here.
            </Text>
            {pairingRequests.map((request) => (
              <View
                key={request.environmentId}
                style={[styles.machine, { backgroundColor: colors.card }]}
              >
                <Text style={[styles.machineTitle, { color: colors.text }]}>
                  {request.label.trim() || "Computer"}
                </Text>
                {request.code && (
                  <Text selectable style={[styles.codeText, { color: colors.text }]}>
                    {request.code}
                  </Text>
                )}
                <Text style={{ color: colors.muted }}>{PAIRING_LABELS[request.progress]}</Text>
                {request.progress === "accepted" && (
                  <CapsuleButton
                    title="Codes match"
                    isLoading={isBusy}
                    disabled={isBlocked || isBusy}
                    onPress={() => confirmPairedMachine(request.environmentId)}
                  />
                )}
              </View>
            ))}
            <CapsuleButton
              title="Cancel"
              prominent={false}
              disabled={isBusy}
              onPress={resetCloudFlow}
            />
          </>
        ) : (
          <>
            <Text style={[styles.body, { color: colors.text }]}>
              Sign in with KingsCode Cloud to add every computer on your account. Traffic stays
              end-to-end encrypted, and your phone connects directly when it can.
            </Text>
            <CapsuleButton
              title="Sign in with GitHub"
              isLoading={isBusy}
              disabled={isBlocked || isBusy}
              onPress={startGithub}
            />
            <CapsuleButton
              title="Sign in with email"
              prominent={false}
              disabled={isBlocked || isBusy}
              onPress={() => {
                setError("");
                setStep({ kind: "email" });
              }}
            />
            <CapsuleButton
              title={showManualLink ? "Hide Connect link options" : "Use a Connect link or QR code"}
              prominent={false}
              disabled={isBlocked || isBusy}
              onPress={() => setShowManualLink((open) => !open)}
            />
            {showManualLink && (
              <>
                <Text style={[styles.note, { color: colors.muted }]}>
                  For a self-hosted relay or manual invite, scan or paste your Connect link below.
                </Text>
                <CapsuleButton
                  title={scanning ? "Cancel scan" : "Scan Connect QR code"}
                  prominent={false}
                  disabled={isBusy || isBlocked}
                  onPress={async () => {
                    if (scanning) return setScanning(false);
                    if (permission?.granted || (await requestPermission()).granted)
                      setScanning(true);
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
                  The link gives access to your computers. It is kept in this phone’s secure
                  storage.
                </Text>
              </>
            )}
          </>
        )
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
  codeBox: {
    alignItems: "center",
    borderRadius: 18,
    borderCurve: "continuous",
    paddingVertical: spacing.lg,
    paddingHorizontal: spacing.lg,
  },
  codeText: {
    fontSize: 28,
    fontWeight: "700",
    letterSpacing: 3,
    fontVariant: ["tabular-nums"],
  },
  machine: { gap: spacing.xs, borderRadius: 18, borderCurve: "continuous", padding: spacing.lg },
  machineTitle: { fontSize: 17, fontWeight: "600" },
});
