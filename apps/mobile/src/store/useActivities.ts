import { useCallback, useRef, useState, type RefObject } from "react";
import {
  createMockFixtures, mergeByVersion, nextCursor,
  WireynApiError, type WireynClient, type ActivitySummary, type ActivityDetail, type ActivityAction,
} from "@wireyn/client";
import { randomRequestId } from "../logic/format.ts";
import { scheduleActivityNotification } from "../services/notifications.ts";

export function useActivities(
  isDemo: boolean,
  clientRef: RefObject<WireynClient | null>,
  demoFixturesRef: RefObject<ReturnType<typeof createMockFixtures> | null>,
  demoActivityDetails: RefObject<Map<string, ActivityDetail>>,
  deleted: RefObject<Set<string>>,
  closing: RefObject<boolean>,
) {
  const [activities, setActivities] = useState<ActivitySummary[]>([]);
  const actCursorRef = useRef<number>(0);
  const initialized = useRef(false);
  const previousActivities = useRef(new Map<string, ActivitySummary>());
  const actionRequests = useRef(new Map<string, Map<string, string>>());
  const forgetActivities = useCallback((id: string) => {
    for (const [key, a] of previousActivities.current) {
      if (a.session_id === id) {
        previousActivities.current.delete(key);
        actionRequests.current.delete(key);
      }
    }
    setActivities(prev => prev.filter(a => a.session_id !== id));
  }, []);

  const applyActivityUpdates = useCallback(
    (incoming: ActivitySummary[], notifyTransitions: boolean) => {
      if (closing.current) return;
      const accepted = incoming.filter(act => {
        const last = previousActivities.current.get(act.id);
        return !deleted.current.has(act.session_id) && (!last || act.version >= last.version);
      });
      for (const act of accepted) {
        const prevState = previousActivities.current.get(act.id)?.state;
        previousActivities.current.set(act.id, act);
        if (
          notifyTransitions &&
          (prevState || act.state === "needs_attention") &&
          prevState !== act.state &&
          act.session_id !== "legacy"
        ) {
          if (act.state === "needs_attention") {
            void scheduleActivityNotification("needs_attention", act.id);
          } else if (act.state === "completed" && act.notify_on_complete) {
            void scheduleActivityNotification("completed", act.id);
          } else if (act.state === "failed") {
            void scheduleActivityNotification("failed", act.id);
          } else if (act.state === "unknown") {
            void scheduleActivityNotification("unknown", act.id);
          }
        }
      }
      if (accepted.length) setActivities(prev => {
        const updates = new Map(accepted.map(a => [a.id, a]));
        return mergeByVersion(prev, accepted).map(a => updates.get(a.id) ?? a);
      });
    },
    [],
  );

  const refreshActivities = useCallback(
    async (sessionId?: string): Promise<ActivitySummary[]> => {
      if (isDemo) {
        const fx = demoFixturesRef.current ?? createMockFixtures();
        demoFixturesRef.current = fx;
        const list = sessionId
          ? fx.activities.activities.filter((a) => a.session_id === sessionId)
          : fx.activities.activities;
        setActivities(fx.activities.activities);
        return list;
      }
      const client = clientRef.current;
      if (!client || (sessionId && deleted.current.has(sessionId))) return [];
      const notify = initialized.current;
      const baseline = actCursorRef.current;
      const page = await client.activities(
        sessionId
          ? { session_id: sessionId, after_change: 0 }
          : { after_change: baseline, include_legacy: !notify },
      );
      if (closing.current || (sessionId && deleted.current.has(sessionId))) return [];
      if (!sessionId) {
        initialized.current = true;
        if (page.latest_change_seq > actCursorRef.current) {
          actCursorRef.current = page.latest_change_seq;
        }
        if (page.activities.length > 0) {
          applyActivityUpdates(page.activities, notify);
        }
        return page.activities;
      }
      applyActivityUpdates(page.activities, false);
      return page.activities;
    },
    [isDemo, applyActivityUpdates],
  );

  const loadActivityDetail = useCallback(
    async (id: string): Promise<ActivityDetail> => {
      if (isDemo) {
        const saved = demoActivityDetails.current.get(id);
        if (saved) return saved;
        const fx = demoFixturesRef.current ?? createMockFixtures();
        const found = fx.activities.activities.find((a) => a.id === id);
        if (id === fx.detail.id) return fx.detail;
        return {
          ...fx.detail,
          ...(found ?? fx.detail),
          pending: found?.state === "needs_attention" ? fx.detail.pending : [],
          available_actions: found?.state === "running" ? ["steer", "interrupt"] : [],
        };
      }
      const detail = await clientRef.current!.activity(id);
      if (deleted.current.has(detail.session_id)) throw new Error("会话已删除");
      applyActivityUpdates([detail], false);
      return detail;
    },
    [isDemo, applyActivityUpdates],
  );

  const loadTaskEvents = useCallback(
    async (taskId: string, after: number) => {
      if (isDemo) {
        return {
          events: [
            { seq: 1, event: { type: "started" as const, thread_id: "demo-thread" } },
            { seq: 2, event: { type: "output" as const, text: "演示模式执行记录。" } },
          ],
          cursor: 2,
          nextAfter: 2,
        };
      }
      const snap = await clientRef.current!.task(taskId, after);
      const nextAfter = nextCursor(after, snap);
      return { events: snap.events, cursor: snap.cursor, nextAfter };
    },
    [isDemo],
  );

  const performActivityAction = useCallback(
    async (id: string, action: ActivityAction): Promise<ActivityDetail> => {
      if (isDemo) {
        const detail = await loadActivityDetail(id);
        return {
          ...detail,
          pending: action.type === "respond" ? [] : detail.pending,
          state: action.type === "cancel" ? "cancelled" : detail.state,
          summary:
            action.type === "respond"
              ? "（演示）审批操作已提交"
              : action.type === "cancel"
                ? "（演示）任务已取消"
                : detail.summary,
        };
      }
      const retries = actionRequests.current.get(id) ?? new Map<string, string>();
      const key = JSON.stringify([previousActivities.current.get(id)?.task_id, action]);
      const requestId = retries.get(key) ?? randomRequestId("act");
      retries.set(key, requestId);
      actionRequests.current.set(id, retries);
      try {
        const updated = await clientRef.current!.activityAction(id, requestId, action);
        retries.delete(key);
        applyActivityUpdates([updated], false);
        return updated;
      } catch (error) {
        if (error instanceof WireynApiError && error.status < 500 && error.status !== 408) {
          retries.delete(key);
        }
        throw error;
      }
    },
    [isDemo, loadActivityDetail, applyActivityUpdates],
  );

  return {
    activities, setActivities, refreshActivities, forgetActivities,
    loadActivityDetail, loadTaskEvents, performActivityAction,
  };
}
