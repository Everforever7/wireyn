import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  WireynApiError,
  createClient,
  createMockFixtures,
  mergeByVersion,
  type ActivityAction,
  type ActivityDetail,
  type ActivitySummary,
  type ClientCredential,
  type ClientPairingCode,
  type ClientScope,
  type Device,
  type DeviceThreadsResponse,
  type ExternalThreadDetail,
  type Identity,
  type Message,
  type ModelConfigResponse,
  type ModelsResponse,
  type ProbeModelsRequest,
  type ProbeModelsResponse,
  type ResumeThreadRequest,
  type Session,
  type SessionMode,
  type UpdateModelConfigRequest,
  type WireynClient,
  type WireynEvent,
} from "@wireyn/client";
import {
  getPlatformBridge,
  connectionUrl,
  type StoredConnection,
} from "../platform/bridge.ts";
import {
  randomRequestId,
} from "../logic/format.ts";
import { Submissions } from "../logic/submissions.ts";
import { MessageSync, mergeMessages } from "../logic/messageSync.ts";

// Full polls run every 30 seconds. A missed poll must not leave a green badge indefinitely.
const DEVICE_TTL = 45_000;

export type ActiveView = "chat" | "activities" | "threads" | "settings";

type StreamingSlot = {
  messageId: string;
  controller: AbortController;
};

type WireynContextValue = {
  connection: StoredConnection | null;
  isDemo: boolean;
  identity: Identity | null;
  models: ModelsResponse | null;
  modelConfig: ModelConfigResponse | null;
  devices: Device[];
  devicesFresh: boolean;
  devicesSyncedAt: number | null;
  clients: ClientCredential[];
  sessions: Session[];
  activeSessionId: string;
  activeSession: Session | null;
  messagesBySession: Record<string, Message[]>;
  draftsBySession: Record<string, string>;
  streamingBySession: Record<string, StreamingSlot | undefined>;
  activities: ActivitySummary[];
  lastSyncAt: number | null;
  errorBanner: string | null;
  noticeBanner: string | null;
  authExpiredNotice: string | null;
  pendingModelError: {
    requested: string;
    available: string[];
    sessionId: string;
    text: string;
  } | null;
  clearError: () => void;
  clearNotice: () => void;
  clearModelError: () => void;
  hasScope: (scope: ClientScope) => boolean;
  defaultServerUrl: () => string;
  connectWithPairing: (params: {
    baseUrl: string;
    code: string;
    name: string;
    remember: boolean;
  }) => Promise<void>;
  connectWithToken: (params: {
    baseUrl: string;
    token: string;
    name?: string;
    remember: boolean;
  }) => Promise<void>;
  startDemoMode: () => void;
  logout: (reason?: string) => void;
  refreshAll: () => Promise<void>;
  refreshDevices: () => Promise<void>;
  refreshClients: () => Promise<void>;
  refreshModelConfig: () => Promise<void>;
  saveModelConfig: (input: UpdateModelConfigRequest) => Promise<ModelConfigResponse>;
  probeModelConfig: (input: ProbeModelsRequest) => Promise<ProbeModelsResponse>;
  refreshActivities: () => Promise<ActivitySummary[]>;
  selectSession: (id: string) => Promise<void>;
  createSession: (mode: SessionMode, title?: string) => Promise<Session>;
  renameSession: (id: string, title: string) => Promise<void>;
  archiveSession: (id: string, archived: boolean) => Promise<void>;
  setSessionModel: (id: string, model: string | null) => Promise<void>;
  clearSession: (id: string) => Promise<void>;
  deleteSession: (id: string, abortActive?: boolean) => Promise<void>;
  setDraft: (sessionId: string, text: string) => void;
  sendMessage: (sessionId: string, text: string, model?: string) => Promise<boolean>;
  abortStreaming: (sessionId: string) => Promise<void>;
  loadActivityDetail: (id: string) => Promise<ActivityDetail>;
  loadTaskEvents: (taskId: string, after: number) => Promise<{
    events: { seq: number; event: WireynEvent }[];
    cursor: number;
    nextAfter: number;
  }>;
  performActivityAction: (id: string, action: ActivityAction) => Promise<ActivityDetail>;
  loadDeviceThreads: (
    deviceId: string,
    params?: { cwd?: string; q?: string; refresh?: boolean },
  ) => Promise<DeviceThreadsResponse>;
  loadDeviceThreadDetail: (
    deviceId: string,
    threadId: string,
  ) => Promise<ExternalThreadDetail>;
  resumeDeviceThread: (
    deviceId: string,
    threadId: string,
    input: ResumeThreadRequest,
  ) => Promise<ActivityDetail>;
  updateIdentity: (patch: { name?: string; persona?: string }) => Promise<Identity>;
  setDefaultModel: (model: string) => Promise<void>;
  issueNodePairingCode: () => Promise<{ code: string }>;
  revokeNode: (deviceId: string) => Promise<void>;
  issueClientPairingCode: (scopes?: ClientScope[]) => Promise<ClientPairingCode>;
  revokeClient: (clientId: string) => Promise<void>;
};

const WireynContext = createContext<WireynContextValue | null>(null);

