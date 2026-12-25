import type {
  ActivityState,
  ActivitySummary,
  ClientScope,
  ExternalThreadSummary,
  PendingApproval,
  Session,
} from "@wireyn/client";

export type StatusTone = "attention" | "running" | "success" | "danger" | "muted";

export type ActivityStatusMeta = {
  icon: string;
  label: string;
  accessibilityLabel: string;
  tone: StatusTone;
};

export function getActivityStatusMeta(state: ActivityState): ActivityStatusMeta {
  switch (state) {
    case "needs_attention":
      return {
        icon: "!",
        label: "需要处理",
        accessibilityLabel: "状态：需要处理",
        tone: "attention",
      };
    case "running":
      return {
        icon: "◌",
        label: "进行中",
        accessibilityLabel: "状态：进行中",
        tone: "running",
      };
    case "queued":
      return {
        icon: "◷",
        label: "排队中",
        accessibilityLabel: "状态：排队中",
        tone: "muted",
      };
    case "waiting_device":
      return {
        icon: "◷",
        label: "等待设备",
        accessibilityLabel: "状态：等待设备上线",
        tone: "muted",
      };
    case "completed":
      return {
        icon: "✓",
        label: "已完成",
        accessibilityLabel: "状态：已完成",
        tone: "success",
      };
    case "failed":
      return {
        icon: "✕",
        label: "执行失败",
        accessibilityLabel: "状态：执行失败",
        tone: "danger",
      };
    case "interrupted":
      return {
        icon: "⊘",
        label: "已中断",
        accessibilityLabel: "状态：已中断",
        tone: "muted",
      };
    case "cancelled":
      return {
        icon: "−",
        label: "已取消",
        accessibilityLabel: "状态：已取消",
        tone: "muted",
      };
    case "unknown":
      return {
        icon: "?",
        label: "结果待确认",
        accessibilityLabel: "状态：结果待确认",
        tone: "attention",
      };
  }
}

export type ActivityGroupKey = "needs_attention" | "in_progress" | "finished";

export type ActivityGroup = {
  key: ActivityGroupKey;
  title: string;
  items: ActivitySummary[];
};

export function groupActivities(activities: ActivitySummary[]): ActivityGroup[] {
  const needsAttention: ActivitySummary[] = [];
  const inProgress: ActivitySummary[] = [];
  const finished: ActivitySummary[] = [];

  for (const act of activities) {
    if (act.deleted_at !== null) continue;
    if (act.state === "needs_attention") {
      needsAttention.push(act);
    } else if (
      act.state === "running" ||
      act.state === "queued" ||
      act.state === "waiting_device"
    ) {
      inProgress.push(act);
    } else {
      finished.push(act);
    }
  }

  const byUpdatedDesc = (a: ActivitySummary, b: ActivitySummary) =>
    b.updated_at - a.updated_at || b.updated_seq - a.updated_seq;

  needsAttention.sort(byUpdatedDesc);
  inProgress.sort(byUpdatedDesc);
  finished.sort(byUpdatedDesc);

  const groups: ActivityGroup[] = [];
  if (needsAttention.length > 0) {
    groups.push({ key: "needs_attention", title: "需要处理", items: needsAttention });
  }
  if (inProgress.length > 0) {
    groups.push({ key: "in_progress", title: "进行中", items: inProgress });
  }
  if (finished.length > 0) {
    groups.push({ key: "finished", title: "已结束", items: finished });
  }
  return groups;
}

export type SessionGroup = {
  key: "temporary" | "today" | "week" | "older";
  title: string;
  items: Session[];
};

