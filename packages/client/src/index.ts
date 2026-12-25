export const VERSION = 1;

// ---------- P1 types (preserved unchanged) ----------

export type WorkspaceInfo = {
  path: string;
  name: string;
};

export type ExternalThreadSummary = {
  thread_id: string;
  title: string;
  preview: string;
  cwd: string;
  updated_at: number;
  created_at: number;
  originator: string;
  model: string | null;
  git_branch: string | null;
  status: string;
  active_warning: boolean;
};

export type ExternalThreadItem = {
  role: string;
  text: string;
};

export type ExternalThreadTurn = {
  turn_id: string;
  status: string;
  items: ExternalThreadItem[];
};

export type ExternalThreadDetail = {
  summary: ExternalThreadSummary;
  turns: ExternalThreadTurn[];
  truncated: boolean;
};

export type DeviceThreadsResponse = {
  device_id: string;
  device_name: string;
  device_online: boolean;
  capabilities: string[];
  workspaces: WorkspaceInfo[];
  threads: ExternalThreadSummary[];
  synced_at: number | null;
};

export type ResumeThreadRequest = {
  request_id: string;
  prompt: string;
  session_id?: string;
  title?: string;
  force_if_active?: boolean;
  notify_on_complete?: boolean;
};

export type Device = {
  device_id: string;
  name: string;
  capabilities: string[];
  workspaces?: WorkspaceInfo[];
  online: boolean;
  last_seen: number;
  revoked: boolean;
};

export type Outcome = "completed" | "failed" | "interrupted" | "unknown";
export type Task = {
  task_id: string;
  device_id: string;
  run_id: string;
  thread_id: string | null;
  turn_id: string | null;
  prompt: string;
  created: number;
  state: "queued" | "dispatched" | "running" | "cancelled" | Outcome;
  cursor: number;
};

export type Command =
  | { type: "steer"; turn_id: string; text: string }
  | { type: "interrupt"; turn_id: string }
  | { type: "respond"; approval_id: string; allow: boolean };

export type WireynEvent =
  | { type: "started"; thread_id: string }
  | { type: "turn"; turn_id: string }
  | { type: "output" | "notice"; text: string }
  | { type: "approval"; approval_id: string; details: unknown; expires_at: number }
  | { type: "resolved"; approval_id: string }
  | { type: "finished"; status: Outcome; message: string }
  | { type: "gap"; reason: string };

export type Snapshot = Task & {
  events: { seq: number; event: WireynEvent }[];
  pending: { approval_id: string; expires_at: number }[];
};

// ---------- P2 types ----------

export type ClientScope =
  | "chat"
  | "activity"
  | "approve"
  | "devices:read"
  | "devices:manage"
  | "clients:manage";

export type ClientCredential = {
  client_id: string;
  name: string;
  scopes: ClientScope[];
  revoked: boolean;
  last_seen: number;
  created_at: number;
};

export type ClientPairingCode = {
  code: string;
  scopes: ClientScope[];
  expires_at: number;
};

export type ClientPairResult = {
  client_id: string;
  name: string;
  scopes: ClientScope[];
  token: string;
};

export type Identity = {
  id: string;
  name: string;
  persona: string;
  avatar_ref: string | null;
  settings: Record<string, unknown>;
  version: number;
  updated_at: number;
};

export type ModelInfo = {
  id: string;
  label: string;
  provider: string;
  supports_streaming: boolean;
  supports_tools: boolean;
  available: boolean;
};

export type ModelsResponse = {
  configured: boolean;
  default_model: string | null;
  models: ModelInfo[];
};

export type ModelConfigResponse = {
  source: "db" | "env";
  configured: boolean;
  base_url: string | null;
  has_api_key: boolean;
  default_model: string | null;
  models: ModelInfo[];
};

export type UpdateModelConfigRequest = {
  base_url?: string | null;
  api_key?: string | null;
  clear_api_key?: boolean;
  models: string[];
  default_model?: string | null;
};

export type ProbeModelsRequest = {
  base_url: string;
  api_key?: string | null;
  use_saved_key?: boolean;
};

export type ProbeModelsResponse = {
  ok: boolean;
  models: ModelInfo[];
};

export type SessionMode = "normal" | "temporary";

export type Session = {
  id: string;
  identity_id: string;
  title: string;
  mode: SessionMode;
  is_main: boolean;
  archived_at: number | null;
  model_preference: string | null;
  allow_memory_read: boolean;
  cleared_before_seq: number;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  updated_seq: number;
};

export type MessageStatus = "streaming" | "completed" | "aborted" | "failed";

export type Message = {
  id: string;
  session_id: string;
  seq: number;
  role: "user" | "assistant" | "system";
  text: string;
  status: MessageStatus;
  model: string | null;
  request_id: string | null;
  activity_id: string | null;
  version: number;
  created_at: number;
  updated_at: number;
  updated_seq: number;
};

