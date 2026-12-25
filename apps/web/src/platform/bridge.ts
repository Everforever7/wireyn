import { normalizeServerUrl } from "../logic/format.ts";
import type { ClientScope } from "@wireyn/client";

export type StoredConnection = {
  baseUrl: string;
  token: string;
  clientId: string;
  clientName: string;
  scopes: ClientScope[];
  mode: "live" | "demo";
  remember: boolean;
};

/**
 * Thin platform abstraction so a future Tauri 2 desktop shell can wrap apps/web
 * and attach native credential storage, tray, autostart, and folder pickers.
 */
export interface PlatformBridge {
  readonly kind: "web" | "tauri";
  defaultServerUrl(): string;
  loadConnection(): StoredConnection | null;
  saveConnection(conn: StoredConnection): void;
  clearConnection(): void;
}

// Keep browser credentials on the hosting instance, including QR and saved logins.
export function connectionUrl(bridge: Pick<PlatformBridge, "kind" | "defaultServerUrl">, raw: string): string {
  const base = normalizeServerUrl(raw);
  if (!base) throw new Error("请输入服务端地址");
  if (bridge.kind === "web" && base !== bridge.defaultServerUrl()) {
    throw new Error("服务地址与当前网页不一致，请打开对应的 Wireyn 网页后再配对。");
  }
  return base;
}

const CONNECTION_KEY = "wireyn.connection.v2";

function parseConnection(raw: string | null): StoredConnection | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredConnection>;
    if (!parsed || typeof parsed.baseUrl !== "string" || typeof parsed.mode !== "string") {
      return null;
    }
    if (parsed.mode !== "live" && parsed.mode !== "demo") return null;
    if (parsed.mode === "live" && !parsed.token) return null;
    return {
      baseUrl: parsed.baseUrl,
      token: typeof parsed.token === "string" ? parsed.token : "",
      clientId: typeof parsed.clientId === "string" ? parsed.clientId : "",
      clientName: typeof parsed.clientName === "string" ? parsed.clientName : "Web 客户端",
      scopes: Array.isArray(parsed.scopes) ? (parsed.scopes as ClientScope[]) : [],
      mode: parsed.mode,
      remember: Boolean(parsed.remember),
    };
  } catch {
    return null;
  }
}

export function credentialStorage(conn: StoredConnection): "memory" | "session" | "local" {
  if (conn.mode !== "live" || !conn.remember) return "memory";
  return conn.scopes.includes("clients:manage") || conn.scopes.includes("devices:manage")
    ? "session" : "local";
}

export const webPlatformBridge: PlatformBridge = {
  kind: "web",

  defaultServerUrl(): string {
    if (typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)) {
      return window.location.origin;
    }
    return "http://127.0.0.1:8787";
  },

  loadConnection(): StoredConnection | null {
    try {
      // Discard pre-validation credentials, which may include an owner token.
      sessionStorage.removeItem("wireyn.connection.v1");
      localStorage.removeItem("wireyn.connection.v1");
      const fromSession = parseConnection(sessionStorage.getItem(CONNECTION_KEY));
      if (fromSession) return fromSession;
      return parseConnection(localStorage.getItem(CONNECTION_KEY));
    } catch {
      return null;
    }
  },

  saveConnection(conn: StoredConnection): void {
    this.clearConnection();
    const policy = credentialStorage(conn);
    if (policy === "memory") return;
    try {
      const storage = policy === "session" ? sessionStorage : localStorage;
      storage.setItem(CONNECTION_KEY, JSON.stringify(conn));
    } catch {
      // The current page can still use the in-memory connection.
    }
  },

  clearConnection(): void {
    try {
      sessionStorage.removeItem(CONNECTION_KEY);
      localStorage.removeItem(CONNECTION_KEY);
    } catch {
      // Ignore storage errors.
    }
  },
};

export function getPlatformBridge(): PlatformBridge {
  return webPlatformBridge;
}
