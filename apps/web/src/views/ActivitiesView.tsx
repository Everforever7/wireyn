import { deviceStatus } from "../logic/format.ts";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityDetail, PendingApproval, WireynEvent } from "@wireyn/client";
import {
  approvalHasParameters,
  formatRelativeTime,
  formatRemainingSeconds,
  getActivityStatusMeta,
  groupActivities,
  isApprovalActionable,
  isApprovalAllowActionable,
} from "../logic/format.ts";
import { useWireyn } from "../store/WireynProvider.tsx";

type ActivitiesViewProps = {
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onOpenMenu: () => void;
  onOpenSession: (sessionId: string) => void;
};

type ActivityVersion = Pick<ActivityDetail, "id" | "version" | "updated_seq" | "updated_at">;

function compareActivityVersions(next: ActivityVersion, current: ActivityVersion): number {
  if (next.version !== current.version) return next.version - current.version;
  if (next.updated_seq !== current.updated_seq) {
    return next.updated_seq - current.updated_seq;
  }
  return next.updated_at - current.updated_at;
}

function isOlderActivityDetail(next: ActivityDetail, current: ActivityDetail): boolean {
  return next.id !== current.id || compareActivityVersions(next, current) < 0;
}

function ApprovalPanel({
  approval,
  detail,
  scopes,
  nowSec,
  busy,
  onRespond,
}: {
  approval: PendingApproval;
  detail: ActivityDetail;
  scopes: ReturnType<typeof useWireyn>["connection"] extends infer C
    ? C extends { scopes: infer S }
      ? S
      : never
    : never;
  nowSec: number;
  busy: boolean;
  onRespond: (approvalId: string, allow: boolean) => void;
}) {
  const canAct = isApprovalActionable(approval, detail.available_actions, scopes, nowSec);
  const canAllow = isApprovalAllowActionable(approval, detail.available_actions, scopes, nowSec);
  const hasParams = approvalHasParameters(approval);

  return (
    <div className="approval-card">
      <div className="row-between">
        <strong style={{ color: "var(--wireyn-status-attention)" }}>等待你的审批</strong>
        <span className="pill pill-attention">
          {formatRemainingSeconds(approval.expires_at, nowSec)}
        </span>
      </div>
      <div className="muted" style={{ color: "var(--wireyn-text)" }}>
        目标设备：{detail.device_name || detail.device_id || "未知"}
      </div>
      <pre className="pre-json">
        {approval.details ? JSON.stringify(approval.details, null, 2) : "（未提供动作参数）"}
      </pre>
      {!hasParams ? (
        <div className="muted" style={{ color: "var(--wireyn-status-danger)" }}>
          缺少具体操作参数，已禁用「允许一次」，仍可选择拒绝。
        </div>
      ) : null}
      {!scopes.includes("approve") ? (
        <div className="muted">当前客户端缺少 approve 权限，仅可查看。</div>
      ) : canAct ? (
        <div className="row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!canAllow || busy}
            onClick={() => onRespond(approval.approval_id, true)}
          >
            允许一次
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={busy}
            onClick={() => onRespond(approval.approval_id, false)}
          >
            拒绝
          </button>
        </div>
      ) : (
        <div className="muted">该审批已过期或已被处理。</div>
      )}
    </div>
  );
}