export type MessagesPage = {
  messages: Message[];
  next_cursor: number;
  has_more: boolean;
  latest_change_seq: number;
};

export type StreamMessageOptions = {
  signal?: AbortSignal;
  /** Last applied change cursor, used if disconnected before the first snapshot. */
  afterChange?: number;
  /** Number of reconnect attempts. Defaults to 3. */
  maxRetries?: number;
  retryDelayMs?: number;
};

export type SendMessageResponse = {
  user_message: Message;
  assistant_message: Message;
};

export type ActivityState =
  | "waiting_device"
  | "queued"
  | "running"
  | "needs_attention"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "unknown";

export type PendingApproval = {
  approval_id: string;
  task_id: string;
  run_id: string;
  expires_at: number;
  details?: unknown;
};

export type ActivitySummary = {
  id: string;
  session_id: string;
  source_message_id: string | null;
  title: string;
  goal: string;
  state: ActivityState;
  summary: string;
  progress: unknown;
  device_id: string | null;
  device_name: string | null;
  device_online: boolean;
  task_id: string | null;
  run_id: string | null;
  turn_id: string | null;
  pending_count: number;
  result_version: number;
  notify_on_complete: boolean;
  is_legacy: boolean;
  deleted_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
  updated_seq: number;
};

export type ActivityRun = {
  step_no: number;
  task_id: string;
  run_id: string;
  task_state: string;
  cursor: number;
  thread_id: string | null;
  turn_id: string | null;
  prompt: string;
  outcome: string | null;
  summary: string;
  artifacts: unknown;
  created_at: number;
  finished_at: number | null;
};

export type ActivityDetail = ActivitySummary & {
  done_criteria: string;
  constraints: string[];
  auth_scope: Record<string, unknown>;
  budget_max_runs: number;
  runs_used: number;
  artifacts: unknown;
  runs: ActivityRun[];
  pending: PendingApproval[];
  available_actions: string[];
};

export type ActivityAction =
  | { type: "respond"; approval_id: string; allow: boolean }
  | { type: "steer"; turn_id: string; text: string }
  | { type: "interrupt"; turn_id: string }
  | { type: "cancel" }
  | { type: "follow_up"; text: string };

export type ActivitiesPage = {
  activities: ActivitySummary[];
  latest_change_seq: number;
};

export type StreamEvent =
  | { event: "snapshot"; message: Message }
  | { event: "delta"; message_id: string; version: number; delta: string }
  | { event: "activity_linked"; message_id: string; activity_id: string }
  | { event: "done"; message: Message };

// ---------- Errors & helpers ----------

export class WireynApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "WireynApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// Only advance after the caller has durably stored every event on this page.
export function nextCursor(after: number, page: Snapshot): number {
  for (const { seq } of page.events) {
    if (seq !== after + 1) throw new Error("Missing event before " + seq);
    after = seq;
  }
  if (after > page.cursor) throw new Error("Cursor exceeds server history");
  return after;
}

