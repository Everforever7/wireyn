import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ClientScope } from "@wireyn/client";

const CREDENTIAL_KEY = "wireyn.client.credentials.v1";

export type StoredCredentials = {
  baseUrl: string;
  clientId: string;
  clientName: string;
  scopes: ClientScope[];
  token: string;
  demoMode: boolean;
};

export async function loadCredentials(): Promise<StoredCredentials | null> {
  try {
    const raw =
      Platform.OS === "web"
        ? await AsyncStorage.getItem(CREDENTIAL_KEY)
        : await SecureStore.getItemAsync(CREDENTIAL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredCredentials>;
    if (Platform.OS === "web" && !parsed.demoMode) {
      await AsyncStorage.removeItem(CREDENTIAL_KEY);
      return null;
    }
    if (!parsed.baseUrl || !parsed.clientId || !Array.isArray(parsed.scopes)) {
      return null;
    }
    if (!parsed.demoMode && !parsed.token) {
      return null;
    }
    return {
      baseUrl: parsed.baseUrl,
      clientId: parsed.clientId,
      clientName: parsed.clientName ?? "Mobile",
      scopes: parsed.scopes as ClientScope[],
      token: parsed.token ?? "",
      demoMode: Boolean(parsed.demoMode),
    };
  } catch {
    if (Platform.OS === "web") {
      await AsyncStorage.removeItem(CREDENTIAL_KEY).catch(() => {});
    }
    return null;
  }
}

export async function saveCredentials(creds: StoredCredentials): Promise<void> {
  if (Platform.OS === "web") {
    if (creds.demoMode) {
      await AsyncStorage.setItem(
        CREDENTIAL_KEY,
        JSON.stringify({ ...creds, token: "" }),
      );
    } else {
      await AsyncStorage.removeItem(CREDENTIAL_KEY);
    }
    return;
  }
  const serialized = JSON.stringify(creds);
  await SecureStore.setItemAsync(CREDENTIAL_KEY, serialized, {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

export async function clearCredentials(): Promise<void> {
  if (Platform.OS === "web") {
    await AsyncStorage.removeItem(CREDENTIAL_KEY);
  } else {
    await SecureStore.deleteItemAsync(CREDENTIAL_KEY);
  }
}
