import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useActivities } from "./useActivities.ts";
import { useMessageStream } from "./useMessageStream.ts";
import { MessageSync, mergeMessages } from "./messageSync.ts";
import { Alert, AppState } from "react-native";
import {
  WireynApiError,
  createClient,
  createMockFixtures,
  mergeByVersion,
  type ActivityAction,
  type ActivityDetail,
  type ActivitySummary,
  type ClientScope,
  type Device,
  type DeviceThreadsResponse,
  type ExternalThreadDetail,
  type Identity,
  type Message,
  type ModelsResponse,
  type ResumeThreadRequest,
  type Session,
  type SessionMode,
  type WireynClient,
  type WireynEvent,
} from "@wireyn/client";
import {
  clearCredentials,
  loadCredentials,
  saveCredentials,
  type StoredCredentials,
} from "../storage/credentials.ts";
import { randomRequestId } from "../logic/format.ts";
import {
  configureNotificationChannel,
  getNotificationPermissionState,
  requestNotificationPermission,
  type NotificationPermissionState,
} from "../services/notifications.ts";

// Try to resolve Expo's streaming fetch when running inside Expo runtime.
function resolveStreamingFetch(): typeof fetch | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("expo/fetch") as { fetch?: typeof fetch };
    if (typeof mod?.fetch === "function") return mod.fetch;
  } catch {
    // Fall back to global fetch (e.g. web/tests/older runtimes).
  }
  return undefined;
}

export type ConnectResult = {
  needsIdentitySetup: boolean;
};

type WireynContextValue = {
  booting: boolean;
  credentials: StoredCredentials | null;
  identity: Identity | null;
  models: ModelsResponse | null;
  devices: Device[];
  sessions: Session[];
  activeSessionId: string;
  activeSession: Session | null;
  messagesBySession: Record<string, Message[]>;
  activities: ActivitySummary[];
  streamingMessageId: string | null;
  pendingModelError: { requested: string; available: string[]; sessionId: string; text: string } | null;
  clearModelError: () => void;
  notificationPermission: NotificationPermissionState;
  lastError: string | null;
  clearError: () => void;
  needsIdentitySetup: boolean;
  completeIdentitySetup: () => void;
  hasScope: (scope: ClientScope) => boolean;
  connectWithPairing: (baseUrl: string, code: string, name: string) => Promise<ConnectResult>;
  startDemoMode: () => Promise<void>;
  disconnect: () => Promise<void>;
  refreshAll: () => Promise<void>;
  refreshDevices: () => Promise<void>;
  refreshActivities: (sessionId?: string) => Promise<ActivitySummary[]>;
  loadActivityDetail: (id: string) => Promise<ActivityDetail>;
  loadTaskEvents: (taskId: string, after: number) => Promise<{
    events: { seq: number; event: WireynEvent }[];
    cursor: number;
    nextAfter: number;
  }>;
  performActivityAction: (id: string, action: ActivityAction) => Promise<ActivityDetail>;
  updateIdentity: (patch: { name?: string; persona?: string; avatar_ref?: string | null }) => Promise<Identity>;
  setDefaultModel: (model: string) => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  createSession: (mode: SessionMode, title?: string) => Promise<Session>;
  renameSession: (id: string, title: string) => Promise<void>;
  archiveSession: (id: string, archived: boolean) => Promise<void>;
  setSessionModel: (id: string, model: string | null) => Promise<void>;
  clearSession: (id: string) => Promise<void>;
  deleteSession: (id: string, abortActive?: boolean) => Promise<void>;
  searchSessions: (query: string) => Promise<Session[]>;
  drafts: Record<string, string>;
  setDraft: (sessionId: string, text: string) => void;
  sendMessage: (sessionId: string, text: string, model?: string) => Promise<boolean>;
  abortStreamingMessage: () => Promise<void>;
  issueDevicePairingCode: () => Promise<string>;
  revokeDevice: (deviceId: string) => Promise<void>;
  loadDeviceThreads: (
    deviceId: string,
    params?: { cwd?: string; q?: string; refresh?: boolean },
  ) => Promise<DeviceThreadsResponse>;
  loadDeviceThreadDetail: (deviceId: string, threadId: string) => Promise<ExternalThreadDetail>;
  resumeDeviceThread: (
    deviceId: string,
    threadId: string,
    input: Omit<ResumeThreadRequest, "request_id"> & { request_id?: string },
  ) => Promise<ActivityDetail>;
  requestNotifications: () => Promise<NotificationPermissionState>;
  pendingAttentionCount: number;
};