// Merge incremental change-cursor updates without downgrading newer versions.
export function mergeByVersion<T extends { id: string; version: number }>(
  existing: T[],
  incoming: T[],
): T[] {
  const byId = new Map<string, T>();
  for (const item of [...existing, ...incoming]) {
    const prev = byId.get(item.id);
    if (!prev || item.version > prev.version) {
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

export function validateBaseUrl(base: string): string {
  const url = new URL(base);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  ) {
    throw new Error("Use HTTPS or loopback HTTP without embedded credentials");
  }
  return url.href.replace(/\/$/, "") + "/v" + VERSION;
}

export type CreateClientOptions = {
  fetch?: typeof fetch;
};

export function createClient(base: string, token: string, options: CreateClientOptions = {}) {
  const getFetch = () => options.fetch ?? globalThis.fetch;
  const prefix = validateBaseUrl(base);
  const item = (id: string) => "/tasks/" + encodeURIComponent(id);
  const sessionPath = (id: string) => "/sessions/" + encodeURIComponent(id);

  async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = "Bearer " + token;
    const init: RequestInit = { method, redirect: "error", headers, signal };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await getFetch()(prefix + path, init);
    if (!response.ok) {
      let code = "http_" + response.status;
      let message = "Wireyn HTTP " + response.status;
      let details: unknown;
      try {
        const json = (await response.json()) as {
          error?: { code?: string; message?: string; details?: unknown };
        };
        if (json?.error) {
          code = json.error.code ?? code;
          message = json.error.message ?? message;
          details = json.error.details;
        }
      } catch {
        // Ignore non-JSON error bodies.
      }
      throw new WireynApiError(response.status, code, message, details);
    }
    return response.json() as Promise<T>;
  }

  function qs(params: Record<string, string | number | boolean | undefined>): string {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) sp.set(k, String(v));
    }
    const str = sp.toString();
    return str ? "?" + str : "";
  }

  function streamMessageUrl(sessionId: string, messageId: string): string {
    return (
      prefix +
      sessionPath(sessionId) +
      "/messages/" +
      encodeURIComponent(messageId) +
      "/stream"
    );
  }

  function messages(sessionId: string, after_change = 0, limit = 100, signal?: AbortSignal) {
    return request<MessagesPage>(
      sessionPath(sessionId) + "/messages" + qs({ after_change, limit }),
      "GET",
      undefined,
      signal,
    );
  }

  async function* messagePages(sessionId: string, afterChange = 0, limit = 100, signal?: AbortSignal) {
    let cursor = afterChange;
    while (true) {
      const page = await messages(sessionId, cursor, limit, signal);
      const { next_cursor, has_more } = page;
      if (
        !Number.isSafeInteger(next_cursor) ||
        next_cursor < cursor ||
        (has_more && next_cursor === cursor)
      ) {
        throw new Error("Invalid message page cursor");
      }
      yield page;
      if (!has_more) return;
      cursor = next_cursor;
    }
  }

  async function* readStream(
    sessionId: string,
    messageId: string,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const response = await getFetch()(streamMessageUrl(sessionId, messageId), {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "text/event-stream",
      },
      signal: options?.signal,
    });
    if (!response.ok) {
      throw new WireynApiError(
        response.status,
        "stream_error",
        "Wireyn stream HTTP " + response.status,
      );
    }
    if (!response.body) {
      throw new WireynApiError(500, "stream_unsupported", "Response body is not readable");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read().catch((cause: unknown) => {
          options?.signal?.throwIfAborted();
          throw new WireynApiError(503, "stream_interrupted", "Stream read failed", cause);
        });
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const block = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const dataLines: string[] = [];
          for (const rawLine of block.split(/\r?\n/)) {
            if (rawLine.startsWith("data:")) {
              dataLines.push(rawLine.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            yield JSON.parse(dataLines.join("\n")) as StreamEvent;
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function* streamMessage(
    sessionId: string,
    messageId: string,
    options: StreamMessageOptions = {},
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const { signal, maxRetries = 3, retryDelayMs = 250 } = options;
    let cursor = options.afterChange ?? 0;
    let version = -1;
    let activityId: string | null = null;

    async function* connect(recover: boolean): AsyncGenerator<StreamEvent> {
      if (recover) {
        for await (const page of messagePages(sessionId, cursor, 100, signal)) {
          cursor = page.next_cursor;
          for (const message of page.messages) {
            if (message.id === messageId) yield { event: "snapshot", message };
          }
        }
      }
      yield* readStream(sessionId, messageId, options);
    }

    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        for await (const event of connect(attempt > 0)) {
          signal?.throwIfAborted();
          if (event.event === "delta") {
            if (event.message_id !== messageId || event.version <= version) continue;
            version = event.version;
          } else if (event.event === "activity_linked") {
            if (event.message_id !== messageId || event.activity_id === activityId) continue;
            activityId = event.activity_id;
          } else {
            const { message } = event;
            if (message.id !== messageId || message.session_id !== sessionId) continue;
            cursor = Math.max(cursor, message.updated_seq);
            if (message.version < version) continue;
            // A terminal event can share the version of the last snapshot or delta.
            if (event.event === "done" || message.status !== "streaming") {
              if (event.event === "snapshot" && message.version > version) yield event;
              yield { event: "done", message };
              return;
            }
            if (message.version === version) continue;
            version = message.version;
            activityId = message.activity_id;
          }
          yield event;
        }
        throw new WireynApiError(503, "stream_closed", "Stream ended before done");
      } catch (error) {
        signal?.throwIfAborted();
        const retryable = error instanceof WireynApiError
          ? error.code !== "stream_unsupported" &&
            (error.status >= 500 || error.status === 408 || error.status === 429)
          : error instanceof TypeError || (error instanceof Error && error.name === "NetworkError");
        if (!retryable || attempt >= maxRetries) throw error;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, Math.min(5000, retryDelayMs * 2 ** attempt));
        function abort() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }

  return {
    // P1 device & task endpoints
    pairing: () => request<{ code: string }>("/pairing", "POST"),
    devices: () => request<Device[]>("/devices"),
    revoke: (id: string) =>
      request<{ revoked: true }>("/devices/" + encodeURIComponent(id), "DELETE"),
    tasks: () => request<Task[]>("/tasks"),
    task: (id: string, after = 0) => request<Snapshot>(item(id) + "?after=" + after),
    submit: (device_id: string, request_id: string, prompt: string, workspace: string) =>
      request<{ task_id: string }>("/tasks", "POST", { device_id, request_id, prompt, workspace }),
    cancel: (id: string) => request<{ cancelled: true }>(item(id), "DELETE"),
    control: (id: string, request_id: string, command: Command) =>
      request<{ accepted: true }>(item(id) + "/actions", "POST", { request_id, command }),

    // P2 client credential management
    issueClientPairing: (scopes?: ClientScope[]) =>
      request<ClientPairingCode>(
        "/clients/pairing",
        "POST",
        scopes ? { scopes } : undefined,
      ),
    pairClient: (code: string, name: string) =>
      request<ClientPairResult>("/clients/pair", "POST", { code, name }),
    currentClient: () =>
      request<Pick<ClientPairResult, "client_id" | "name" | "scopes"> & { kind: "client" }>("/clients/me"),
    clients: () => request<ClientCredential[]>("/clients"),
    revokeClient: (id: string) =>
      request<{ revoked: true }>("/clients/" + encodeURIComponent(id), "DELETE"),

    // P2 identity & models
    identity: () => request<Identity>("/identity"),
    updateIdentity: (patch: Partial<Pick<Identity, "name" | "persona" | "avatar_ref" | "settings">>) =>
      request<Identity>("/identity", "PATCH", patch),
    models: () => request<ModelsResponse>("/models"),
    setDefaultModel: (model: string) =>
      request<{ default_model: string }>("/models/default", "PATCH", { model }),
    modelConfig: () => request<ModelConfigResponse>("/models/config"),
    updateModelConfig: (input: UpdateModelConfigRequest) =>
      request<ModelConfigResponse>("/models/config", "PUT", input),
    probeModels: (input: ProbeModelsRequest) =>
      request<ProbeModelsResponse>("/models/probe", "POST", input),

    // P2 sessions
    sessions: (params?: { mode?: SessionMode; include_archived?: boolean; q?: string }) =>
      request<Session[]>("/sessions" + qs(params ?? {})),
    createSession: (input: {
      mode?: SessionMode;
      title?: string;
      model_preference?: string;
      allow_memory_read?: boolean;
    }) => request<Session>("/sessions", "POST", input),
    updateSession: (
      id: string,
      patch: { title?: string; archived?: boolean; model_preference?: string | null },
    ) => request<Session>(sessionPath(id), "PATCH", patch),
    deleteSession: (id: string, options?: { abort_active?: boolean }) =>
      request<{ deleted: true }>(
        sessionPath(id) + qs({ abort_active: options?.abort_active }),
        "DELETE",
      ),
    clearSession: (id: string) => request<Session>(sessionPath(id) + "/clear", "POST"),

    // P2 messages & streaming
    messages,
    messagePages,
    sendMessage: (
      sessionId: string,
      input: { request_id: string; text: string; model?: string },
    ) => request<SendMessageResponse>(sessionPath(sessionId) + "/messages", "POST", input),
    abortMessage: (sessionId: string, messageId: string) =>
      request<Message>(
        sessionPath(sessionId) + "/messages/" + encodeURIComponent(messageId) + "/abort",
        "POST",
      ),
    streamMessageUrl,
    streamMessage,

    // P2 activities
    activities: (params?: {
      session_id?: string;
      state?: ActivityState;
      after_change?: number;
      include_deleted?: boolean;
      include_legacy?: boolean;
    }) => request<ActivitiesPage>("/activities" + qs(params ?? {})),
    activity: (id: string) =>
      request<ActivityDetail>("/activities/" + encodeURIComponent(id)),
    activityAction: (id: string, request_id: string, action: ActivityAction) =>
      request<ActivityDetail>("/activities/" + encodeURIComponent(id) + "/actions", "POST", {
        request_id,
        action,
      }),

    // Codex multi-root history browsing & idle session resume
    deviceThreads: (
      deviceId: string,
      params?: { cwd?: string; q?: string; refresh?: boolean },
    ) =>
      request<DeviceThreadsResponse>(
        "/devices/" + encodeURIComponent(deviceId) + "/threads" + qs(params ?? {}),
      ),
    deviceThreadDetail: (deviceId: string, threadId: string) =>
      request<ExternalThreadDetail>(
        "/devices/" +
          encodeURIComponent(deviceId) +
          "/threads/" +
          encodeURIComponent(threadId),
      ),
    resumeDeviceThread: (deviceId: string, threadId: string, input: ResumeThreadRequest) =>
      request<ActivityDetail>(
        "/devices/" +
          encodeURIComponent(deviceId) +
          "/threads/" +
          encodeURIComponent(threadId) +
          "/resume",
        "POST",
        input,
      ),
  };
}

export type WireynClient = ReturnType<typeof createClient>;
export { createMockFixtures } from "./mock.ts";