const ALL_SCOPES: ClientScope[] = [
  "chat",
  "activity",
  "approve",
  "devices:read",
  "devices:manage",
  "clients:manage",
];

function formatError(err: unknown): string {
  if (err instanceof WireynApiError) {
    return err.message || `请求失败 (${err.status})`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

async function verifiedConnection(baseUrl: string, token: string, remember: boolean, signal?: AbortSignal): Promise<StoredConnection> {
  const client = createClient(baseUrl, token, {
    fetch: (url, init) => fetch(url, { ...init, signal }),
  });
  const me = await client.currentClient();
  if (me.kind !== "client" || !me.client_id || !Array.isArray(me.scopes)) {
    throw new Error("仅允许使用可撤销的客户端令牌");
  }
  return { mode: "live", baseUrl, token, remember, clientId: me.client_id, clientName: me.name, scopes: me.scopes };
}

type ConnectionState = {
  connection: StoredConnection | null;
  reason?: string;
  generation: number;
};

export function WireynProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<ConnectionState | null>(null);
  const bridge = useMemo(() => getPlatformBridge(), []);

  useEffect(() => {
    const saved = bridge.loadConnection();
    if (!saved || saved.mode !== "live") {
      setState({ connection: null, generation: 0 });
      return;
    }
    let base: string;
    try {
      base = connectionUrl(bridge, saved.baseUrl);
    } catch {
      bridge.clearConnection();
      setState({ connection: null, generation: 0, reason: "已保存的服务地址与当前网页不一致，请重新配对。" });
      return;
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort("timeout"), 15000);
    void verifiedConnection(base, saved.token, true, controller.signal)
      .then((connection) => {
        if (controller.signal.aborted) return;
        bridge.saveConnection(connection);
        setState({ connection, generation: 0 });
      })
      .catch((err) => {
        if (controller.signal.reason === "unmounted") return;
        const invalid = err instanceof WireynApiError && [401, 403].includes(err.status);
        if (invalid) bridge.clearConnection();
        setState({ connection: null, generation: 0, reason: invalid
          ? "客户端凭据失效，请重新配对。" : "暂时无法验证已保存的客户端，请恢复连接后刷新页面。" });
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort("unmounted");
    };
  }, [bridge]);

  const changeConnection = useCallback((connection: StoredConnection | null, reason?: string) => {
    if (connection) bridge.saveConnection(connection);
    else bridge.clearConnection();
    setState((previous) => ({ connection, reason, generation: (previous?.generation ?? 0) + 1 }));
  }, [bridge]);

  if (!state) return <div role="status">正在验证客户端…</div>;
  // A connection owns the entire component tree, including pending UI callbacks.
  return (
    <ConnectionProvider key={state.generation} connection={state.connection}
      authExpiredNotice={state.reason ?? null} changeConnection={changeConnection}>
      {children}
    </ConnectionProvider>
  );
}

function ConnectionProvider({ connection, authExpiredNotice, changeConnection, children }: {
  connection: StoredConnection | null;
  authExpiredNotice: string | null;
  changeConnection: (next: StoredConnection | null, reason?: string) => void;
  children: React.ReactNode;
}) {
  const bridge = useMemo(() => getPlatformBridge(), []);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [modelConfig, setModelConfig] = useState<ModelConfigResponse | null>(null);
  const deviceRequest = useRef(0);
  const [devicesFresh, setDevicesFresh] = useState(false);
  const [devicesSyncedAt, setDevicesSyncedAt] = useState<number | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [clients, setClients] = useState<ClientCredential[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [messagesBySession, setMessagesBySession] = useState<Record<string, Message[]>>({});
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [streamingBySession, setStreamingBySession] = useState<
    Record<string, StreamingSlot | undefined>
  >({});
  const [activities, setActivities] = useState<ActivitySummary[]>([]);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);
  const [pendingModelError, setPendingModelError] = useState<
    WireynContextValue["pendingModelError"]
  >(null);

  const clientRef = useRef<WireynClient | null>(null);
  const submissions = useMemo(() => new Submissions(), []);
  const metadataRevision = useRef(0);
  const sessionPoll = useRef<WireynClient | null>(null);
  const activitySnapshot = useRef<ActivitySummary[]>([]);
  const msgSyncRef = useRef(new MessageSync());
  const activityCursorRef = useRef(0);
  const streamingRef = useRef<Record<string, StreamingSlot | undefined>>({});
  const activeSessionRef = useRef("");
  const sessionsRef = useRef<Session[]>([]);
  const demoFixturesRef = useRef<ReturnType<typeof createMockFixtures> | null>(null);

  activeSessionRef.current = activeSessionId;
  sessionsRef.current = sessions;
  streamingRef.current = streamingBySession;

  const isDemo = connection?.mode === "demo";

  const logout = useCallback((reason?: string) => {
    if (!clientRef.current && connection?.mode === "live") return;
    clientRef.current = null;
    changeConnection(null, reason);
  }, [changeConnection, connection]);

  const handleApiError = useCallback(
    (err: unknown, silent = false): boolean => {
      if (err instanceof WireynApiError && err.status === 401) {
        logout("登录凭据已失效或被撤销，请重新配对登录。");
        return true;
      }
      if (!silent) {
        setErrorBanner(formatError(err));
      }
      return false;
    },
    [logout],
  );

  const hasScope = useCallback(
    (scope: ClientScope) => {
      if (!connection) return false;
      if (connection.mode === "demo") return true;
      return connection.scopes.includes(scope);
    },
    [connection],
  );

  const applyDemoFixtures = useCallback(() => {
    const fx = createMockFixtures();
    demoFixturesRef.current = fx;
    setIdentity(fx.identity);
    setModels(fx.models);
    setDevices(fx.devices);
    setDevicesFresh(true);
    setClients([
      {
        client_id: "c-demo-web",
        name: "当前浏览器（演示）",
        scopes: ALL_SCOPES,
        revoked: false,
        last_seen: Math.floor(Date.now() / 1000),
        created_at: Math.floor(Date.now() / 1000) - 3600,
      },
    ]);
    setSessions(fx.sessions);
    const main = fx.sessions.find((s) => s.is_main) ?? fx.sessions[0];
    if (main) {
      setActiveSessionId(main.id);
      setMessagesBySession({ [main.id]: fx.messages.messages });
    }
    activitySnapshot.current = fx.activities.activities;
    setActivities(fx.activities.activities);
    setLastSyncAt(Math.floor(Date.now() / 1000));
  }, []);

  const mergeIncomingMessages = useCallback((sessionId: string, incoming: Message[]) => {
    if (!incoming.length || !sessionsRef.current.some((s) => s.id === sessionId)) return;
    setMessagesBySession((prev) => {
      const current = prev[sessionId] ?? [];
      const cleared =
        sessionsRef.current.find((s) => s.id === sessionId)?.cleared_before_seq ?? 0;
      const merged = mergeMessages(current, incoming, cleared);
      if (merged === current) return prev;
      return { ...prev, [sessionId]: merged };
    });
  }, []);

  const pullSessionMessages = useCallback(
    async (sessionId: string, silent = false) => {
      if (!sessionId) return;
      if (connection?.mode === "demo") return;
      const client = clientRef.current;
      if (!client) return;
      try {
        await msgSyncRef.current.pull(client, sessionId, (msgs) => {
          mergeIncomingMessages(sessionId, msgs);
        });
        setLastSyncAt(Math.floor(Date.now() / 1000));
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        handleApiError(err, silent);
      }
    },
    [connection?.mode, handleApiError, mergeIncomingMessages],
  );

  const refreshActivities = useCallback(async (): Promise<ActivitySummary[]> => {
    if (connection?.mode === "demo") {
      return activitySnapshot.current;
    }
    const client = clientRef.current;
    if (!client || !hasScope("activity")) return [];
    try {
      const page = await client.activities({
        after_change: activityCursorRef.current,
        include_deleted: true,
        include_legacy: true,
      });
      if (client !== clientRef.current || page.latest_change_seq < activityCursorRef.current) {
        return activitySnapshot.current;
      }
      activityCursorRef.current = page.latest_change_seq;
      activitySnapshot.current = mergeByVersion(activitySnapshot.current, page.activities)
        .filter((item) => item.deleted_at === null);
      setActivities(activitySnapshot.current);
      setLastSyncAt(Math.floor(Date.now() / 1000));
      return activitySnapshot.current;
    } catch (err) {
      handleApiError(err, true);
      return [];
    }
  }, [connection?.mode, handleApiError, hasScope]);

  const refreshDevices = useCallback(async () => {
    if (connection?.mode === "demo") return;
    const client = clientRef.current;
    if (!client || !hasScope("devices:read")) return;
    const request = ++deviceRequest.current;
    const started = Date.now();
    try {
      const list = await client.devices();
      if (request !== deviceRequest.current || client !== clientRef.current) return;
      setDevices(list);
      setDevicesSyncedAt(started);
      setDevicesFresh(Date.now() - started < DEVICE_TTL);
    } catch (err) {
      if (request !== deviceRequest.current || client !== clientRef.current) return;
      setDevicesFresh(false);
      handleApiError(err, true);
    }
  }, [connection?.mode, handleApiError, hasScope]);

  useEffect(() => {
    if (connection?.mode !== "live") return;
    const offline = () => {
      ++deviceRequest.current;
      setDevicesFresh(false);
    };
    const expire = () => {
      if (devicesSyncedAt === null || Date.now() - devicesSyncedAt >= DEVICE_TTL) setDevicesFresh(false);
    };
    const timeout = devicesSyncedAt === null ? undefined :
      window.setTimeout(expire, Math.max(0, devicesSyncedAt + DEVICE_TTL - Date.now()));
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", expire);
      window.removeEventListener("offline", offline);
    };
  }, [connection, devicesSyncedAt]);

  const refreshClients = useCallback(async () => {
    if (connection?.mode === "demo") return;
    const client = clientRef.current;
    if (!client || !hasScope("clients:manage")) return;
    try {
      const list = await client.clients();
      if (client === clientRef.current) setClients(list);
    } catch (err) {
      handleApiError(err, true);
    }
  }, [connection?.mode, handleApiError, hasScope]);

  const refreshModelConfig = useCallback(async () => {
    if (connection?.mode === "demo") return;
    const client = clientRef.current;
    if (!client || !hasScope("clients:manage")) return;
    try {
      const cfg = await client.modelConfig();
      if (client === clientRef.current) setModelConfig(cfg);
    } catch (err) {
      handleApiError(err, true);
    }
  }, [connection?.mode, handleApiError, hasScope]);

  const saveModelConfig = useCallback(
    async (input: UpdateModelConfigRequest): Promise<ModelConfigResponse> => {
      if (connection?.mode === "demo") {
        const nextModels = input.models
          .map((id) => id.trim())
          .filter((id, i, arr) => id && arr.indexOf(id) === i)
          .map((id) => ({
            id,
            label: id,
            provider: "openai-compatible",
            supports_streaming: true,
            supports_tools: true,
            available: Boolean(input.base_url?.trim()),
          }));
        const next: ModelConfigResponse = {
          source: "db",
          configured: Boolean(input.base_url?.trim()) && nextModels.length > 0,
          base_url: input.base_url?.trim() || null,
          has_api_key: input.clear_api_key
            ? false
            : Boolean(input.api_key?.trim() || modelConfig?.has_api_key),
          default_model: input.default_model?.trim() || nextModels[0]?.id || null,
          models: nextModels,
        };
        setModelConfig(next);
        setModels({
          configured: next.configured,
          default_model: next.default_model,
          models: next.models,
        });
        setNoticeBanner("模型配置已保存（演示模式）");
        return next;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      const saved = await client.updateModelConfig(input);
      if (client === clientRef.current) {
        setModelConfig(saved);
        setModels({
          configured: saved.configured,
          default_model: saved.default_model,
          models: saved.models,
        });
        setNoticeBanner("模型配置已保存并立即生效");
      }
      return saved;
    },
    [connection?.mode, modelConfig?.has_api_key],
  );

  const probeModelConfig = useCallback(
    async (input: ProbeModelsRequest): Promise<ProbeModelsResponse> => {
      if (connection?.mode === "demo") {
        return {
          ok: true,
          models: (models?.models ?? []).map((m) => ({ ...m, available: true })),
        };
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      return client.probeModels(input);
    },
    [connection?.mode, models?.models],
  );

  const discardSession = useCallback((id: string) => {
    msgSyncRef.current.invalidate(id);
    streamingRef.current[id]?.controller.abort();
    submissions.forget("message:" + id);
    setPendingModelError((prev) => prev?.sessionId === id ? null : prev);
    setDraftsBySession(({ [id]: _, ...rest }) => rest);
    setMessagesBySession(({ [id]: _, ...rest }) => rest);
    setStreamingBySession(({ [id]: _, ...rest }) => rest);
  }, [submissions]);

  const syncSessions = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !hasScope("chat")) return;
    if (sessionPoll.current === client) return;
    sessionPoll.current = client;
    const revision = metadataRevision.current;
    let list: Session[];
    try {
      list = await client.sessions({ include_archived: false });
    } finally {
      if (sessionPoll.current === client) sessionPoll.current = null;
    }
    if (client !== clientRef.current || revision !== metadataRevision.current) return;
    const byId = new Map(list.map((session) => [session.id, session]));
    for (const old of sessionsRef.current) {
      const next = byId.get(old.id);
      if (!next) discardSession(old.id);
      else if (next.cleared_before_seq > old.cleared_before_seq) {
        msgSyncRef.current.invalidate(old.id);
        submissions.forget("message:" + old.id);
        setPendingModelError((prev) => prev?.sessionId === old.id ? null : prev);
        setMessagesBySession((prev) => ({
          ...prev, [old.id]: mergeMessages(prev[old.id] ?? [], [], next.cleared_before_seq),
        }));
      }
    }
    sessionsRef.current = list;
    setSessions(list);
    const active = byId.get(activeSessionRef.current) ?? list.find((s) => s.is_main) ?? list[0];
    setActiveSessionId(active?.id ?? "");
    if (active) await pullSessionMessages(active.id, true);
  }, [discardSession, hasScope, pullSessionMessages, submissions]);

  const refreshAll = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const tasks: Promise<unknown>[] = [
      refreshActivities(),
      refreshDevices(),
      refreshClients(),
      refreshModelConfig(),
    ];
    if (hasScope("chat")) {
      tasks.push(syncSessions(), client.identity().then(setIdentity), client.models().then(setModels));
    }
    try {
      await Promise.all(tasks);
    } catch (err) {
      if (client === clientRef.current) handleApiError(err);
    }
  }, [
    handleApiError,
    hasScope,
    syncSessions,
    refreshActivities,
    refreshDevices,
    refreshClients,
    refreshModelConfig,
  ]);

  useEffect(() => {
    if (!connection) return;
    if (connection.mode === "demo") {
      applyDemoFixtures();
      return;
    }
    const lifetime = new AbortController();
    const client = createClient(connection.baseUrl, connection.token, {
      fetch: async (url, init) => {
        const signal = init?.signal
          ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal;
        const response = await fetch(url, { ...init, signal });
        if (response.status === 401 && clientRef.current === client) {
          logout("登录凭据已失效或被撤销，请重新配对登录。");
        }
        return response;
      },
    });
    clientRef.current = client;
    void refreshAll();
    return () => {
      clientRef.current = null;
      lifetime.abort();
      msgSyncRef.current.close();
      for (const slot of Object.values(streamingRef.current)) slot?.controller.abort();
    };
    // The parent remounts this provider on every connection change.
  }, [connection]);

  useEffect(() => {
    if (connection?.mode !== "live") return;
    let ticks = 0;
    const catchUp = () => {
      if (document.visibilityState === "visible") void refreshAll();
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (++ticks % 5 === 0) return catchUp();
      void refreshActivities();
      void syncSessions().catch((err) => handleApiError(err, true));
    }, 6000);
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("online", catchUp);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("online", catchUp);
    };
  }, [connection, handleApiError, syncSessions, refreshAll, refreshActivities]);

  const connectWithPairing = useCallback(
    async ({
      baseUrl,
      code,
      name,
      remember,
    }: {
      baseUrl: string;
      code: string;
      name: string;
      remember: boolean;
    }) => {
      const normalized = connectionUrl(bridge, baseUrl);
      if (!code.trim()) throw new Error("请输入配对码");
      const tempClient = createClient(normalized, "");
      const res = await tempClient.pairClient(code.trim(), name.trim() || "Web 客户端");
      const next: StoredConnection = {
        baseUrl: normalized,
        token: res.token,
        clientId: res.client_id,
        clientName: res.name,
        scopes: res.scopes,
        mode: "live",
        remember,
      };
      changeConnection(next);
    },
    [bridge, changeConnection],
  );

  const connectWithToken = useCallback(
    async ({
      baseUrl,
      token,
      remember,
    }: {
      baseUrl: string;
      token: string;
      name?: string;
      remember: boolean;
    }) => {
      const normalized = connectionUrl(bridge, baseUrl);
      const trimmedToken = token.trim();
      if (!trimmedToken) throw new Error("请输入客户端令牌");
      const next = await verifiedConnection(normalized, trimmedToken, remember);
      changeConnection(next);
    },
    [bridge, changeConnection],
  );

  const startDemoMode = useCallback(() => {
    changeConnection({
      baseUrl: "demo://local",
      token: "",
      clientId: "demo",
      clientName: "本地演示模式",
      scopes: ALL_SCOPES,
      mode: "demo",
      remember: false,
    });
  }, [changeConnection]);

  const selectSession = useCallback(
    async (id: string) => {
      setActiveSessionId(id);
      await pullSessionMessages(id, true);
    },
    [pullSessionMessages],
  );

  const createSession = useCallback(
    async (mode: SessionMode, title?: string): Promise<Session> => {
      if (connection?.mode === "demo") {
        const now = Math.floor(Date.now() / 1000);
        const created: Session = {
          id: randomRequestId("sess"),
          identity_id: identity?.id ?? "default",
          title: title ?? (mode === "temporary" ? "临时对话" : "新对话"),
          mode,
          is_main: false,
          archived_at: null,
          model_preference: null,
          allow_memory_read: mode === "normal",
          cleared_before_seq: 0,
          expires_at: mode === "temporary" ? now + 86_400 : null,
          created_at: now,
          updated_at: now,
          updated_seq: now,
        };
        setSessions((prev) => [created, ...prev]);
        setActiveSessionId(created.id);
        return created;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      const created = await client.createSession({ mode, title });
      ++metadataRevision.current;
      setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      setActiveSessionId(created.id);
      return created;
    },
    [connection?.mode, identity?.id],
  );

  const renameSession = useCallback(
    async (id: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      if (connection?.mode === "demo") {
        setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title: trimmed } : s)));
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      try {
        const updated = await client.updateSession(id, { title: trimmed });
        ++metadataRevision.current;
        setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
      } catch (err) {
        handleApiError(err);
      }
    },
    [connection?.mode, handleApiError],
  );

  const archiveSession = useCallback(
    async (id: string, archived: boolean) => {
      if (connection?.mode === "demo") {
        setSessions((prev) => prev.filter((s) => (archived ? s.id !== id : true)));
        if (archived && activeSessionRef.current === id) {
          const fallback = sessionsRef.current.find((s) => s.is_main && s.id !== id);
          if (fallback) setActiveSessionId(fallback.id);
        }
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      try {
        await client.updateSession(id, { archived });
        if (archived) discardSession(id);
        ++metadataRevision.current;
        setSessions((prev) => prev.filter((s) => s.id !== id));
        if (activeSessionRef.current === id) {
          const main = sessionsRef.current.find((s) => s.is_main && s.id !== id);
          if (main) setActiveSessionId(main.id);
        }
      } catch (err) {
        handleApiError(err);
      }
    },
    [connection?.mode, handleApiError, discardSession],
  );

  const setSessionModel = useCallback(
    async (id: string, model: string | null) => {
      if (connection?.mode === "demo") {
        setSessions((prev) =>
          prev.map((s) => (s.id === id ? { ...s, model_preference: model } : s)),
        );
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      try {
        const updated = await client.updateSession(id, { model_preference: model });
        ++metadataRevision.current;
        setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
      } catch (err) {
        handleApiError(err);
      }
    },
    [connection?.mode, handleApiError],
  );

  const clearSession = useCallback(
    async (id: string) => {
      if (connection?.mode === "demo") {
        setMessagesBySession((prev) => ({ ...prev, [id]: [] }));
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      try {
        const updated = await client.clearSession(id);
        ++metadataRevision.current;
        discardSession(id);
        setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
        setNoticeBanner("会话消息已清空");
      } catch (err) {
        handleApiError(err);
      }
    },
    [connection?.mode, handleApiError, discardSession],
  );

  const deleteSession = useCallback(
    async (id: string, abortActive = true) => {
      streamingRef.current[id]?.controller.abort();
      if (connection?.mode === "demo") {
        setSessions((prev) => prev.filter((s) => s.id !== id));
        setMessagesBySession((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        if (activeSessionRef.current === id) {
          const main = sessionsRef.current.find((s) => s.is_main && s.id !== id);
          if (main) setActiveSessionId(main.id);
        }
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      try {
        await client.deleteSession(id, { abort_active: abortActive });
        ++metadataRevision.current;
        discardSession(id);
        setSessions((prev) => prev.filter((s) => s.id !== id));
        if (activeSessionRef.current === id) {
          const main = sessionsRef.current.find((s) => s.is_main && s.id !== id);
          if (main) {
            setActiveSessionId(main.id);
            void pullSessionMessages(main.id, true);
          }
        }
      } catch (err) {
        handleApiError(err);
      }
    },
    [connection?.mode, handleApiError, pullSessionMessages, discardSession],
  );

  const setDraft = useCallback((sessionId: string, text: string) => {
    setDraftsBySession((prev) => ({ ...prev, [sessionId]: text }));
  }, []);

  const sendMessage = useCallback(
    async (sessionId: string, text: string, model?: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      setPendingModelError(null);
      if (connection?.mode === "demo") {
        const now = Math.floor(Date.now() / 1000);
        const seq = (messagesBySession[sessionId]?.length ?? 0) + 1;
        const userMsg: Message = {
          id: randomRequestId("u"),
          session_id: sessionId,
          seq,
          role: "user",
          text: trimmed,
          status: "completed",
          model: model ?? null,
          request_id: randomRequestId("req"),
          activity_id: null,
          version: 1,
          created_at: now,
          updated_at: now,
          updated_seq: now,
        };
        const aiMsg: Message = {
          id: randomRequestId("a"),
          session_id: sessionId,
          seq: seq + 1,
          role: "assistant",
          text: `（本地演示回复）已收到：“${trimmed}”。连接真实 Wireyn 服务后，这里会使用 SSE 流式输出并按需委派活动。`,
          status: "completed",
          model: model ?? models?.default_model ?? "demo",
          request_id: null,
          activity_id: null,
          version: 1,
          created_at: now,
          updated_at: now,
          updated_seq: now,
        };
        mergeIncomingMessages(sessionId, [userMsg, aiMsg]);
        setDraftsBySession((prev) => ({ ...prev, [sessionId]: "" }));
        return true;
      }

      const client = clientRef.current;
      if (!client || streamingRef.current[sessionId] || !sessionsRef.current.some((s) => s.id === sessionId)) return false;
      const payload = { text: trimmed, model: model ?? undefined };
      try {
        const res = await submissions.run("message:" + sessionId, payload, (request_id) =>
          client.sendMessage(sessionId, { request_id, ...payload }));
        if (!sessionsRef.current.some((s) => s.id === sessionId)) return false;
        mergeIncomingMessages(sessionId, [res.user_message, res.assistant_message]);
        setDraftsBySession((prev) => prev[sessionId]?.trim() === trimmed
          ? { ...prev, [sessionId]: "" } : prev);

        const messageId = res.assistant_message.id;
        if (res.assistant_message.status === "streaming") {
          const controller = new AbortController();
          setStreamingBySession((prev) => ({
            ...prev,
            [sessionId]: { messageId, controller },
          }));

          void (async () => {
            try {
              for await (const ev of client.streamMessage(sessionId, messageId, {
                signal: controller.signal,
              })) {
                if (ev.event === "snapshot" || ev.event === "done") {
                  mergeIncomingMessages(sessionId, [ev.message]);
                  if (ev.message.activity_id) void refreshActivities();
                } else if (ev.event === "delta") {
                  setMessagesBySession((prev) => {
                    const list = prev[sessionId] ?? [];
                    const idx = list.findIndex((m) => m.id === ev.message_id);
                    if (idx === -1) return prev;
                    const target = list[idx];
                    if (target.version >= ev.version) return prev;
                    const next = [...list];
                    next[idx] = {
                      ...target,
                      text: target.text + ev.delta,
                      version: ev.version,
                      status: "streaming",
                    };
                    return { ...prev, [sessionId]: next };
                  });
                } else if (ev.event === "activity_linked") {
                  setMessagesBySession((prev) => {
                    const list = prev[sessionId] ?? [];
                    const idx = list.findIndex((m) => m.id === ev.message_id);
                    if (idx === -1) return prev;
                    const next = [...list];
                    next[idx] = { ...next[idx], activity_id: ev.activity_id };
                    return { ...prev, [sessionId]: next };
                  });
                  void refreshActivities();
                }
              }
            } catch (streamErr) {
              if (!(streamErr instanceof DOMException && streamErr.name === "AbortError")) {
                handleApiError(streamErr, true);
              }
            } finally {
              setStreamingBySession((prev) => {
                if (prev[sessionId]?.messageId !== messageId) return prev;
                const next = { ...prev };
                delete next[sessionId];
                return next;
              });
              void pullSessionMessages(sessionId, true);
            }
          })();
        }
        return true;
      } catch (err) {
        if (err instanceof WireynApiError && err.code === "model_unavailable") {
          const available = models?.models.filter((m) => m.available).map((m) => m.id) ?? [];
          setPendingModelError({
            requested: model ?? "默认模型",
            available,
            sessionId,
            text: trimmed,
          });
          return false;
        }
        handleApiError(err);
        return false;
      }
    },
    [
      connection?.mode,
      handleApiError,
      mergeIncomingMessages,
      messagesBySession,
      models,
      pullSessionMessages,
      refreshActivities,
      submissions,
    ],
  );

  const abortStreaming = useCallback(
    async (sessionId: string) => {
      const slot = streamingRef.current[sessionId];
      if (!slot) return;
      slot.controller.abort();
      setStreamingBySession((prev) => {
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      if (connection?.mode === "demo") return;
      const client = clientRef.current;
      if (!client) return;
      try {
        const updated = await client.abortMessage(sessionId, slot.messageId);
        mergeIncomingMessages(sessionId, [updated]);
      } catch (err) {
        handleApiError(err, true);
      }
    },
    [connection?.mode, handleApiError, mergeIncomingMessages],
  );

  const loadActivityDetail = useCallback(
    async (id: string): Promise<ActivityDetail> => {
      if (connection?.mode === "demo") {
        const fx = demoFixturesRef.current ?? createMockFixtures();
        return fx.detail;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      return client.activity(id);
    },
    [connection?.mode],
  );

  const loadTaskEvents = useCallback(
    async (taskId: string, after: number) => {
      if (connection?.mode === "demo") {
        return { events: [], cursor: after, nextAfter: after };
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      const snap = await client.task(taskId, after);
      const lastSeq = snap.events.length ? snap.events[snap.events.length - 1].seq : after;
      return {
        events: snap.events,
        cursor: snap.cursor,
        nextAfter: lastSeq,
      };
    },
    [connection?.mode],
  );

  const performActivityAction = useCallback(
    async (id: string, action: ActivityAction): Promise<ActivityDetail> => {
      if (connection?.mode === "demo") {
        const fx = demoFixturesRef.current ?? createMockFixtures();
        setNoticeBanner(`演示模式：已模拟提交操作（${action.type}）`);
        return fx.detail;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      const detail = await submissions.run("action:" + id, action, (requestId) =>
        client.activityAction(id, requestId, action));
      void refreshActivities();
      return detail;
    },
    [connection?.mode, refreshActivities, submissions],
  );

  const loadDeviceThreads = useCallback(
    async (
      deviceId: string,
      params?: { cwd?: string; q?: string; refresh?: boolean },
    ): Promise<DeviceThreadsResponse> => {
      if (connection?.mode === "demo") {
        return (demoFixturesRef.current ?? createMockFixtures()).deviceThreads;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      return client.deviceThreads(deviceId, params);
    },
    [connection?.mode],
  );

  const loadDeviceThreadDetail = useCallback(
    async (deviceId: string, threadId: string): Promise<ExternalThreadDetail> => {
      if (connection?.mode === "demo") {
        return (demoFixturesRef.current ?? createMockFixtures()).threadDetail;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      return client.deviceThreadDetail(deviceId, threadId);
    },
    [connection?.mode],
  );

  const resumeDeviceThread = useCallback(
    async (
      deviceId: string,
      threadId: string,
      input: ResumeThreadRequest,
    ): Promise<ActivityDetail> => {
      if (connection?.mode === "demo") {
        setNoticeBanner("演示模式：已模拟发起历史会话续聊");
        return (demoFixturesRef.current ?? createMockFixtures()).detail;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      if (!input.session_id || !sessionsRef.current.some((s) => s.id === input.session_id && s.mode === "normal")) {
        throw new Error("请先选择普通会话");
      }
      const { request_id, ...payload } = input;
      delete payload.force_if_active;
      const detail = await submissions.run(JSON.stringify(["resume", deviceId, threadId]), payload,
        (id) => client.resumeDeviceThread(deviceId, threadId, { ...input, request_id: id }), request_id);
      void refreshActivities();
      return detail;
    },
    [connection?.mode, refreshActivities, submissions],
  );

  const updateIdentity = useCallback(
    async (patch: { name?: string; persona?: string }): Promise<Identity> => {
      if (connection?.mode === "demo") {
        const next: Identity = {
          ...(identity ?? createMockFixtures().identity),
          ...patch,
          updated_at: Math.floor(Date.now() / 1000),
        };
        setIdentity(next);
        setNoticeBanner("助手资料已更新（演示模式）");
        return next;
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      const updated = await client.updateIdentity(patch);
      setIdentity(updated);
      setNoticeBanner("助手资料已保存");
      return updated;
    },
    [connection?.mode, identity],
  );

  const setDefaultModel = useCallback(
    async (model: string) => {
      if (connection?.mode === "demo") {
        setModels((prev) => (prev ? { ...prev, default_model: model } : prev));
        setNoticeBanner(`默认模型已切换为 ${model}（演示模式）`);
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      const res = await client.setDefaultModel(model);
      setModels((prev) => (prev ? { ...prev, default_model: res.default_model } : prev));
      setNoticeBanner(`默认模型已切换为 ${res.default_model}`);
    },
    [connection?.mode],
  );

  const issueNodePairingCode = useCallback(async () => {
    if (connection?.mode === "demo") {
      return { code: "DEMO-NODE-CODE-300S" };
    }
    const client = clientRef.current;
    if (!client) throw new Error("尚未连接服务端");
    return client.pairing();
  }, [connection?.mode]);

  const revokeNode = useCallback(
    async (deviceId: string) => {
      if (connection?.mode === "demo") {
        setDevices((prev) =>
          prev.map((d) => (d.device_id === deviceId ? { ...d, revoked: true, online: false } : d)),
        );
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      await client.revoke(deviceId);
      if (client !== clientRef.current) return;
      setDevices((prev) => prev.map((d) => d.device_id === deviceId ? { ...d, revoked: true, online: false } : d));
      await refreshDevices();
    },
    [connection?.mode, refreshDevices],
  );

  const issueClientPairingCode = useCallback(
    async (scopes?: ClientScope[]): Promise<ClientPairingCode> => {
      if (connection?.mode === "demo") {
        return {
          code: "DEMO-CLIENT-CODE-300S",
          scopes: scopes ?? ["chat", "activity", "approve", "devices:read"],
          expires_at: Math.floor(Date.now() / 1000) + 300,
        };
      }
      const client = clientRef.current;
      if (!client) throw new Error("尚未连接服务端");
      return client.issueClientPairing(scopes);
    },
    [connection?.mode],
  );

  const revokeClient = useCallback(
    async (clientId: string) => {
      if (connection?.mode === "demo") {
        setClients((prev) =>
          prev.map((c) => (c.client_id === clientId ? { ...c, revoked: true } : c)),
        );
        return;
      }
      const client = clientRef.current;
      if (!client) return;
      await client.revokeClient(clientId);
      await refreshClients();
    },
    [connection?.mode, refreshClients],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  const value = useMemo<WireynContextValue>(
    () => ({
      connection,
      isDemo,
      identity,
      models,
      modelConfig,
      devices,
      devicesFresh,
      devicesSyncedAt,
      clients,
      sessions,
      activeSessionId,
      activeSession,
      messagesBySession,
      draftsBySession,
      streamingBySession,
      activities,
      lastSyncAt,
      errorBanner,
      noticeBanner,
      authExpiredNotice,
      pendingModelError,
      clearError: () => setErrorBanner(null),
      clearNotice: () => setNoticeBanner(null),
      clearModelError: () => setPendingModelError(null),
      hasScope,
      defaultServerUrl: () => bridge.defaultServerUrl(),
      connectWithPairing,
      connectWithToken,
      startDemoMode,
      logout,
      refreshAll,
      refreshDevices,
      refreshClients,
      refreshModelConfig,
      saveModelConfig,
      probeModelConfig,
      refreshActivities,
      selectSession,
      createSession,
      renameSession,
      archiveSession,
      setSessionModel,
      clearSession,
      deleteSession,
      setDraft,
      sendMessage,
      abortStreaming,
      loadActivityDetail,
      loadTaskEvents,
      performActivityAction,
      loadDeviceThreads,
      loadDeviceThreadDetail,
      resumeDeviceThread,
      updateIdentity,
      setDefaultModel,
      issueNodePairingCode,
      revokeNode,
      issueClientPairingCode,
      revokeClient,
    }),
    [
      connection,
      isDemo,
      identity,
      models,
      modelConfig,
      devices,
      devicesFresh,
      devicesSyncedAt,
      clients,
      sessions,
      activeSessionId,
      activeSession,
      messagesBySession,
      draftsBySession,
      streamingBySession,
      activities,
      lastSyncAt,
      errorBanner,
      noticeBanner,
      authExpiredNotice,
      pendingModelError,
      hasScope,
      bridge,
      connectWithPairing,
      connectWithToken,
      startDemoMode,
      logout,
      refreshAll,
      refreshDevices,
      refreshClients,
      refreshModelConfig,
      saveModelConfig,
      probeModelConfig,
      refreshActivities,
      selectSession,
      createSession,
      renameSession,
      archiveSession,
      setSessionModel,
      clearSession,
      deleteSession,
      setDraft,
      sendMessage,
      abortStreaming,
      loadActivityDetail,
      loadTaskEvents,
      performActivityAction,
      loadDeviceThreads,
      loadDeviceThreadDetail,
      resumeDeviceThread,
      updateIdentity,
      setDefaultModel,
      issueNodePairingCode,
      revokeNode,
      issueClientPairingCode,
      revokeClient,
    ],
  );

  return <WireynContext.Provider value={value}>{children}</WireynContext.Provider>;
}

export function useWireyn(): WireynContextValue {
  const ctx = useContext(WireynContext);
  if (!ctx) throw new Error("useWireyn must be used inside WireynProvider");
  return ctx;
}
