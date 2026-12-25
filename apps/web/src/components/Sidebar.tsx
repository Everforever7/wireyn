import React, { useMemo, useState } from "react";
import { groupSessionsByRecency } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn, type ActiveView } from "../store/WireynProvider.tsx";

type SidebarProps = {
  view: ActiveView;
  open: boolean;
  onClose: () => void;
  onNavigate: (view: ActiveView) => void;
};

export function Sidebar({ view, open, onClose, onNavigate }: SidebarProps) {
  const {
    identity,
    sessions,
    activeSessionId,
    activities,
    selectSession,
    createSession,
    renameSession,
    archiveSession,
    deleteSession,
    hasScope,
  } = useWireyn();
  const { mode, setMode } = useTheme();
  const [query, setQuery] = useState("");

  const attentionCount = useMemo(
    () => activities.filter((a) => a.deleted_at === null && a.state === "needs_attention").length,
    [activities],
  );

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) => s.title.toLowerCase().includes(q));
  }, [sessions, query]);

  const { main, groups } = useMemo(
    () => groupSessionsByRecency(filteredSessions),
    [filteredSessions],
  );

  const handleSelectSession = async (id: string) => {
    await selectSession(id);
    onNavigate("chat");
    onClose();
  };

  const handleRename = async (id: string, currentTitle: string) => {
    const next = window.prompt("重命名会话", currentTitle);
    if (next && next.trim() && next.trim() !== currentTitle) {
      await renameSession(id, next.trim());
    }
  };

  const handleDelete = async (id: string, title: string, isTemp: boolean) => {
    const msg = isTemp
      ? `确认结束临时会话「${title}」？其中的临时内容将被清理。`
      : `确认删除会话「${title}」？`;
    if (window.confirm(msg)) {
      await deleteSession(id, true);
    }
  };

  const cycleTheme = () => {
    const next = mode === "system" ? "light" : mode === "light" ? "dark" : "system";
    setMode(next);
  };

  const themeLabel = mode === "system" ? "主题: 系统" : mode === "light" ? "主题: 浅色" : "主题: 深色";

  return (
    <>
      <div
        className={`sidebar-backdrop ${open ? "open" : ""}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className={`sidebar ${open ? "open" : ""}`} aria-label="导航侧栏">
        <div className="sidebar-top">
          <div className="sidebar-brand-row">
            <span className="sidebar-brand">{identity?.name || "Wireyn"}</span>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="icon-btn"
                disabled={!hasScope("chat")}
                title="新建普通会话"
                aria-label="新建普通会话"
                onClick={async () => {
                  await createSession("normal");
                  onNavigate("chat");
                  onClose();
                }}
              >
                +
              </button>
              <button
                type="button"
                className="icon-btn mobile-menu-btn"
                aria-label="关闭侧栏"
                onClick={onClose}
              >
                ×
              </button>
            </div>
          </div>

          <input
            type="search"
            className="sidebar-search"
            placeholder="搜索会话..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索会话"
          />
        </div>

        <nav className="sidebar-nav" aria-label="主功能">
          {main && hasScope("chat") ? (
            <button
              type="button"
              className={`nav-item ${view === "chat" && activeSessionId === main.id ? "active" : ""}`}
              onClick={() => void handleSelectSession(main.id)}
            >
              <span className="nav-item-label">
                <span aria-hidden="true">◉</span>
                <span>{identity?.name || "主对话"}</span>
              </span>
              <span className="pill pill-muted">主</span>
            </button>
          ) : null}

          {hasScope("activity") ? (
            <button
              type="button"
              className={`nav-item ${view === "activities" ? "active" : ""}`}
              onClick={() => {
                onNavigate("activities");
                onClose();
              }}
            >
              <span className="nav-item-label">
                <span aria-hidden="true">◌</span>
                <span>活动</span>
              </span>
              {attentionCount > 0 ? (
                <span className="pill pill-attention">{attentionCount} 待处理</span>
              ) : null}
            </button>
          ) : null}

          {hasScope("devices:read") && hasScope("activity") ? (
            <button
              type="button"
              className={`nav-item ${view === "threads" ? "active" : ""}`}
              onClick={() => {
                onNavigate("threads");
                onClose();
              }}
            >
              <span className="nav-item-label">
                <span aria-hidden="true">▤</span>
                <span>项目会话</span>
              </span>
            </button>
          ) : null}
        </nav>

        <div className="sidebar-sessions">
          {groups.map((group) => (
            <div key={group.key}>
              <div className="sidebar-group-title">{group.title}</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {group.items.map((session) => {
                  const isActive = view === "chat" && activeSessionId === session.id;
                  const isTemp = session.mode === "temporary";
                  return (
                    <div
                      key={session.id}
                      className={`session-row ${isActive ? "active" : ""}`}
                    >
                      <button
                        type="button"
                        className="session-row-btn"
                        onClick={() => void handleSelectSession(session.id)}
                        title={session.title}
                      >
                        {isTemp ? <span aria-label="临时">◷</span> : null}
                        <span className="session-row-title">{session.title}</span>
                      </button>
                      <div className="session-row-actions">
                        {!isTemp ? (
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="重命名"
                            aria-label={`重命名 ${session.title}`}
                            onClick={() => void handleRename(session.id, session.title)}
                          >
                            ✎
                          </button>
                        ) : null}
                        {!isTemp ? (
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm"
                            title="归档"
                            aria-label={`归档 ${session.title}`}
                            onClick={() => void archiveSession(session.id, true)}
                          >
                            ⌸
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          title={isTemp ? "结束临时会话" : "删除"}
                          aria-label={isTemp ? `结束 ${session.title}` : `删除 ${session.title}`}
                          onClick={() => void handleDelete(session.id, session.title, isTemp)}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <div className="sidebar-footer-row">
            <button
              type="button"
              className={`nav-item ${view === "settings" ? "active" : ""}`}
              style={{ flex: 1 }}
              onClick={() => {
                onNavigate("settings");
                onClose();
              }}
            >
              <span className="nav-item-label">
                <span aria-hidden="true">⚙</span>
                <span>设置</span>
              </span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={cycleTheme}
              title="切换浅色 / 深色 / 跟随系统"
            >
              {themeLabel}
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
