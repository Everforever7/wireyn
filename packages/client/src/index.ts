export const VERSION = 1;

export type Device = {
  device_id: string;
  name: string;
  capabilities: string[];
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

// Only advance after the caller has durably stored every event on this page.
export function nextCursor(after: number, page: Snapshot): number {
  for (const { seq } of page.events) {
    if (seq !== after + 1) throw new Error("Missing event before " + seq);
    after = seq;
  }
  if (after > page.cursor) throw new Error("Cursor exceeds server history");
  return after;
}

export function createClient(base: string, token: string) {
  const url = new URL(base);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new Error("Use HTTPS or loopback HTTP without embedded credentials");
  }
  const prefix = url.href.replace(/\/$/, "") + "/v" + VERSION;
  const item = (id: string) => "/tasks/" + encodeURIComponent(id);

  async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(prefix + path, {
      method, redirect: "error",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Wireyn HTTP " + response.status);
    return response.json() as Promise<T>;
  }

  return {
    pairing: () => request<{ code: string }>("/pairing", "POST"),
    devices: () => request<Device[]>("/devices"),
    revoke: (id: string) => request<{ revoked: true }>("/devices/" + encodeURIComponent(id), "DELETE"),
    tasks: () => request<Task[]>("/tasks"),
    task: (id: string, after = 0) => request<Snapshot>(item(id) + "?after=" + after),
    submit: (device_id: string, request_id: string, prompt: string) =>
      request<{ task_id: string }>("/tasks", "POST", { device_id, request_id, prompt }),
    cancel: (id: string) => request<{ cancelled: true }>(item(id), "DELETE"),
    control: (id: string, request_id: string, command: Command) =>
      request<{ accepted: true }>(item(id) + "/actions", "POST", { request_id, command }),
  };
}