export function groupSessionsByRecency(
  sessions: Session[],
  nowSec = Math.floor(Date.now() / 1000),
): { main: Session | null; groups: SessionGroup[] } {
  let main: Session | null = null;
  const temporary: Session[] = [];
  const today: Session[] = [];
  const week: Session[] = [];
  const older: Session[] = [];

  const sorted = [...sessions]
    .filter((s) => s.archived_at === null)
    .sort((a, b) => b.updated_at - a.updated_at || b.updated_seq - a.updated_seq);

  for (const s of sorted) {
    if (s.is_main) {
      main = s;
      continue;
    }
    if (s.mode === "temporary") {
      temporary.push(s);
      continue;
    }
    const age = nowSec - s.updated_at;
    if (age <= 86_400) {
      today.push(s);
    } else if (age <= 7 * 86_400) {
      week.push(s);
    } else {
      older.push(s);
    }
  }

  const groups: SessionGroup[] = [];
  if (temporary.length > 0) groups.push({ key: "temporary", title: "临时会话", items: temporary });
  if (today.length > 0) groups.push({ key: "today", title: "今天", items: today });
  if (week.length > 0) groups.push({ key: "week", title: "近 7 天", items: week });
  if (older.length > 0) groups.push({ key: "older", title: "更早", items: older });
  return { main, groups };
}

export function isApprovalActionable(
  approval: PendingApproval,
  availableActions: string[],
  scopes: ClientScope[],
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!scopes.includes("approve")) return false;
  if (!availableActions.includes("respond")) return false;
  return approval.expires_at > nowSec;
}

export function approvalHasParameters(approval: PendingApproval): boolean {
  const details = approval.details;
  if (details === null || typeof details !== "object" || Array.isArray(details)) {
    return false;
  }
  const values = details as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(values, "params")) {
    return typeof values.command === "string" && !!values.command.trim();
  }
  return (
    typeof values.method === "string" &&
    !!values.method.trim() &&
    values.params !== null &&
    typeof values.params === "object" &&
    !Array.isArray(values.params) &&
    Object.keys(values.params).length > 0
  );
}

export function isApprovalAllowActionable(
  approval: PendingApproval,
  availableActions: string[],
  scopes: ClientScope[],
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  return (
    approvalHasParameters(approval) &&
    isApprovalActionable(approval, availableActions, scopes, nowSec)
  );
}

export function formatRemainingSeconds(
  expiresAt: number,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const diff = Math.max(0, expiresAt - nowSec);
  if (diff === 0) return "已过期";
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return m > 0 ? `剩余 ${m} 分 ${s} 秒` : `剩余 ${s} 秒`;
}

export function formatRelativeTime(
  unixSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  if (!unixSec) return "未知";
  const diff = Math.max(0, nowSec - unixSec);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86_400)} 天前`;
}

export type ProjectThreadGroup = {
  cwd: string;
  name: string;
  items: ExternalThreadSummary[];
};

export function groupThreadsByProject(
  threads: ExternalThreadSummary[],
): ProjectThreadGroup[] {
  const byCwd = new Map<string, ExternalThreadSummary[]>();
  for (const th of threads) {
    const existing = byCwd.get(th.cwd);
    if (existing) existing.push(th);
    else byCwd.set(th.cwd, [th]);
  }
  const groups: ProjectThreadGroup[] = [];
  for (const [cwd, items] of byCwd.entries()) {
    items.sort((a, b) => b.updated_at - a.updated_at);
    const parts = cwd.split(/[\\/]/).filter(Boolean);
    const name = parts[parts.length - 1] ?? cwd;
    groups.push({ cwd, name, items });
  }
  groups.sort((a, b) => {
    const aMax = a.items[0]?.updated_at ?? 0;
    const bMax = b.items[0]?.updated_at ?? 0;
    return bMax - aMax;
  });
  return groups;
}

export function randomRequestId(prefix = "req"): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const withoutV1 = trimmed.replace(/\/v1$/i, "");
  return withoutV1.replace(/\/+$/, "");
}

export function parseQrPairingPayload(input: string): {
  serverUrl?: string;
  code: string;
} {
  const trimmed = input.trim();
  if (!trimmed) return { code: "" };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj && typeof obj.code === "string") {
      return {
        serverUrl: typeof obj.server === "string" ? normalizeServerUrl(obj.server) : undefined,
        code: obj.code.trim(),
      };
    }
  } catch {
    // Plain pairing code fallback.
  }
  return { code: trimmed };
}

export function deviceStatus(device: { revoked: boolean; online: boolean } | undefined, fresh: boolean) {
  if (device?.revoked) return "已撤销";
  if (!device || !fresh) return "状态未知";
  return device.online ? "在线" : "离线";
}
