import React, { useState } from "react";
import { Sidebar } from "./components/Sidebar.tsx";
import { useWireyn, type ActiveView } from "./store/WireynProvider.tsx";
import { ActivitiesView } from "./views/ActivitiesView.tsx";
import { ChatView } from "./views/ChatView.tsx";
import { CodexThreadsView } from "./views/CodexThreadsView.tsx";
import { OnboardingView } from "./views/OnboardingView.tsx";
import { SettingsView } from "./views/SettingsView.tsx";

export function App() {
  const {
    connection,
    isDemo,
    hasScope,
    errorBanner,
    noticeBanner,
    clearError,
    clearNotice,
    selectSession,
  } = useWireyn();

  const [view, setView] = useState<ActiveView>(() =>
    hasScope("chat") ? "chat" : hasScope("activity") ? "activities" : "settings",
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [selectedActivityId, setSelectedActivityId] = useState<string | null>(null);

  if (!connection) {
    return <OnboardingView />;
  }

  const handleOpenActivity = (activityId: string) => {
    setSelectedActivityId(activityId);
    setView("activities");
  };

  const handleOpenSession = (sessionId: string) => {
    if (!hasScope("chat")) return;
    void selectSession(sessionId);
    setView("chat");
  };

  return (
    <div className="app-shell">
      <Sidebar
        view={view}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onNavigate={setView}
      />
      <main className="main-area">
        {isDemo ? (
          <div className="banner banner-info">
            <span>当前为本地演示模式，展示样例数据；不会向真实服务发送请求。</span>
          </div>
        ) : null}
        {errorBanner ? (
          <div className="banner banner-error">
            <span>{errorBanner}</span>
            <button type="button" className="btn btn-sm" onClick={clearError}>
              关闭
            </button>
          </div>
        ) : null}
        {noticeBanner ? (
          <div className="banner banner-info">
            <span>{noticeBanner}</span>
            <button type="button" className="btn btn-sm" onClick={clearNotice}>
              知道了
            </button>
          </div>
        ) : null}

        {view === "chat" ? (
          <ChatView
            onOpenMenu={() => setSidebarOpen(true)}
            onOpenActivity={handleOpenActivity}
          />
        ) : null}
        {view === "activities" ? (
          <ActivitiesView
            selectedId={selectedActivityId}
            onSelect={setSelectedActivityId}
            onOpenMenu={() => setSidebarOpen(true)}
            onOpenSession={handleOpenSession}
          />
        ) : null}
        {view === "threads" ? (
          <CodexThreadsView
            onOpenMenu={() => setSidebarOpen(true)}
            onOpenActivity={handleOpenActivity}
          />
        ) : null}
        {view === "settings" ? (
          <SettingsView onOpenMenu={() => setSidebarOpen(true)} />
        ) : null}
      </main>
    </div>
  );
}
