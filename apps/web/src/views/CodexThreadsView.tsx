import { deviceStatus } from "../logic/format.ts";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  WireynApiError,
  type DeviceThreadsResponse,
  type ExternalThreadDetail,
} from "@wireyn/client";
import {
  formatRelativeTime,
  groupThreadsByProject,
  randomRequestId,
} from "../logic/format.ts";
import { useWireyn } from "../store/WireynProvider.tsx";

type CodexThreadsViewProps = {
  onOpenMenu: () => void;
  onOpenActivity: (activityId: string) => void;
};

export function CodexThreadsView({
  onOpenMenu,
  onOpenActivity,
}: CodexThreadsViewProps) {
  const {
    devices,
    devicesFresh,
    activeSession,
    hasScope,
    loadDeviceThreads,
    loadDeviceThreadDetail,
    resumeDeviceThread,
  } = useWireyn();

  const historyDevices = useMemo(
    () =>
      devices.filter((d) => !d.revoked && d.capabilities.includes("history")),
    [devices],
  );
  const canBrowseHistory = hasScope("devices:read") && hasScope("activity");

  const [deviceId, setDeviceId] = useState<string>("");
  const [cwdFilter, setCwdFilter] = useState<string>("");
  const [query, setQuery] = useState("");
  const [resp, setResp] = useState<DeviceThreadsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [loadedThread, setLoadedThread] = useState<{
    device: string; data: ExternalThreadDetail;
  } | null>(null);
  const detail = loadedThread?.device === deviceId && loadedThread.data.summary.thread_id === selectedThreadId
    ? loadedThread.data : null;
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>(
    {},
  );
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const threadsRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const resumeInFlightRef = useRef(false);


  const selectedDevice = devices.find((d) => d.device_id === deviceId);
  const resumeUnavailable = Boolean(
    !selectedDevice ||
    selectedDevice.revoked ||
    !selectedDevice.capabilities.includes("history") ||
    !selectedDevice.capabilities.includes("resume"),
  );
  const draftKey =
    deviceId && selectedThreadId
      ? JSON.stringify([deviceId, selectedThreadId, activeSession?.id])
      : "";
  const prompt = draftKey ? (draftsByThread[draftKey] ?? "") : "";
  const detailMatchesSelection = Boolean(
    detail && selectedThreadId && detail.summary.thread_id === selectedThreadId,
  );
  const canResume =
    canBrowseHistory &&
    activeSession?.mode === "normal" &&
    !resumeUnavailable &&
    detailMatchesSelection;

  const updatePrompt = (value: string) => {
    if (!draftKey) return;
    setDraftsByThread((current) => ({
      ...current,
      [draftKey]: value,
    }));
  };

  useEffect(() => {
    if (!canBrowseHistory) {
      if (deviceId) setDeviceId("");
      setSelectedThreadId(null);
      return;
    }
    if (
      deviceId &&
      historyDevices.some((device) => device.device_id === deviceId)
    ) {
      return;
    }
    const preferred =
      historyDevices.find(
        (d) => devicesFresh && d.online && d.capabilities.includes("history"),
      ) ?? historyDevices[0];
    const nextDeviceId = preferred?.device_id ?? "";
    if (deviceId !== nextDeviceId) {
      setDeviceId(nextDeviceId);
      setCwdFilter("");
    }
    setSelectedThreadId(null);
  }, [canBrowseHistory, deviceId, devicesFresh, historyDevices]);

  const fetchThreads = useCallback(
    async (refresh = false) => {
      const requestId = ++threadsRequestRef.current;
      if (!deviceId || !canBrowseHistory) {
        setResp(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setResp(null);
      setError(null);
      try {
        const data = await loadDeviceThreads(deviceId, {
          cwd: cwdFilter || undefined,
          q: query.trim() || undefined,
          refresh,
        });
        if (threadsRequestRef.current !== requestId) return;
        setResp(data);
      } catch (err) {
        if (threadsRequestRef.current !== requestId) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (threadsRequestRef.current === requestId) setLoading(false);
      }
    },
    [deviceId, cwdFilter, query, canBrowseHistory, loadDeviceThreads],
  );

  useEffect(() => {
    void fetchThreads(false);
  }, [fetchThreads]);

  useEffect(() => {
    const requestId = ++detailRequestRef.current;
    setLoadedThread(null);
    setLoadingDetail(false);
    if (!canBrowseHistory || !deviceId || !selectedThreadId) {
      return;
    }
    setLoadingDetail(true);
    setError(null);
    let active = true;
    void loadDeviceThreadDetail(deviceId, selectedThreadId)
      .then((loaded) => {
        if (!active || detailRequestRef.current !== requestId) {
          return;
        }
        if (loaded.summary.thread_id !== selectedThreadId) {
          throw new Error("服务端返回了与其他线程不匹配的会话详情");
        }
        setLoadedThread({ device: deviceId, data: loaded });
      })
      .catch((err) => {
        if (active && detailRequestRef.current === requestId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active && detailRequestRef.current === requestId) {
          setLoadingDetail(false);
        }
      });
    return () => {
      active = false;
    };
  }, [canBrowseHistory, deviceId, selectedThreadId, loadDeviceThreadDetail]);

  const groups = useMemo(
    () => groupThreadsByProject(resp?.threads ?? []),
    [resp?.threads],
  );

  const handleResume = async () => {
    if (resumeInFlightRef.current) return;
    const targetDeviceId = deviceId;
    const targetThreadId = selectedThreadId;
    const targetSessionId = activeSession?.id;
    const targetDetail = detail;
    const text = prompt.trim();
    const targetDraftKey = draftKey;
    if (
      !canResume ||
      !targetDeviceId ||
      !targetThreadId ||
      !targetSessionId ||
      !targetDetail ||
      targetDetail.summary.thread_id !== targetThreadId ||
      !text
    ) {
      return;
    }

    // The connection provider retains this ID across retries and view changes.
    const requestId = randomRequestId("resume");
    resumeInFlightRef.current = true;
    setResuming(true);
    setError(null);

    try {
      const forceIfActive = Boolean(targetDetail.summary.active_warning);
      if (
        forceIfActive &&
        !window.confirm(
          "该 Codex 会话可能仍在目标设备上运行。仍要强制续聊吗？（节点确认仍在执行时仍会拒绝写入。）",
        )
      ) {
        return;
      }

      let activity;
      try {
        activity = await resumeDeviceThread(targetDeviceId, targetThreadId, {
          request_id: requestId,
          prompt: text,
          session_id: targetSessionId,
          force_if_active: forceIfActive,
          notify_on_complete: true,
        });
      } catch (err) {
        if (
          forceIfActive ||
          !(err instanceof WireynApiError) ||
          err.code !== "thread_possibly_active"
        ) {
          throw err;
        }
        const proceed = window.confirm(
          "该 Codex 会话可能仍在目标设备上运行。仍要强制续聊吗？（节点确认仍在执行时仍会拒绝写入。）",
        );
        if (!proceed) return;
        activity = await resumeDeviceThread(targetDeviceId, targetThreadId, {
          request_id: requestId,
          prompt: text,
          session_id: targetSessionId,
          force_if_active: true,
          notify_on_complete: true,
        });
      }

      setDraftsByThread((current) => {
        if (!(targetDraftKey in current)) return current;
        const next = { ...current };
        delete next[targetDraftKey];
        return next;
      });
      onOpenActivity(activity.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      resumeInFlightRef.current = false;
      setResuming(false);
    }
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
          <span className="topbar-title">项目会话</span>
        </div>
        <div className="topbar-right">
          {canBrowseHistory && historyDevices.length > 0 ? (
            <select
              className="select"
              style={{ width: "auto", padding: "5px 10px" }}
              value={deviceId}
              aria-label="选择设备节点"
              disabled={resuming}
              onChange={(e) => {
                setDeviceId(e.target.value);
                setCwdFilter("");
                setSelectedThreadId(null);
              }}
            >
              {historyDevices.map((d) => (
                <option key={d.device_id} value={d.device_id}>
                  {d.name}（{deviceStatus(d, devicesFresh)}）
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="btn btn-sm"
            disabled={!canBrowseHistory || !deviceId || loading}
            onClick={() => void fetchThreads(true)}
          >
            {loading ? "刷新中…" : "刷新历史"}
          </button>
        </div>
      </header>

      {error ? (
        <div className="banner banner-error">
          <span>{error}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setError(null)}
          >
            关闭
          </button>
        </div>
      ) : null}

      <div className="split-view">
        <div
          className={`split-list-pane ${selectedThreadId ? "has-selection" : ""}`}
        >
          <input
            type="search"
            className="input"
            placeholder="搜索历史会话标题或预览…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedThreadId(null);
            }}
          />
          {resp && resp.workspaces.length > 0 ? (
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className={`chip ${cwdFilter === "" ? "active" : ""}`}
                onClick={() => {
                  setCwdFilter("");
                  setSelectedThreadId(null);
                }}
              >
                全部目录
              </button>
              {resp.workspaces.map((ws) => (
                <button
                  key={ws.path}
                  type="button"
                  className={`chip ${cwdFilter === ws.path ? "active" : ""}`}
                  onClick={() => {
                    setCwdFilter(ws.path);
                    setSelectedThreadId(null);
                  }}
                  title={ws.path}
                >
                  {ws.name}
                </button>
              ))}
            </div>
          ) : null}

          {!canBrowseHistory ? (
            <div className="empty-state">当前凭据无查看项目历史的权限</div>
          ) : historyDevices.length === 0 ? (
            <div className="empty-state">
              暂无可浏览历史的设备节点，或节点能力尚未启用
            </div>
          ) : groups.length === 0 ? (
            <div className="empty-state">
              {loading ? "正在读取项目历史…" : "暂无可浏览的授权项目会话"}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.cwd}>
                <h3 className="group-heading" title={group.cwd}>
                  {group.name}
                </h3>
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 4 }}
                >
                  {group.items.map((th) => (
                    <button
                      key={th.thread_id}
                      type="button"
                      className={`activity-row ${
                        selectedThreadId === th.thread_id ? "active" : ""
                      }`}
                      disabled={resuming}
                      onClick={() => {
                        setError(null);
                        setSelectedThreadId(th.thread_id);
                      }}
                    >
                      <div className="activity-row-body">
                        <div className="row-between">
                          <span className="activity-row-title">
                            {th.title || th.preview || th.thread_id}
                          </span>
                          {th.active_warning ? (
                            <span className="pill pill-attention">
                              可能活跃
                            </span>
                          ) : null}
                        </div>
                        <div className="activity-row-sub">
                          {formatRelativeTime(th.updated_at)}
                          {th.git_branch ? ` · ${th.git_branch}` : ""}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>

        <div
          className={`split-detail-pane ${selectedThreadId ? "" : "no-selection"}`}
        >
          {!selectedThreadId ? (
            <div className="empty-state">
              选择左侧一条项目会话查看详情并续聊
            </div>
          ) : loadingDetail ? (
            <div className="empty-state">正在按需从设备节点读取会话记录…</div>
          ) : !detail ? (
            <div className="empty-state">暂无可显示的会话内容</div>
          ) : (
            <>
              <div className="row-between">
                <button
                  type="button"
                  className="btn btn-sm mobile-back-btn"
                  onClick={() => setSelectedThreadId(null)}
                >
                  ← 返回列表
                </button>
                <span className="muted">{detail.summary.cwd}</span>
              </div>

              <div className="card">
                <div className="row-between">
                  <h2 className="card-title">
                    {detail.summary.title || detail.summary.thread_id}
                  </h2>
                  {detail.summary.active_warning ? (
                    <span className="pill pill-attention">可能活跃</span>
                  ) : (
                    <span className="pill pill-muted">
                      {detail.summary.status}
                    </span>
                  )}
                </div>
                <div className="muted">
                  来源：{detail.summary.originator || "Codex"} · 更新于{" "}
                  {formatRelativeTime(detail.summary.updated_at)}
                  {detail.summary.model
                    ? ` · 模型 ${detail.summary.model}`
                    : ""}
                </div>
              </div>

              <div className="card">
                <h3 className="card-title">续聊此会话</h3>
                {canResume ? (
                  <>
                    <p className="card-subtitle">
                      将在原设备、原目录和原线程上创建一条新活动。
                    </p>
                    <textarea
                      className="textarea"
                      placeholder="交代下一步工作..."
                      value={prompt}
                      disabled={resuming}
                      onChange={(e) => updatePrompt(e.target.value)}
                    />
                    <div className="row">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={
                          !prompt.trim() || resuming || !detailMatchesSelection
                        }
                        onClick={() => void handleResume()}
                      >
                        {resuming ? "正在提交…" : "发起续聊活动"}
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="card-subtitle">
                    {activeSession?.mode === "temporary"
                      ? "临时会话中为只读模式，切回普通会话后可续聊此 Codex 会话。"
                      : !canBrowseHistory
                        ? "当前凭据无查看项目历史的权限。"
                        : !hasScope("activity")
                          ? "当前凭据没有发起续聊活动的权限，仅支持只读查看。"
                          : resumeUnavailable
                            ? "该设备当前不支持续聊或已撤销，仅支持只读查看。"
                            : !activeSession
                              ? "会话状态尚未就绪，暂时不能发起续聊。"
                              : "正在核对会话详情，完成前不能发起续聊。"}
                  </p>
                )}
              </div>

              <div
                style={{ display: "flex", flexDirection: "column", gap: 10 }}
              >
                {detail.turns.map((turn) => (
                  <div key={turn.turn_id} className="thread-turn">
                    <div className="muted">
                      轮次 {turn.turn_id} · {turn.status}
                    </div>
                    {turn.items.map((item, idx) => (
                      <div key={idx} className="thread-item">
                        <div className="thread-item-role">{item.role}</div>
                        <div>{item.text}</div>
                      </div>
                    ))}
                  </div>
                ))}
                {detail.truncated ? (
                  <div className="muted">
                    （内容较长，服务端已按安全上限截断展示）
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
