import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WireynApiError, type ActivityAction, type ActivityDetail, type WireynEvent } from "@wireyn/client";
import {
  approvalHasParameters,
  formatRemainingSeconds,
  formatRelativeTime,
  isApprovalAllowActionable,
  isApprovalActionable,
} from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";
import { StatusPill } from "../components/StatusBadge.tsx";

type Props = {
  activityId: string;
  onBack: () => void;
};

export function ActivityDetailScreen({ activityId, onBack }: Props) {
  const { theme } = useTheme();
  const c = theme.colors;
  const {
    credentials,
    loadActivityDetail,
    loadTaskEvents,
    performActivityAction,
  } = useWireyn();

  const [detail, setDetail] = useState<ActivityDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [followUpText, setFollowUpText] = useState("");
  const [logs, setLogs] = useState<{ seq: number; event: WireynEvent }[]>([]);
  const [logsCursor, setLogsCursor] = useState(0);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const actionBusyRef = useRef(false);
  const fetchInFlightRef = useRef(false);
  const fetchActivityRef = useRef(activityId);
  const fetchSequenceRef = useRef(0);
  const detailMutationRef = useRef(0);
  const logsLoadingTaskRef = useRef<string | null>(null);
  const logsTaskIdRef = useRef<string | null>(null);
  const stopPromptRef = useRef(false);
  const expiredRefreshKeyRef = useRef("");

  const fetchDetail = async (isRefresh = false) => {
    if (fetchInFlightRef.current && fetchActivityRef.current === activityId) return;
    const sequence = ++fetchSequenceRef.current;
    const mutation = detailMutationRef.current;
    fetchActivityRef.current = activityId;
    fetchInFlightRef.current = true;
    if (isRefresh) setRefreshing(true);
    else if (fetchSequenceRef.current === 1) setLoading(true);
    setError(null);
    try {
      const next = await loadActivityDetail(activityId);
      if (sequence === fetchSequenceRef.current && mutation === detailMutationRef.current) {
        setDetail(next);
      }
    } catch (err) {
      if (sequence === fetchSequenceRef.current) {
        if (err instanceof WireynApiError && (err.status === 404 || err.status === 403)) {
          setDetail(null);
        }
        setError(err instanceof Error ? err.message : "加载活动详情失败");
      }
    } finally {
      if (sequence === fetchSequenceRef.current) {
        fetchInFlightRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  useEffect(() => {
    if (fetchActivityRef.current !== activityId) {
      detailMutationRef.current += 1;
      expiredRefreshKeyRef.current = "";
    }
    void fetchDetail();
    const tick = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    const refresh = setInterval(() => {
      if (!actionBusyRef.current) void fetchDetail();
    }, 6_000);
    return () => {
      clearInterval(tick);
      clearInterval(refresh);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activityId]);

  const expiredApprovalKey = (detail?.pending ?? [])
    .filter((approval) => approval.expires_at <= nowSec)
    .map((approval) => `${approval.approval_id}:${approval.expires_at}`)
    .sort()
    .join("|");

  useEffect(() => {
    if (!expiredApprovalKey || expiredRefreshKeyRef.current === expiredApprovalKey) return;
    expiredRefreshKeyRef.current = expiredApprovalKey;
    void fetchDetail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiredApprovalKey]);

  useEffect(() => {
    logsTaskIdRef.current = detail?.task_id ?? null;
    setLogs([]);
    setLogsCursor(0);
    setLogsExpanded(false);
  }, [activityId, detail?.task_id]);

  const handleLoadLogs = async () => {
    const taskId = detail?.task_id;
    if (!taskId || logsLoadingTaskRef.current === taskId) return;
    logsLoadingTaskRef.current = taskId;
    setLogsExpanded(true);
    try {
      const page = await loadTaskEvents(taskId, logsCursor);
      if (logsTaskIdRef.current !== taskId) return;
      if (page.events.length > 0) {
        setLogs((prev) => {
          const existing = new Set(prev.map((entry) => entry.seq));
          return [...prev, ...page.events.filter((entry) => !existing.has(entry.seq))];
        });
        setLogsCursor(page.nextAfter);
      }
    } catch (err) {
      if (logsTaskIdRef.current === taskId) {
        setError(err instanceof Error ? err.message : "加载执行记录失败");
      }
    } finally {
      if (logsLoadingTaskRef.current === taskId) {
        logsLoadingTaskRef.current = null;
      }
    }
  };

  const submitAction = async (
    action: ActivityAction,
    status: string,
    fallbackError: string,
  ): Promise<boolean> => {
    if (actionBusyRef.current) return false;
    actionBusyRef.current = true;
    detailMutationRef.current += 1;
    setActionBusy(true);
    setError(null);
    setStatusNote(null);
    try {
      const updated = await performActivityAction(activityId, action);
      detailMutationRef.current += 1;
      setDetail(updated);
      setStatusNote(status);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : fallbackError;
      await fetchDetail(true);
      setError(message);
      return false;
    } finally {
      actionBusyRef.current = false;
      setActionBusy(false);
    }
  };

  const handleRespond = async (approvalId: string, allow: boolean) => {
    await submitAction(
      {
        type: "respond",
        approval_id: approvalId,
        allow,
      },
      allow ? "已提交允许操作，等待设备确认。" : "已提交拒绝操作，等待设备确认。",
      "审批操作提交失败",
    );
  };

  const handleSendInstruction = async () => {
    if (!detail) return;
    const text = followUpText.trim();
    if (!text) return;
    let submitted = false;
    if (detail.available_actions.includes("steer") && detail.turn_id) {
      submitted = await submitAction(
        {
          type: "steer",
          turn_id: detail.turn_id,
          text,
        },
        "补充指令已提交，等待设备执行确认。",
        "提交指令失败",
      );
    } else if (detail.available_actions.includes("follow_up")) {
      submitted = await submitAction(
        {
          type: "follow_up",
          text,
        },
        "已提交后续步骤，等待设备接收。",
        "提交指令失败",
      );
    }
    if (submitted) {
      setFollowUpText("");
    }
  };

  const handleStop = () => {
    if (!detail || actionBusyRef.current || stopPromptRef.current) return;
    stopPromptRef.current = true;
    if (detail.available_actions.includes("cancel")) {
      Alert.alert(
        "取消排队任务？",
        "该任务尚未开始执行，取消后不会派发到设备。",
        [
          {
            text: "返回",
            style: "cancel",
            onPress: () => {
              stopPromptRef.current = false;
            },
          },
          {
            text: "确认取消",
            style: "destructive",
            onPress: () => {
              stopPromptRef.current = false;
              void submitAction(
                { type: "cancel" },
                "已取消排队任务。",
                "取消失败",
              );
            },
          },
        ],
        {
          onDismiss: () => {
            stopPromptRef.current = false;
          },
        },
      );
    } else if (detail.available_actions.includes("interrupt") && detail.turn_id) {
      Alert.alert(
        "请求中断运行？",
        "已发送中断请求，需等待设备确认才能显示为已中断。",
        [
          {
            text: "返回",
            style: "cancel",
            onPress: () => {
              stopPromptRef.current = false;
            },
          },
          {
            text: "请求中断",
            style: "destructive",
            onPress: () => {
              stopPromptRef.current = false;
              void submitAction(
                {
                  type: "interrupt",
                  turn_id: detail.turn_id!,
                },
                "中断请求已提交，等待设备确认。",
                "中断请求失败",
              );
            },
          },
        ],
        {
          onDismiss: () => {
            stopPromptRef.current = false;
          },
        },
      );
    } else {
      stopPromptRef.current = false;
    }
  };

  const scopes = credentials?.scopes ?? [];
  const artifactsList = Array.isArray(detail?.artifacts) ? detail.artifacts : [];

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]} edges={["top", "bottom"]}>
      <View style={[styles.topBar, { borderBottomColor: c.border }]}>
        <Pressable accessibilityLabel="返回" onPress={onBack} style={styles.backBtn}>
          <Text style={{ color: c.text, fontSize: 18 }}>←</Text>
        </Pressable>
        <Text numberOfLines={1} style={[theme.typography.heading, { color: c.text, flex: 1, textAlign: "center" }]}>
          活动详情
        </Text>
        <View style={{ width: 40 }} />
      </View>

      {loading && !detail ? (
        <View style={styles.center}>
          <ActivityIndicator color={c.accent} />
        </View>
      ) : !detail ? (
        <View style={styles.center}>
          <Text style={[theme.typography.body, { color: c.statusDanger }]}>
            {error ?? "未找到该活动。"}
          </Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void fetchDetail(true)} />
          }
        >
          {statusNote && (
            <View style={[styles.banner, { backgroundColor: c.statusRunningBg }]}>
              <Text style={[theme.typography.caption, { color: c.statusRunning }]}>{statusNote}</Text>
            </View>
          )}
          {error && (
            <View style={[styles.banner, { backgroundColor: c.statusDangerBg }]}>
              <Text style={[theme.typography.caption, { color: c.statusDanger }]}>{error}</Text>
            </View>
          )}

          {/* 1. 目标 */}
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
            <View style={styles.headerRow}>
              <Text style={[theme.typography.title, { color: c.text, flex: 1, marginRight: 8 }]}>
                {detail.title}
              </Text>
              <StatusPill state={detail.state} />
            </View>
            <Text style={[theme.typography.captionMedium, { color: c.textMuted, marginTop: 10 }]}>
              目标
            </Text>
            <Text style={[theme.typography.body, { color: c.text, marginTop: 4 }]}>
              {detail.goal}
            </Text>
            {detail.done_criteria.trim().length > 0 && (
              <>
                <Text style={[theme.typography.captionMedium, { color: c.textMuted, marginTop: 10 }]}>
                  完成条件
                </Text>
                <Text style={[theme.typography.caption, { color: c.textSecondary, marginTop: 2 }]}>
                  {detail.done_criteria}
                </Text>
              </>
            )}
          </View>

          {/* 2. 当前进展 */}
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Text style={[theme.typography.heading, { color: c.text, marginBottom: 6 }]}>
              当前进展
            </Text>
            <Text style={[theme.typography.body, { color: c.textSecondary }]}>
              {detail.summary || "暂无进展摘要。"}
            </Text>
            <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 8 }]}>
              最近更新：{formatRelativeTime(detail.updated_at, nowSec)} · 已执行 {detail.runs_used}/{detail.budget_max_runs} 次
            </Text>
          </View>

          {/* 3. 待处理事项（审批） */}
          {detail.pending.length > 0 && (
            <View style={[styles.card, { backgroundColor: c.statusAttentionBg, borderColor: c.statusAttention }]}>
              <Text style={[theme.typography.heading, { color: c.statusAttention, marginBottom: 8 }]}>
                待处理事项
              </Text>
              {detail.pending.map((ap) => {
                const actionable = isApprovalActionable(
                  ap,
                  detail.available_actions,
                  scopes,
                  nowSec,
                );
                const allowActionable = isApprovalAllowActionable(
                  ap,
                  detail.available_actions,
                  scopes,
                  nowSec,
                );
                return (
                  <View key={ap.approval_id} style={{ marginBottom: 10 }}>
                    <Text style={[theme.typography.captionMedium, { color: c.text }]}>
                      设备：{detail.device_name ?? "未知设备"} · {formatRemainingSeconds(ap.expires_at, nowSec)}
                    </Text>
                    <View
                      style={[
                        styles.codeBox,
                        { backgroundColor: c.surface, borderColor: c.border },
                      ]}
                    >
                      <Text selectable style={[theme.typography.micro, { color: c.text }]}>
                        {JSON.stringify(ap.details ?? { approval_id: ap.approval_id }, null, 2)}
                      </Text>
                    </View>
                    {actionable ? (
                      <>
                        <View style={styles.btnRow}>
                          <Pressable
                            disabled={actionBusy || !allowActionable}
                            onPress={() => void handleRespond(ap.approval_id, true)}
                            style={[
                              styles.actionBtn,
                              { backgroundColor: allowActionable ? c.accent : c.surfaceMuted },
                            ]}
                          >
                            <Text
                              style={[
                                theme.typography.captionMedium,
                                { color: allowActionable ? c.accentText : c.textMuted },
                              ]}
                            >
                              允许一次
                            </Text>
                          </Pressable>
                          <Pressable
                            disabled={actionBusy}
                            onPress={() => void handleRespond(ap.approval_id, false)}
                            style={[styles.actionBtn, { backgroundColor: c.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: c.statusDanger }]}
                          >
                            <Text style={[theme.typography.captionMedium, { color: c.statusDanger }]}>
                              拒绝
                            </Text>
                          </Pressable>
                        </View>
                        {!approvalHasParameters(ap) && (
                          <Text style={[theme.typography.micro, { color: c.statusDanger, marginTop: 6 }]}>
                            审批参数缺失，仅可拒绝。
                          </Text>
                        )}
                      </>
                    ) : (
                      <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 6 }]}>
                        {ap.expires_at <= nowSec
                          ? "该审批已过期。"
                          : "当前凭据无审批权限或请求已不可操作。"}
                      </Text>
                    )}
                  </View>
                );
              })}
            </View>
          )}

          {/* 控制与补充指令 */}
          {(detail.available_actions.includes("steer") ||
            detail.available_actions.includes("follow_up") ||
            detail.available_actions.includes("cancel") ||
            detail.available_actions.includes("interrupt")) && (
            <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
              <Text style={[theme.typography.heading, { color: c.text, marginBottom: 8 }]}>
                操作
              </Text>
              {(detail.available_actions.includes("steer") ||
                detail.available_actions.includes("follow_up")) && (
                <View style={styles.instructRow}>
                  <TextInput
                    value={followUpText}
                    onChangeText={setFollowUpText}
                    placeholder={
                      detail.available_actions.includes("steer")
                        ? "向当前运行补充指令…"
                        : "继续补充下一步要求…"
                    }
                    placeholderTextColor={c.textMuted}
                    style={[
                      styles.instructInput,
                      { backgroundColor: c.surfaceMuted, color: c.text },
                    ]}
                  />
                  <Pressable
                    disabled={actionBusy || !followUpText.trim()}
                    onPress={() => void handleSendInstruction()}
                    style={[
                      styles.smallBtn,
                      {
                        backgroundColor: followUpText.trim() ? c.accent : c.surfaceMuted,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        theme.typography.captionMedium,
                        { color: followUpText.trim() ? c.accentText : c.textMuted },
                      ]}
                    >
                      提交
                    </Text>
                  </Pressable>
                </View>
              )}

              {(detail.available_actions.includes("cancel") ||
                detail.available_actions.includes("interrupt")) && (
                <Pressable
                  disabled={actionBusy}
                  onPress={handleStop}
                  style={[
                    styles.stopBtn,
                    { borderColor: c.statusDanger },
                  ]}
                >
                  <Text style={[theme.typography.captionMedium, { color: c.statusDanger }]}>
                    {detail.available_actions.includes("cancel") ? "取消排队任务" : "请求中断运行"}
                  </Text>
                </Pressable>
              )}
            </View>
          )}

          {/* 4. 成果 */}
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
            <Text style={[theme.typography.heading, { color: c.text, marginBottom: 6 }]}>
              成果
            </Text>
            {artifactsList.length === 0 ? (
              <Text style={[theme.typography.caption, { color: c.textMuted }]}>
                暂无已确认的成果引用。
              </Text>
            ) : (
              artifactsList.map((art, i) => (
                <Text key={i} style={[theme.typography.caption, { color: c.textSecondary }]}>
                  {typeof art === "string" ? art : JSON.stringify(art)}
                </Text>
              ))
            )}
          </View>

          {/* 5. 执行记录 */}
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
            <View style={styles.headerRow}>
              <Text style={[theme.typography.heading, { color: c.text }]}>执行记录</Text>
              {detail.task_id && (
                <Pressable onPress={() => void handleLoadLogs()}>
                  <Text style={[theme.typography.captionMedium, { color: c.accent }]}>
                    {logsExpanded ? "拉取更多" : "查看原始事件"}
                  </Text>
                </Pressable>
              )}
            </View>
            {detail.runs.map((run) => (
              <View key={run.run_id} style={[styles.runRow, { borderTopColor: c.border }]}>
                <Text style={[theme.typography.captionMedium, { color: c.text }]}>
                  第 {run.step_no} 次 · {run.task_state}
                </Text>
                <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 2 }]}>
                  {run.summary || run.prompt.slice(0, 80)}
                </Text>
              </View>
            ))}
            {logs.length > 0 && (
              <View style={[styles.codeBox, { backgroundColor: c.surfaceMuted, borderColor: c.border, marginTop: 10 }]}>
                {logs.map((entry) => (
                  <Text key={entry.seq} style={[theme.typography.micro, { color: c.textSecondary, marginBottom: 2 }]}>
                    #{entry.seq} {entry.event.type}
                    {"text" in entry.event ? `: ${entry.event.text}` : ""}
                    {"message" in entry.event ? `: ${entry.event.message}` : ""}
                  </Text>
                ))}
              </View>
            )}
          </View>

          {/* 次要信息：设备与执行引擎 */}
          <View style={styles.metaFooter}>
            <Text style={[theme.typography.micro, { color: c.textMuted }]}>
              设备：{detail.device_name ?? "未分配"}（{detail.device_online ? "在线" : "离线"}） · 活动 ID：{detail.id}
            </Text>
          </View>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  banner: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 12,
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    marginBottom: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  codeBox: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  btnRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 10,
  },
  actionBtn: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
  instructRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  instructInput: {
    flex: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  smallBtn: {
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  stopBtn: {
    marginTop: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 9,
    alignItems: "center",
  },
  runRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    marginTop: 8,
  },
  metaFooter: {
    paddingHorizontal: 6,
    paddingTop: 4,
  },
});
