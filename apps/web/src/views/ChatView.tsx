import React, { useEffect, useMemo, useRef } from "react";
import { useWireyn } from "../store/WireynProvider.tsx";

type ChatViewProps = {
  onOpenMenu: () => void;
  onOpenActivity: (activityId: string) => void;
};

function renderInlineCode(text: string, keyPrefix: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code key={`${keyPrefix}-${idx}`} className="msg-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={`${keyPrefix}-${idx}`}>{part}</React.Fragment>;
  });
}

function AssistantText({ text }: { text: string }) {
  const blocks = text.split(/(```[\s\S]*?```)/g);
  return (
    <div className="msg-assistant">
      {blocks.map((block, idx) => {
        if (block.startsWith("```") && block.endsWith("```")) {
          const inner = block.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, "");
          return (
            <pre key={idx} className="msg-code-block">
              <code>{inner}</code>
            </pre>
          );
        }
        const trimmed = block.trim();
        if (!trimmed) return null;
        return (
          <p key={idx}>
            {renderInlineCode(block.replace(/^\n+|\n+$/g, ""), `p-${idx}`)}
          </p>
        );
      })}
    </div>
  );
}

export function ChatView({ onOpenMenu, onOpenActivity }: ChatViewProps) {
  const {
    identity,
    models,
    activeSession,
    activeSessionId,
    messagesBySession,
    draftsBySession,
    streamingBySession,
    pendingModelError,
    clearModelError,
    setDraft,
    sendMessage,
    abortStreaming,
    createSession,
    setSessionModel,
    clearSession,
    deleteSession,
    hasScope,
  } = useWireyn();

  const messages = useMemo(
    () => (activeSessionId ? messagesBySession[activeSessionId] ?? [] : []),
    [messagesBySession, activeSessionId],
  );
  const draft = activeSessionId ? draftsBySession[activeSessionId] ?? "" : "";
  const streaming = activeSessionId ? streamingBySession[activeSessionId] : undefined;
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, streaming?.messageId]);

  const activeModelValue = activeSession?.model_preference ?? "";
  const availableModels = models?.models.filter((m) => m.available) ?? [];
  const isTemp = activeSession?.mode === "temporary";

  const handleSend = async () => {
    if (!activeSessionId || !draft.trim() || streaming) return;
    await sendMessage(
      activeSessionId,
      draft,
      activeSession?.model_preference ?? undefined,
    );
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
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
          <span className="topbar-title">
            {activeSession?.is_main
              ? identity?.name || "Wireyn"
              : activeSession?.title || "对话"}
          </span>
          {isTemp ? <span className="pill pill-attention">临时会话</span> : null}
        </div>
        <div className="topbar-right">
          {availableModels.length > 0 && activeSession ? (
            <select
              className="select"
              style={{ width: "auto", maxWidth: 200, padding: "5px 10px" }}
              value={activeModelValue}
              aria-label="选择会话模型"
              onChange={(e) =>
                void setSessionModel(activeSession.id, e.target.value || null)
              }
            >
              <option value="">
                自动（{models?.default_model ?? "默认"}）
              </option>
              {availableModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void createSession("normal")}
          >
            新会话
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void createSession("temporary", "临时对话")}
          >
            临时会话
          </button>
        </div>
      </header>

      {isTemp && activeSession ? (
        <div className="banner banner-temp">
          <span>
            当前为临时会话：默认不读取也不写入长期记忆，不进入普通历史；委派持久执行已禁用。
          </span>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                if (window.confirm("确认清空临时会话消息？")) {
                  void clearSession(activeSession.id);
                }
              }}
            >
              清空
            </button>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={() => {
                if (window.confirm("确认结束并删除此临时会话？")) {
                  void deleteSession(activeSession.id, true);
                }
              }}
            >
              结束会话
            </button>
          </div>
        </div>
      ) : null}

      {pendingModelError && pendingModelError.sessionId === activeSessionId ? (
        <div className="banner banner-error">
          <span>
            模型「{pendingModelError.requested}」当前不可用。可改用：
            {pendingModelError.available.join("、") || "无可用模型"}
          </span>
          <div className="row">
            {pendingModelError.available[0] ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  const { sessionId, text, available } = pendingModelError;
                  clearModelError();
                  await sendMessage(sessionId, text, available[0]);
                }}
              >
                改用 {pendingModelError.available[0]}
              </button>
            ) : null}
            <button type="button" className="btn btn-sm" onClick={clearModelError}>
              关闭
            </button>
          </div>
        </div>
      ) : null}

      <div className="chat-scroll">
        <div className="chat-container">
          {!activeSession ? (
            <div className="chat-empty">
              <h2>欢迎使用 {identity?.name || "Wireyn"}</h2>
              <p>选择左侧会话，或新建一个普通/临时对话开始交流。</p>
            </div>
          ) : messages.length === 0 ? (
            <div className="chat-empty">
              <h2>{identity?.name || "Wireyn"}</h2>
              <p>
                {isTemp
                  ? "这是独立临时会话，不会污染长期记忆与普通历史。"
                  : "直接交流即可。需要设备执行的工作可在「活动」页查看。"}
              </p>
            </div>
          ) : (
            messages.map((msg) => (
              <div key={msg.id} className={`msg-row ${msg.role}`}>
                {msg.role === "user" ? (
                  <div className="msg-bubble-user">{msg.text}</div>
                ) : (
                  <AssistantText
                    text={
                      msg.text ||
                      (msg.status === "streaming" ? "正在思考..." : "（无正文）")
                    }
                  />
                )}
                <div className="msg-meta">
                  {msg.status === "streaming" ? <span>生成中…</span> : null}
                  {msg.status === "aborted" ? <span>已中止</span> : null}
                  {msg.status === "failed" ? <span>生成失败</span> : null}
                  {msg.activity_id && hasScope("activity") ? (
                    <button
                      type="button"
                      className="pill pill-running"
                      onClick={() => onOpenActivity(msg.activity_id!)}
                    >
                      查看活动 →
                    </button>
                  ) : null}
                </div>
              </div>
            ))
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      {activeSession && hasScope("chat") ? (
        <div className="composer-wrap">
          <div className="composer">
            <textarea
              rows={2}
              placeholder={
                isTemp
                  ? "在临时会话中输入消息..."
                  : `给 ${identity?.name || "Wireyn"} 发消息（可自然语言指定执行设备）...`
              }
              value={draft}
              onChange={(e) => setDraft(activeSession.id, e.target.value)}
              onKeyDown={handleKeyDown}
            />
            <div className="composer-actions">
              <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
              <div className="row">
                {streaming ? (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => void abortStreaming(activeSession.id)}
                  >
                    停止回复
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!draft.trim()}
                    onClick={() => void handleSend()}
                  >
                    发送
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