const WireynContext = createContext<WireynContextValue | null>(null);

export function WireynProvider({ children }: { children: React.ReactNode }) {
  const [epoch, setEpoch] = useState(0);
  const reset = useCallback(() => setEpoch(n => n + 1), []);
  return <ConnectionProvider key={epoch} reset={reset} restore={epoch === 0}>{children}</ConnectionProvider>;
}

// A new connection gets its own React tree. Late promises cannot populate the next account.
function ConnectionProvider({ children, reset, restore }: {
  children: React.ReactNode; reset: () => void; restore: boolean;
}) {
  const [booting, setBooting] = useState(true);
  const [credentials, setCredentials] = useState<StoredCredentials | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>("main");
  const [messagesBySession, setMessagesBySession] = useState<Record<string, Message[]>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const setDraft = useCallback((id: string, text: string) => {
    if (deleted.current.has(id)) return;
    setDrafts(prev => ({ ...prev, [id]: text }));
  }, []);
  const streamingMessageId = messagesBySession[activeSessionId]?.find(
    m => m.role === "assistant" && m.status === "streaming"
  )?.id ?? null;
  const [pendingModelError, setPendingModelError] = useState<
    WireynContextValue["pendingModelError"]
  >(null);
  const [notificationPermission, setNotificationPermission] =
    useState<NotificationPermissionState>("undetermined");
  const [lastError, setLastError] = useState<string | null>(null);
  const [needsIdentitySetup, setNeedsIdentitySetup] = useState(false);

  const clientRef = useRef<WireynClient | null>(null);
  const demoFixturesRef = useRef<ReturnType<typeof createMockFixtures> | null>(null);
  const demoActivityDetails = useRef(new Map<string, ActivityDetail>());
  const sync = useRef(new MessageSync());
  const cleared = useRef(new Map<string, number>());
  const sessionRevision = useRef(0);
  const selection = useRef(0);
  const deleted = useRef(new Set<string>());
  const requests = useRef(new Map<string, {text:string; id:string}>());
  const sending = useRef(new Set<string>());
  const closing = useRef(false);
  const disconnect = useCallback(async () => {
    if (closing.current) return;
    closing.current = true;
    clientRef.current = null;
    sync.current.close();
    setBooting(true);
    try {
      await clearCredentials();
    } catch {
      Alert.alert("未能清除本机凭据", "请在管理端撤销此设备的客户端授权。");
    } finally {
      reset();
    }
  }, [reset]);

  const isDemo = Boolean(credentials?.demoMode);

  const buildClient = useCallback((creds: StoredCredentials | null) => {
    if (!creds || creds.demoMode) {
      clientRef.current = null;
      return;
    }
    const transport = resolveStreamingFetch() ?? globalThis.fetch;
    const client = createClient(creds.baseUrl, creds.token, {
      fetch: async (input, init) => {
        if (closing.current) throw new Error("连接已关闭");
        const response = await transport(input, init);
        if (response.status === 401 && !closing.current && clientRef.current === client) {
          void disconnect();
          Alert.alert("设备授权已失效", "请重新配对。");
        }
        return response;
      },
    });
    clientRef.current = client;
  }, [disconnect]);

  const hasScope = useCallback(
    (scope: ClientScope) => Boolean(credentials?.scopes.includes(scope)),
    [credentials],
  );

  const handleApiError = useCallback((err: unknown): string => {
    if (err instanceof WireynApiError) {
      if (err.status === 401) {
        return "凭据已失效或被撤销，请重新配对。";
      }
      return err.message;
    }
    if (err instanceof Error) return err.message;
    return "发生未知错误";
  }, []);

  const {
    activities, setActivities, refreshActivities, forgetActivities,
    loadActivityDetail, loadTaskEvents, performActivityAction,
  } = useActivities(
    isDemo,
    clientRef,
    demoFixturesRef,
    demoActivityDetails,
    deleted,
    closing,
  );

  const receive = useCallback((id: string, incoming: Message[]) => {
    if (closing.current || deleted.current.has(id)) return;
    const boundary = cleared.current.get(id) ?? 0;
    setMessagesBySession(prev => ({
      ...prev, [id]: mergeMessages(prev[id] ?? [], incoming, boundary),
    }));
  }, []);

  const forgetSession = useCallback((id: string, boundary?: number) => {
    sync.current.invalidate(id);
    requests.current.delete(id);
    if (boundary === undefined) {
      deleted.current.add(id);
      cleared.current.delete(id);
      forgetActivities(id);
    } else {
      cleared.current.set(id, boundary);
    }
    setPendingModelError(prev => prev?.sessionId === id ? null : prev);
    setDrafts(prev => { const next = {...prev}; delete next[id]; return next; });
    setMessagesBySession(prev => {
      const next = {...prev};
      if (boundary === undefined) delete next[id];
      else next[id] = (prev[id] ?? []).filter(m => m.seq > boundary);
      return next;
    });
  }, [forgetActivities]);

  const refreshMessages = useCallback(async (id: string) => {
    const client = clientRef.current;
    if (!client || deleted.current.has(id)) return;
    await sync.current.pull(client, id, page => receive(id, page));
  }, [receive]);

  const refreshDevices = useCallback(async () => {
    if (isDemo) {
      setDevices(demoFixturesRef.current?.devices ?? []);
      return;
    }
    const client = clientRef.current;
    if (!client || !hasScope("devices:read")) return;
    const list = await client.devices();
    setDevices(list);
  }, [isDemo, hasScope]);

  const knownSessions = useRef(new Set<string>());
  const refreshSessions = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !hasScope("chat")) return;
    const revision = ++sessionRevision.current;
    const list = await client.sessions({ include_archived: true });
    if (revision !== sessionRevision.current || client !== clientRef.current) return;
    for (const s of list) {
      if (s.expires_at !== null && s.expires_at <= Date.now() / 1000) forgetSession(s.id);
    }
    const live = list.filter(s => !deleted.current.has(s.id));
    const ids = new Set(live.map(s => s.id));
    for (const id of knownSessions.current) {
      if (!ids.has(id)) forgetSession(id);
    }
    knownSessions.current = ids;
    for (const s of live) {
      if (s.cleared_before_seq > (cleared.current.get(s.id) ?? 0)) {
        forgetSession(s.id, s.cleared_before_seq);
      }
    }
    setSessions(prev => prev.length === live.length && prev.every((s, i) =>
      s.id === live[i]?.id && s.updated_seq === live[i]?.updated_seq) ? prev : live);
    setActiveSessionId(cur => live.some(s => s.id === cur && !s.archived_at) ? cur : "main");
  }, [forgetSession, hasScope]);

  // Enforce the local expiry boundary even while the phone has no connectivity.
  useEffect(() => {
    const temporary = sessions.filter(s => s.expires_at !== null);
    if (!temporary.length) return;
    const expires = Math.min(...temporary.map(s => s.expires_at!));
    const timer = setTimeout(() => {
      const expired = temporary.filter(s => s.expires_at! <= Date.now() / 1000);
      for (const s of expired) forgetSession(s.id);
      setSessions(prev => prev.filter(s => !deleted.current.has(s.id)));
      setActiveSessionId(cur => deleted.current.has(cur) ? "main" : cur);
    }, Math.max(0, expires * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [sessions, forgetSession]);

  const refreshAll = useCallback(async () => {
    if (isDemo) {
      const fx = demoFixturesRef.current ?? createMockFixtures();
      demoFixturesRef.current = fx;
      setIdentity(fx.identity);
      setModels(fx.models);
      setDevices(fx.devices);
      setSessions(fx.sessions);
      setMessagesBySession({ main: fx.messages.messages });
      setActivities(fx.activities.activities);
      return;
    }
    const client = clientRef.current;
    if (!client) return;
    try {
      const tasks: Promise<unknown>[] = [];
      if (hasScope("chat")) {
        tasks.push(client.identity().then(setIdentity), client.models().then(setModels),
          refreshSessions().then(() => refreshMessages(activeSessionId)));
      }
      if (hasScope("devices:read")) {
        tasks.push(client.devices().then(setDevices));
      }
      if (hasScope("activity")) {
        tasks.push(refreshActivities());
      }
      await Promise.all(tasks);
      setLastError(null);
    } catch (err) {
      setLastError(handleApiError(err));
    }
  }, [isDemo, hasScope, refreshActivities, refreshSessions, refreshMessages, activeSessionId, handleApiError]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      await configureNotificationChannel();
      const perm = await getNotificationPermissionState();
      if (mounted) setNotificationPermission(perm);

      const saved = restore ? await loadCredentials() : null;
      if (!mounted) return;
      if (saved) {
        try {
          buildClient(saved);
        } catch {
          setBooting(false);
          setLastError("保存的服务器地址无效，请重新配对。");
          return;
        }
        setCredentials(saved);
        if (saved.demoMode) {
          const fx = createMockFixtures();
          demoFixturesRef.current = fx;
          setIdentity(fx.identity);
          setModels(fx.models);
          setDevices(fx.devices);
          setSessions(fx.sessions);
          setMessagesBySession({ main: fx.messages.messages });
          setActivities(fx.activities.activities);
        }
      }
      setBooting(false);
    })();
    return () => {
      mounted = false;
      sync.current.close();
    };
  }, [buildClient, restore]);

  useEffect(() => {
    if (!credentials || booting) return;
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credentials, booting]);

  // Foreground catch-up and lightweight activity polling when connected to a real server.
  useEffect(() => {
    if (!credentials || credentials.demoMode) return;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void refreshAll();
        void getNotificationPermissionState().then(setNotificationPermission);
      }
    });
    let polling = false;
    const timer = setInterval(async () => {
      if (polling || AppState.currentState !== "active") return;
      polling = true;
      const tasks: Promise<unknown>[] = [];
      if (hasScope("chat")) {
        tasks.push(refreshSessions().then(() => refreshMessages(activeSessionId)));
      }
      if (hasScope("activity")) {
        tasks.push(refreshActivities());
      }
      await Promise.allSettled(tasks);
      polling = false;
    }, 6000);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [credentials, hasScope, refreshAll, refreshActivities]);

  const connectWithPairing = useCallback(
    async (baseUrl: string, code: string, name: string): Promise<ConnectResult> => {
      const cleanBase = baseUrl.trim().replace(/\/+$/, "");
      const unauth = createClient(cleanBase, "", { fetch: resolveStreamingFetch() });
      const paired = await unauth.pairClient(code.trim(), name.trim() || "Wireyn Mobile");
      const creds: StoredCredentials = {
        baseUrl: cleanBase,
        clientId: paired.client_id,
        clientName: paired.name,
        scopes: paired.scopes,
        token: paired.token,
        demoMode: false,
      };
      // Persist the one-time pairing result before attempting another network request.
      await saveCredentials(creds);
      let existing: Identity | null = null;
      if (creds.scopes.includes("chat")) {
        try {
          existing = await createClient(cleanBase, creds.token, { fetch: resolveStreamingFetch() }).identity();
        } catch (error) {
          if (error instanceof WireynApiError && error.status === 401) {
            await clearCredentials();
            throw error;
          }
          // Never show an empty identity editor over an unknown remote identity.
        }
      }
      setIdentity(existing);
      const needsIdentitySetup = !!existing && existing.version === 1 &&
        existing.name === "Wireyn" && !existing.persona && !existing.avatar_ref;
      buildClient(creds);
      setCredentials(creds);
      setActiveSessionId("main");
      setNeedsIdentitySetup(needsIdentitySetup);
      setLastError(null);
      return { needsIdentitySetup };
    },
    [buildClient],
  );

  const startDemoMode = useCallback(async () => {
    const fx = createMockFixtures();
    demoFixturesRef.current = fx;
    const creds: StoredCredentials = {
      baseUrl: "demo://local",
      clientId: "demo-client",
      clientName: "演示设备",
      scopes: ["chat", "activity", "approve", "devices:read", "devices:manage"],
      token: "",
      demoMode: true,
    };
    await saveCredentials(creds);
    setCredentials(creds);
    setIdentity(fx.identity);
    setModels(fx.models);
    setDevices(fx.devices);
    setSessions(fx.sessions);
    setMessagesBySession({ main: fx.messages.messages });
    setActivities(fx.activities.activities);
    setActiveSessionId("main");
    setNeedsIdentitySetup(true);
    setLastError(null);
  }, []);

  const updateIdentity = useCallback(
    async (patch: { name?: string; persona?: string; avatar_ref?: string | null }) => {
      if (isDemo) {
        const next: Identity = {
          ...(identity ?? createMockFixtures().identity),
          ...patch,
          version: (identity?.version ?? 1) + 1,
          updated_at: Math.floor(Date.now() / 1000),
        };
        setIdentity(next);
        if (demoFixturesRef.current) demoFixturesRef.current.identity = next;
        return next;
      }
      const updated = await clientRef.current!.updateIdentity(patch);
      setIdentity(updated);
      return updated;
    },
    [isDemo, identity],
  );

  const setDefaultModel = useCallback(
    async (model: string) => {
      if (isDemo) {
        setModels((prev) => (prev ? { ...prev, default_model: model } : prev));
        return;
      }
      await clientRef.current!.setDefaultModel(model);
      setModels((prev) => (prev ? { ...prev, default_model: model } : prev));
    },
    [isDemo],
  );

  const selectSession = useCallback(
    async (id: string) => {
      const intent = ++selection.current;
      if (deleted.current.has(id)) return;
      if (!isDemo) {
        try {
          if (!knownSessions.current.has(id)) await refreshSessions();
          if (!knownSessions.current.has(id)) return;
          await refreshMessages(id);
          if (deleted.current.has(id) || closing.current) return;
        } catch (error) {
          setLastError(handleApiError(error));
          return;
        }
      }
      if (selection.current === intent) setActiveSessionId(id);
    },
    [isDemo, refreshMessages, refreshSessions, handleApiError],
  );

  const createSession = useCallback(
    async (mode: SessionMode, title?: string): Promise<Session> => {
      const intent = ++selection.current;
      if (isDemo) {
        const nowSec = Math.floor(Date.now() / 1000);
        const s: Session = {
          id: randomRequestId("sess"),
          identity_id: "default",
          title: title?.trim() || (mode === "temporary" ? "临时会话" : "新对话"),
          mode,
          is_main: false,
          archived_at: null,
          model_preference: null,
          allow_memory_read: mode === "normal",
          cleared_before_seq: 0,
          expires_at: mode === "temporary" ? nowSec + 86_400 : null,
          created_at: nowSec,
          updated_at: nowSec,
          updated_seq: nowSec,
        };
        setSessions((prev) => [s, ...prev]);
        setActiveSessionId(s.id);
        return s;
      }
      const created = await clientRef.current!.createSession({ mode, title });
      sessionRevision.current++;
      knownSessions.current.add(created.id);
      setSessions((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
      if (selection.current === intent) setActiveSessionId(created.id);
      return created;
    },
    [isDemo],
  );

  const renameSession = useCallback(
    async (id: string, title: string) => {
      if (isDemo) {
        setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title } : s)));
        return;
      }
      const updated = await clientRef.current!.updateSession(id, { title });
      sessionRevision.current++;
      setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
    },
    [isDemo],
  );

  const archiveSession = useCallback(
    async (id: string, archived: boolean) => {
      if (isDemo) {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === id ? { ...s, archived_at: archived ? Math.floor(Date.now() / 1000) : null } : s,
          ),
        );
        if (archived) setActiveSessionId(current => current === id ? "main" : current);
        return;
      }
      const updated = await clientRef.current!.updateSession(id, { archived });
      sessionRevision.current++;
      setSessions((prev) =>
        archived
          ? prev.filter((s) => s.id !== id)
          : [updated, ...prev.filter((s) => s.id !== id)],
      );
      if (archived) setActiveSessionId(current => current === id ? "main" : current);
    },
    [isDemo, activeSessionId],
  );

  const setSessionModel = useCallback(
    async (id: string, model: string | null) => {
      if (isDemo) {
        setSessions((prev) =>
          prev.map((s) => (s.id === id ? { ...s, model_preference: model } : s)),
        );
        return;
      }
      const updated = await clientRef.current!.updateSession(id, { model_preference: model });
      sessionRevision.current++;
      setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
    },
    [isDemo],
  );

  const clearSession = useCallback(
    async (id: string) => {
      if (isDemo) {
        forgetSession(id, 0);
        setMessagesBySession((prev) => ({ ...prev, [id]: [] }));
        return;
      }
      const updated = await clientRef.current!.clearSession(id);
      sessionRevision.current++;
      setSessions((prev) => prev.map((s) => (s.id === id ? updated : s)));
      forgetSession(id, updated.cleared_before_seq);
    },
    [isDemo, forgetSession],
  );

  const deleteSession = useCallback(
    async (id: string, abortActive = false) => {
      if (!isDemo) {
        try {
          await clientRef.current!.deleteSession(id, { abort_active: abortActive });
        } catch (error) {
          if (!(error instanceof WireynApiError && error.status === 409 && !abortActive)) {
            setLastError(handleApiError(error));
          }
          throw error;
        }
      }
      setSessions((prev) => prev.filter((s) => s.id !== id));
      sessionRevision.current++;
      forgetSession(id);
      setActiveSessionId(current => current === id ? "main" : current);
    },
    [isDemo, forgetSession, handleApiError],
  );

  const searchSessions = useCallback(
    async (query: string): Promise<Session[]> => {
      const q = query.trim();
      if (!q) return sessions.filter((s) => s.archived_at === null);
      if (isDemo) {
        const lower = q.toLowerCase();
        return sessions.filter(
          (s) => s.mode === "normal" && s.title.toLowerCase().includes(lower),
        );
      }
      return clientRef.current!.sessions({ q });
    },
    [isDemo, sessions],
  );

  const sendMessage = useCallback(
    async (sessionId: string, text: string, model?: string) => {
      const cleanText = text.trim();
      if (!cleanText || sending.current.has(sessionId) || deleted.current.has(sessionId)) return false;
      if (!isDemo && !knownSessions.current.has(sessionId)) {
        setLastError("会话尚未同步，请稍后重试。");
        return false;
      }
      const clearAcceptedDraft = () => {
        setDrafts(prev => prev[sessionId]?.trim() === cleanText ? {...prev, [sessionId]: ""} : prev);
      };
      setPendingModelError(prev => prev?.sessionId === sessionId ? null : prev);
      setLastError(null);

      if (isDemo) {
        const nowSec = Math.floor(Date.now() / 1000);
        const existing = messagesBySession[sessionId] ?? [];
        const nextSeq = existing.reduce((m, x) => Math.max(m, x.seq), 0) + 1;
        const userMsg: Message = {
          id: randomRequestId("u"),
          session_id: sessionId,
          seq: nextSeq,
          role: "user",
          text: cleanText,
          status: "completed",
          model: model ?? models?.default_model ?? null,
          request_id: randomRequestId("req"),
          activity_id: null,
          version: 1,
          created_at: nowSec,
          updated_at: nowSec,
          updated_seq: nextSeq,
        };
        const asstId = randomRequestId("a");
        const reply =
          sessions.find((s) => s.id === sessionId)?.mode === "temporary"
            ? "（演示模式 · 临时会话）已收到，这条对话不会进入普通历史或委派持久任务。"
            : `（演示模式）我是 ${identity?.name ?? "Wireyn"}，已收到你的消息。`;
        const asstMsg: Message = {
          id: asstId,
          session_id: sessionId,
          seq: nextSeq + 1,
          role: "assistant",
          text: reply,
          status: "completed",
          model: model ?? models?.default_model ?? null,
          request_id: null,
          activity_id: null,
          version: 1,
          created_at: nowSec,
          updated_at: nowSec,
          updated_seq: nextSeq + 1,
        };
        receive(sessionId, [userMsg, asstMsg]);
        clearAcceptedDraft();
        return true;
      }

      const client = clientRef.current;
      if (!client) return false;
      sending.current.add(sessionId);
      const last = requests.current.get(sessionId);
      const request = last?.text === cleanText ? last : {text: cleanText, id: randomRequestId("msg")};
      requests.current.set(sessionId, request);
      try {
        const res = await client.sendMessage(sessionId, {
          request_id: request.id, text: cleanText, model,
        });
        if (requests.current.get(sessionId) !== request) return false;
        requests.current.delete(sessionId);
        receive(sessionId, [res.user_message, res.assistant_message]);
        clearAcceptedDraft();
        return true;
      } catch (err) {
        if (requests.current.get(sessionId) !== request) return false;
        if (err instanceof WireynApiError && err.status < 500 && err.status !== 408) {
          requests.current.delete(sessionId);
        }
        if (err instanceof WireynApiError && err.code === "model_unavailable") {
          const details = (err.details ?? {}) as { requested?: string; available?: string[] };
          setPendingModelError({
            requested: details.requested ?? model ?? "unknown",
            available: Array.isArray(details.available) ? details.available : [],
            sessionId, text: cleanText,
          });
        } else setLastError(handleApiError(err));
        return false;
      } finally {
        sending.current.delete(sessionId);
      }
    },
    [isDemo, messagesBySession, models, sessions, identity, receive, handleApiError],
  );

  useEffect(() => {
    if (!isDemo && hasScope("chat") && sessions.some(s => s.id === activeSessionId)) {
      void refreshMessages(activeSessionId).catch(err => setLastError(handleApiError(err)));
    }
  }, [activeSessionId, refreshMessages, isDemo, hasScope, handleApiError, sessions]);

  useMessageStream(clientRef.current, activeSessionId, streamingMessageId,
    receive, refreshMessages, setMessagesBySession, setLastError);

  const abortStreamingMessage = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !streamingMessageId) return;
    try {
      receive(activeSessionId, [await client.abortMessage(activeSessionId, streamingMessageId)]);
    } catch (err) {
      setLastError(handleApiError(err));
    }
  }, [activeSessionId, streamingMessageId, receive, handleApiError]);

  const issueDevicePairingCode = useCallback(async () => {
    if (isDemo) return "DEMO-PAIR-CODE-1234";
    const res = await clientRef.current!.pairing();
    return res.code;
  }, [isDemo]);

  const revokeDevice = useCallback(
    async (deviceId: string) => {
      if (isDemo) {
        setDevices((prev) =>
          prev.map((d) => (d.device_id === deviceId ? { ...d, revoked: true, online: false } : d)),
        );
        return;
      }
      await clientRef.current!.revoke(deviceId);
      setDevices(prev => prev.map(d => d.device_id === deviceId ? {...d, revoked:true, online:false} : d));
      await refreshDevices().catch(() => setLastError("设备已撤销，刷新设备列表失败。"));
    },
    [isDemo, refreshDevices],
  );

  const loadDeviceThreads = useCallback(
    async (
      deviceId: string,
      params?: { cwd?: string; q?: string; refresh?: boolean },
    ): Promise<DeviceThreadsResponse> => {
      if (isDemo) {
        const fx = demoFixturesRef.current ?? createMockFixtures();
        demoFixturesRef.current = fx;
        const cwd = params?.cwd?.trim().toLowerCase();
        const q = params?.q?.trim().toLowerCase();
        return {
          ...fx.deviceThreads,
          device_id: deviceId,
          threads: fx.deviceThreads.threads.filter((th) => {
            if (cwd && th.cwd.toLowerCase() !== cwd) return false;
            if (
              q &&
              !`${th.title} ${th.preview} ${th.cwd}`.toLowerCase().includes(q)
            ) {
              return false;
            }
            return true;
          }),
        };
      }
      return clientRef.current!.deviceThreads(deviceId, params);
    },
    [isDemo],
  );

  const loadDeviceThreadDetail = useCallback(
    async (deviceId: string, threadId: string): Promise<ExternalThreadDetail> => {
      if (isDemo) {
        const fx = demoFixturesRef.current ?? createMockFixtures();
        demoFixturesRef.current = fx;
        const summary =
          fx.deviceThreads.threads.find((t) => t.thread_id === threadId) ??
          fx.threadDetail.summary;
        return { ...fx.threadDetail, summary };
      }
      return clientRef.current!.deviceThreadDetail(deviceId, threadId);
    },
    [isDemo],
  );

  const resumeDeviceThread = useCallback(
    async (
      deviceId: string,
      threadId: string,
      input: Omit<ResumeThreadRequest, "request_id"> & { request_id?: string },
    ): Promise<ActivityDetail> => {
      const reqId = input.request_id ?? randomRequestId("resume");
      if (isDemo) {
        const fx = demoFixturesRef.current ?? createMockFixtures();
        demoFixturesRef.current = fx;
        const summary = fx.deviceThreads.threads.find((t) => t.thread_id === threadId);
        if (summary?.active_warning && !input.force_if_active) {
          throw new WireynApiError(
            409,
            "thread_possibly_active",
            "该会话可能正在桌面端活跃，请确认后再继续。",
          );
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const created: ActivityDetail = {
          ...fx.detail,
          id: `demo-${reqId}`,
          session_id: input.session_id ?? "main",
          source_message_id: null,
          title: input.title ?? summary?.title ?? fx.detail.title,
          goal: input.prompt,
          state: "queued",
          summary: "（演示）已提交续聊任务，等待设备接收",
          progress: null,
          device_id: deviceId,
          device_name: fx.deviceThreads.device_name,
          device_online: fx.deviceThreads.device_online,
          task_id: `demo-task-${reqId}`,
          run_id: `demo-run-${reqId}`,
          turn_id: null,
          pending_count: 0,
          result_version: 0,
          notify_on_complete: input.notify_on_complete ?? true,
          is_legacy: false,
          deleted_at: null,
          version: 1,
          created_at: nowSec,
          updated_at: nowSec,
          updated_seq: 0,
          done_criteria: "",
          constraints: [],
          auth_scope: {
            source: "resume_thread",
            device_id: deviceId,
          },
          budget_max_runs: 1,
          runs_used: 0,
          artifacts: [],
          runs: [],
          pending: [],
          available_actions: ["cancel"],
        };
        demoActivityDetails.current.set(created.id, created);
        fx.activities.activities = mergeByVersion(fx.activities.activities, [created]);
        setActivities((prev) => mergeByVersion(prev, [created]));
        return created;
      }
      const detail = await clientRef.current!.resumeDeviceThread(deviceId, threadId, {
        ...input,
        request_id: reqId,
      });
      setActivities((prev) => mergeByVersion(prev, [detail]));
      await refreshActivities().catch(() => {});
      return detail;
    },
    [isDemo, refreshActivities, setActivities],
  );

  const requestNotifications = useCallback(async () => {
    const perm = await requestNotificationPermission();
    setNotificationPermission(perm);
    return perm;
  }, []);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  const pendingAttentionCount = useMemo(
    () => activities.filter((a) => a.deleted_at === null && a.state === "needs_attention").length,
    [activities],
  );

  const value = useMemo<WireynContextValue>(
    () => ({
      booting,
      credentials,
      identity,
      models,
      devices,
      sessions,
      activeSessionId,
      activeSession,
      messagesBySession,
      activities,
      streamingMessageId,
      drafts,
      setDraft,
      pendingModelError: pendingModelError?.sessionId === activeSessionId ? pendingModelError : null,
      clearModelError: () => setPendingModelError(null),
      notificationPermission,
      lastError,
      clearError: () => setLastError(null),
      needsIdentitySetup,
      completeIdentitySetup: () => setNeedsIdentitySetup(false),
      hasScope,
      connectWithPairing,
      startDemoMode,
      disconnect,
      refreshAll,
      refreshDevices,
      refreshActivities,
      loadActivityDetail,
      loadTaskEvents,
      performActivityAction,
      updateIdentity,
      setDefaultModel,
      selectSession,
      createSession,
      renameSession,
      archiveSession,
      setSessionModel,
      clearSession,
      deleteSession,
      searchSessions,
      sendMessage,
      abortStreamingMessage,
      issueDevicePairingCode,
      revokeDevice,
      loadDeviceThreads,
      loadDeviceThreadDetail,
      resumeDeviceThread,
      requestNotifications,
      pendingAttentionCount,
    }),
    [
      booting,
      credentials,
      identity,
      models,
      devices,
      sessions,
      activeSessionId,
      activeSession,
      messagesBySession,
      activities,
      streamingMessageId,
      drafts,
      setDraft,
      pendingModelError,
      notificationPermission,
      lastError,
      needsIdentitySetup,
      hasScope,
      connectWithPairing,
      startDemoMode,
      disconnect,
      refreshAll,
      refreshDevices,
      refreshActivities,
      loadActivityDetail,
      loadTaskEvents,
      performActivityAction,
      updateIdentity,
      setDefaultModel,
      selectSession,
      createSession,
      renameSession,
      archiveSession,
      setSessionModel,
      clearSession,
      deleteSession,
      searchSessions,
      sendMessage,
      abortStreamingMessage,
      issueDevicePairingCode,
      revokeDevice,
      loadDeviceThreads,
      loadDeviceThreadDetail,
      resumeDeviceThread,
      requestNotifications,
      pendingAttentionCount,
    ],
  );

  return <WireynContext.Provider value={value}>{children}</WireynContext.Provider>;
}

export function useWireyn(): WireynContextValue {
  const ctx = useContext(WireynContext);
  if (!ctx) throw new Error("useWireyn must be used inside WireynProvider");
  return ctx;
}