export function ActivitiesView({
  selectedId,
  onSelect,
  onOpenMenu,
  onOpenSession,
}: ActivitiesViewProps) {
  const {
    devices,
    devicesFresh,
    activities,
    sessions,
    connection,
    isDemo,
    refreshActivities,
    loadActivityDetail,
    loadTaskEvents,
    performActivityAction,
  } = useWireyn();

  const [sessionFilter, setSessionFilter] = useState<string>("all");
  const [detail, setDetail] = useState<ActivityDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [eventsByTask, setEventsByTask] = useState<
    Record<string, { items: { seq: number; event: WireynEvent }[]; nextAfter: number }>
  >({});
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const selectedIdRef = useRef(selectedId);
  const detailRef = useRef<ActivityDetail | null>(detail);
  const detailRequestRef = useRef(0);
  const actionInFlightRef = useRef(false);
  const eventsRequestRef = useRef<Record<string, number>>({});

  selectedIdRef.current = selectedId;
  detailRef.current = detail;

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const filtered = useMemo(() => {
    if (sessionFilter === "all") return activities;
    return activities.filter((a) => a.session_id === sessionFilter);
  }, [activities, sessionFilter]);

  const groups = useMemo(() => groupActivities(filtered), [filtered]);
  const selectedActivity = useMemo(
    () => activities.find((activity) => activity.id === selectedId) ?? null,
    [activities, selectedId],
  );

  const refreshDetail = useCallback(
    async (id: string, clearCurrent = false) => {
      if (selectedIdRef.current !== id) return;
      const request = ++detailRequestRef.current;
      if (clearCurrent) {
        setDetail(null);
      }
      setLoadingDetail(true);
      try {
        const d = await loadActivityDetail(id);
        if (
          request !== detailRequestRef.current ||
          selectedIdRef.current !== id ||
          d.id !== id
        ) {
          return;
        }
        setDetail((current) => {
          if (
            selectedIdRef.current !== id ||
            (current && isOlderActivityDetail(d, current))
          ) {
            return current;
          }
          return d;
        });
      } catch {
        if (request === detailRequestRef.current && selectedIdRef.current === id) {
          setDetail(null);
        }
      } finally {
        if (request === detailRequestRef.current && selectedIdRef.current === id) {
          setLoadingDetail(false);
        }
      }
    },
    [loadActivityDetail],
  );

  useEffect(() => {
    ++detailRequestRef.current;
    eventsRequestRef.current = {};
    setEventsByTask({});
    setDetail(null);
    setLoadingDetail(false);
    setNote("");
    setActionError(null);
    if (!selectedId) {
      return;
    }
    void refreshDetail(selectedId, true);
  }, [selectedId, refreshDetail]);

  useEffect(() => {
    if (
      !selectedId ||
      !selectedActivity ||
      !detail ||
      detail.id !== selectedId ||
      compareActivityVersions(selectedActivity, detail) <= 0
    ) {
      return;
    }
    void refreshDetail(selectedId);
  }, [detail, refreshDetail, selectedActivity, selectedId]);

  const actionsDisabled = busy || loadingDetail || Boolean(
    selectedActivity && detail && compareActivityVersions(selectedActivity, detail) > 0,
  );

  const scopes = useMemo(
    () =>
      isDemo
        ? (["chat", "activity", "approve", "devices:read", "devices:manage", "clients:manage"] as const)
        : (connection?.scopes ?? []),
    [connection?.scopes, isDemo],
  );

  const handleAction = async (
    action: Parameters<typeof performActivityAction>[1],
    expected: {
      activityId: string;
      approvalId?: string;
      turnId?: string;
    },
  ) => {
    const current = detailRef.current;
    if (
      actionInFlightRef.current ||
      loadingDetail ||
      (selectedActivity && current && compareActivityVersions(selectedActivity, current) > 0) ||
      !current ||
      selectedIdRef.current !== expected.activityId ||
      current.id !== expected.activityId
    ) {
      return;
    }
    if (
      expected.approvalId &&
      !current.pending.some((approval) => approval.approval_id === expected.approvalId)
    ) {
      void refreshDetail(expected.activityId);
      return;
    }
    if (expected.turnId && current.turn_id !== expected.turnId) {
      void refreshDetail(expected.activityId);
      return;
    }

    actionInFlightRef.current = true;
    ++detailRequestRef.current;
    setBusy(true);
    setActionError(null);
    try {
      const updated = await performActivityAction(expected.activityId, action);
      if (
        selectedIdRef.current === expected.activityId &&
        updated.id === expected.activityId
      ) {
        setDetail((current) =>
          current && isOlderActivityDetail(updated, current) ? current : updated,
        );
        if (action.type === "steer" || action.type === "follow_up") {
          setNote((draft) => draft.trim() === action.text ? "" : draft);
        }
      }
    } catch (err) {
      if (selectedIdRef.current === expected.activityId) {
        setActionError(err instanceof Error ? err.message : "提交失败，请核对活动状态后重试");
        await refreshDetail(expected.activityId, true);
      }
    } finally {
      actionInFlightRef.current = false;
      setBusy(false);
    }
  };

  const handleLoadEvents = async (activityId: string, taskId: string) => {
    if (selectedIdRef.current !== activityId) return;
    const request = (eventsRequestRef.current[taskId] ?? 0) + 1;
    eventsRequestRef.current[taskId] = request;
    const prev = eventsByTask[taskId] ?? { items: [], nextAfter: 0 };
    const res = await loadTaskEvents(taskId, prev.nextAfter).catch((err) => {
      if (selectedIdRef.current === activityId && eventsRequestRef.current[taskId] === request) {
        setActionError(err instanceof Error ? err.message : "加载执行记录失败");
      }
      return null;
    });
    if (!res) return;
    if (
      selectedIdRef.current !== activityId ||
      eventsRequestRef.current[taskId] !== request
    ) {
      return;
    }
    const seen = new Set(prev.items.map((e) => e.seq));
    const merged = [...prev.items, ...res.events.filter((e) => !seen.has(e.seq))].sort(
      (a, b) => a.seq - b.seq,
    );
    setEventsByTask((cur) => ({
      ...cur,
      [taskId]: { items: merged, nextAfter: res.nextAfter },
    }));
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="icon-btn mobile-menu-btn"
            aria-label="打开侧栏"
            onClick={onOpenMenu}
          >
            ☰
          </button>
          <span className="topbar-title">活动</span>
        </div>
        <div className="topbar-right">
          <select
            className="select"
            style={{ width: "auto", padding: "5px 10px" }}
            value={sessionFilter}
            aria-label="按来源会话筛选"
            onChange={(e) => setSessionFilter(e.target.value)}
          >
            <option value="all">全部普通会话</option>
            {sessions
              .filter((s) => s.mode === "normal")
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.is_main ? "主对话" : s.title}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void refreshActivities()}
          >
            刷新
          </button>
        </div>
      </header>

      <div className="split-view">
        <div className={`split-list-pane ${selectedId ? "has-selection" : ""}`}>
          {groups.length === 0 ? (
            <div className="empty-state">暂无活动记录</div>
          ) : (
            groups.map((group) => (
              <div key={group.key}>
                <h3 className="group-heading">{group.title}</h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  {group.items.map((item) => {
                    const meta = getActivityStatusMeta(item.state);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`activity-row ${selectedId === item.id ? "active" : ""}`}
                        onClick={() => onSelect(item.id)}
                        aria-label={`${item.title}，${meta.accessibilityLabel}`}
                      >
                        <span
                          className={`activity-icon pill-${meta.tone}`}
                          aria-hidden="true"
                        >
                          {meta.icon}
                        </span>
                        <div className="activity-row-body">
                          <div className="activity-row-title">{item.title}</div>
                          <div className="activity-row-sub">
                            {item.summary || meta.label}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        <div className={`split-detail-pane ${selectedId ? "" : "no-selection"}`}>
          {actionError && <div role="alert" className="banner banner-error">{actionError}</div>}
          {!selectedId ? (
            <div className="empty-state">选择左侧一条活动查看目标、审批与执行记录</div>
          ) : loadingDetail && !detail ? (
            <div className="empty-state">正在加载活动详情…</div>
          ) : !detail || detail.id !== selectedId ? (
            <div className="empty-state">无法加载该活动详情</div>
          ) : (
            <>
              <div className="row-between">
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm mobile-back-btn"
                    onClick={() => onSelect(null)}
                  >
                    ← 返回列表
                  </button>
                  <span
                    className={`pill pill-${getActivityStatusMeta(detail.state).tone}`}
                  >
                    {getActivityStatusMeta(detail.state).icon}{" "}
                    {getActivityStatusMeta(detail.state).label}
                  </span>
                </div>
                <div className="row">
                  {detail.session_id && scopes.includes("chat") ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onOpenSession(detail.session_id)}
                    >
                      回到来源会话
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void refreshDetail(detail.id)}
                  >
                    刷新状态
                  </button>
                </div>
              </div>

              <div className="card">
                <h2 className="card-title">{detail.title}</h2>
                <p className="card-subtitle">{detail.goal}</p>
                {detail.summary ? (
                  <div style={{ fontSize: "var(--wireyn-text-caption)" }}>
                    <strong>当前进展：</strong>
                    {detail.summary}
                  </div>
                ) : null}
                <div className="row muted">
                  <span>
                    设备：{detail.device_name || detail.device_id || "未指定"}（
                    {deviceStatus(devices.find((d) => d.device_id === detail.device_id), devicesFresh)}）
                  </span>
                  <span>·</span>
                  <span>
                    执行次数：{detail.runs_used}/{detail.budget_max_runs}
                  </span>
                  <span>·</span>
                  <span>更新于 {formatRelativeTime(detail.updated_at, nowSec)}</span>
                </div>
              </div>

              {detail.pending.map((ap) => (
                <ApprovalPanel
                  key={ap.approval_id}
                  approval={ap}
                  detail={detail}
                  scopes={[...scopes]}
                  nowSec={nowSec}
                  busy={actionsDisabled}
                  onRespond={(approvalId, allow) =>
                    void handleAction(
                      { type: "respond", approval_id: approvalId, allow },
                      { activityId: detail.id, approvalId },
                    )
                  }
                />
              ))}

              <div className="card">
                <h3 className="card-title">操作与补充指令</h3>
                <div className="field">
                  <textarea
                    className="textarea"
                    placeholder={
                      detail.available_actions.includes("steer")
                        ? "向当前运行补充指令…"
                        : "补充说明或发起下一步追问…"
                    }
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </div>
                <div className="row">
                  {detail.available_actions.includes("steer") && detail.turn_id ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!note.trim() || actionsDisabled}
                      onClick={() =>
                        void handleAction(
                          {
                            type: "steer",
                            turn_id: detail.turn_id!,
                            text: note.trim(),
                          },
                          { activityId: detail.id, turnId: detail.turn_id! },
                        )
                      }
                    >
                      发送补充指令
                    </button>
                  ) : null}
                  {detail.available_actions.includes("follow_up") ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!note.trim() || actionsDisabled}
                      onClick={() =>
                        void handleAction(
                          { type: "follow_up", text: note.trim() },
                          { activityId: detail.id },
                        )
                      }
                    >
                      继续追问
                    </button>
                  ) : null}
                  {detail.available_actions.includes("cancel") ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={actionsDisabled}
                      onClick={() =>
                        void handleAction({ type: "cancel" }, { activityId: detail.id })
                      }
                    >
                      取消排队
                    </button>
                  ) : null}
                  {detail.available_actions.includes("interrupt") && detail.turn_id ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={actionsDisabled}
                      onClick={() =>
                        void handleAction(
                          { type: "interrupt", turn_id: detail.turn_id! },
                          { activityId: detail.id, turnId: detail.turn_id! },
                        )
                      }
                    >
                      请求中断
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="card">
                <h3 className="card-title">执行记录</h3>
                {detail.runs.length === 0 ? (
                  <p className="muted" style={{ margin: 0 }}>
                    暂无执行记录
                  </p>
                ) : (
                  detail.runs.map((run) => {
                    const loaded = eventsByTask[run.task_id];
                    return (
                      <div key={run.task_id} className="list-item" style={{ flexDirection: "column" }}>
                        <div className="row-between" style={{ width: "100%" }}>
                          <strong style={{ fontSize: "var(--wireyn-text-caption)" }}>
                            步骤 #{run.step_no} · {run.task_state}
                          </strong>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              void handleLoadEvents(detail.id, run.task_id)
                            }
                          >
                            {loaded ? "加载后续事件" : "查看原始事件"}
                          </button>
                        </div>
                        <div className="muted">{run.summary || run.prompt}</div>
                        {loaded && loaded.items.length > 0 ? (
                          <pre className="pre-json" style={{ width: "100%" }}>
                            {loaded.items
                              .map((e) => `#${e.seq} ${JSON.stringify(e.event)}`)
                              .join("\n")}
                          </pre>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
