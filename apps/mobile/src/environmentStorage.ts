// Stores the metadata index separately from each Keychain or Keystore credential.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { parseConnectLink, type ConnectLink } from "@kingscode/client/connect";
import * as SecureStore from "expo-secure-store";
import {
  deserializeEnvironments,
  getCredentialKey,
  serializeEnvironments,
  type SavedEnvironment,
} from "./savedEnvironments.ts";

const INDEX_KEY = "kingscode.environments.v1";
const CONNECT_LINK_KEY = "kingscode.connect.link.v1";
const secureOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

/** Loads the metadata index. Throws if the stored data cannot be read or decoded. */
export async function loadEnvironments() {
  return deserializeEnvironments(await AsyncStorage.getItem(INDEX_KEY));
}

/** Reads a paired bearer. Returns null when the device has no credential for the machine. */
export function readCredential(id: string) {
  return SecureStore.getItemAsync(getCredentialKey(id), secureOptions);
}

/** Reads the Connect link. Its token and key stay in the Keychain or Keystore. */
export async function loadConnectLink(): Promise<ConnectLink | null> {
  const stored = await SecureStore.getItemAsync(CONNECT_LINK_KEY, secureOptions);
  return stored === null ? null : parseConnectLink(stored);
}

/** Saves the Connect link, or deletes it when given null. */
export function storeConnectLink(link: ConnectLink | null): Promise<void> {
  return link === null
    ? SecureStore.deleteItemAsync(CONNECT_LINK_KEY, secureOptions)
    : SecureStore.setItemAsync(CONNECT_LINK_KEY, JSON.stringify(link), secureOptions);
}

/** Writes or deletes the secret first and restores it if the index update fails. */
export async function updateEnvironmentStorage(
  id: string,
  credential: string | null,
  environments: readonly SavedEnvironment[],
) {
  const serialized = serializeEnvironments(environments);
  const key = getCredentialKey(id);
  const previous = await readCredential(id);
  const writeCredential = (value: string | null) =>
    value === null
      ? SecureStore.deleteItemAsync(key, secureOptions)
      : SecureStore.setItemAsync(key, value, secureOptions);
  await writeCredential(credential);
  try {
    await AsyncStorage.setItem(INDEX_KEY, serialized);
  } catch (error) {
    await writeCredential(previous);
    throw error;
  }
}
