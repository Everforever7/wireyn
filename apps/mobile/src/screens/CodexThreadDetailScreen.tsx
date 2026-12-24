import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WireynApiError, type ExternalThreadDetail } from "@wireyn/client";
import { formatRelativeTime, randomRequestId } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";

type Props = {
  deviceId: string;
  threadId: string;
  onBack: () => void;
  onResumedActivity: (activityId: string) => void;
};

export function CodexThreadDetailScreen({
  deviceId,
  threadId,
  onBack,
  onResumedActivity,
}: Props) {
  const { theme } = useTheme();
  const c = theme.colors;
  const {
    activeSession,
    devices,
    hasScope,
    loadDeviceThreadDetail,
    resumeDeviceThread,
  } = useWireyn();

  const [detail, setDetail] = useState<ExternalThreadDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const resumeRequestRef = useRef<{ key: string; requestId: string } | null>(null);

  const device = devices.find((candidate) => candidate.device_id === deviceId);
  const resumeCapabilityMissing = Boolean(
    !device || device.revoked || !device.capabilities.includes("resume"),
  );
  const canResume =
    hasScope("activity") &&
    hasScope("devices:read") &&
    activeSession?.mode === "normal" &&
    !resumeCapabilityMissing;

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setLoading(true);
    setError(null);
    loadDeviceThreadDetail(deviceId, threadId)
      .then((res) => {
        if (alive) setDetail(res);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : "加载会话详情失败");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [deviceId, threadId, loadDeviceThreadDetail, loadAttempt]);

  const submitResume = async (forceIfActive: boolean) => {
    const text = prompt.trim();
    if (!text) return;
    setSubmitting(true);
    setError(null);
    try {
      const targetSessionId =
        activeSession && activeSession.mode === "normal" ? activeSession.id : "main";
      const requestKey = JSON.stringify([deviceId, threadId, targetSessionId, text]);
      const requestId =
        resumeRequestRef.current?.key === requestKey
          ? resumeRequestRef.current.requestId
          : randomRequestId("resume");
      resumeRequestRef.current = { key: requestKey, requestId };
      const created = await resumeDeviceThread(deviceId, threadId, {
        request_id: requestId,
        prompt: text,
        session_id: targetSessionId,
        force_if_active: forceIfActive,
        notify_on_complete: true,
      });
      resumeRequestRef.current = null;
      setPrompt("");
      onResumedActivity(created.id);
    } catch (err) {
      if (err instanceof WireynApiError && err.code === "thread_possibly_active") {
        Alert.alert(
          "该会话可能正在桌面端活跃",
          "继续写入可能与电脑上的 Codex Desktop 会话冲突。确定仍要从此手机续聊吗？",
          [
            { text: "取消", style: "cancel" },
            {
              text: "仍然继续",
              style: "destructive",
              onPress: () => void submitResume(true),
            },
          ],
        );
        return;
      }
      setError(err instanceof Error ? err.message : "发起续聊失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResumePress = () => {
    if (!prompt.trim() || submitting) return;
    if (detail?.summary.active_warning) {
      Alert.alert(
        "该会话可能正在桌面端活跃",
        "检测到它近期有更新或处于已加载状态，继续写入可能与桌面端冲突。确定仍要继续吗？",
        [
          { text: "取消", style: "cancel" },
          {
            text: "仍然继续",
            style: "destructive",
            onPress: () => void submitResume(true),
          },
        ],
      );
      return;
    }
    void submitResume(false);
  };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]} edges={["top", "bottom"]}>
      <View style={[styles.topBar, { borderBottomColor: c.border }]}>
        <Pressable accessibilityLabel="返回" onPress={onBack} style={styles.backBtn}>
          <Text style={{ color: c.text, fontSize: 18 }}>←</Text>
        </Pressable>
        <Text
          numberOfLines={1}
          style={[theme.typography.heading, { color: c.text, flex: 1, textAlign: "center" }]}
        >
          {detail?.summary.title ?? "会话详情"}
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
            {error ?? "未找到该会话。"}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试加载会话详情"
            onPress={() => setLoadAttempt((value) => value + 1)}
            style={[styles.retryBtn, { backgroundColor: c.surfaceMuted }]}
          >
            <Text style={[theme.typography.captionMedium, { color: c.text }]}>
              重试
            </Text>
          </Pressable>
        </View>
      ) : (
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === "ios" ? "padding" : "height"}
        >
          <ScrollView contentContainerStyle={styles.content}>
            <View style={[styles.metaCard, { backgroundColor: c.surface, borderColor: c.border }]}>
              <Text style={[theme.typography.captionMedium, { color: c.text }]}>
                {detail.summary.cwd}
              </Text>
              <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 4 }]}>
                {detail.summary.originator || "Codex"} ·{" "}
                {detail.summary.git_branch ? `${detail.summary.git_branch} · ` : ""}
                更新于 {formatRelativeTime(detail.summary.updated_at)}
              </Text>
              {detail.summary.active_warning && (
                <Text style={[theme.typography.caption, { color: c.statusAttention, marginTop: 8 }]}>
                  该会话可能正在桌面端活跃，续聊前请确认没有并发操作。
                </Text>
              )}
              {detail.truncated && (
                <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 6 }]}>
                  历史记录较长，仅展示最近的回合与内容。
                </Text>
              )}
            </View>

            {error && (
              <View style={[styles.banner, { backgroundColor: c.statusDangerBg }]}>
                <Text
                  style={[
                    theme.typography.caption,
                    { color: c.statusDanger, flex: 1 },
                  ]}
                >
                  {error}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="重试加载会话详情"
                  onPress={() => setLoadAttempt((value) => value + 1)}
                >
                  <Text
                    style={[
                      theme.typography.captionMedium,
                      { color: c.statusDanger },
                    ]}
                  >
                    重试
                  </Text>
                </Pressable>
              </View>
            )}

            {detail.turns.length === 0 ? (
              <Text style={[theme.typography.body, { color: c.textSecondary, textAlign: "center", marginTop: 24 }]}>
                暂无可展示的对话回合。
              </Text>
            ) : (
              detail.turns.map((turn) => (
                <View key={turn.turn_id} style={{ marginBottom: 14 }}>
                  {turn.items.map((item, idx) => {
                    if (item.role === "user") {
                      return (
                        <View key={idx} style={styles.userRow}>
                          <View
                            style={[
                              styles.userBubble,
                              { backgroundColor: c.userBubble, borderRadius: theme.radii.lg },
                            ]}
                          >
                            <Text style={[theme.typography.body, { color: c.userBubbleText }]}>
                              {item.text}
                            </Text>
                          </View>
                        </View>
                      );
                    }
                    if (item.role === "tool") {
                      return (
                        <Text
                          key={idx}
                          style={[
                            theme.typography.micro,
                            { color: c.textMuted, marginBottom: 6 },
                          ]}
                        >
                          {item.text}
                        </Text>
                      );
                    }
                    return (
                      <Text
                        key={idx}
                        style={[
                          theme.typography.body,
                          { color: c.text, marginBottom: 10 },
                        ]}
                      >
                        {item.text}
                      </Text>
                    );
                  })}
                </View>
              ))
            )}
          </ScrollView>

          {canResume ? (
            <View
              style={[
                styles.composerWrap,
                { backgroundColor: c.bg, borderTopColor: c.border },
              ]}
            >
              <View
                style={[
                  styles.composerBox,
                  { backgroundColor: c.surface, borderColor: c.border },
                  theme.shadows.subtle,
                ]}
              >
                <TextInput
                  value={prompt}
                  onChangeText={setPrompt}
                  multiline
                  placeholder="继续此会话…"
                  placeholderTextColor={c.textMuted}
                  style={[styles.input, theme.typography.body, { color: c.text }]}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="继续此会话"
                  disabled={submitting || !prompt.trim()}
                  onPress={handleResumePress}
                  style={[
                    styles.sendBtn,
                    {
                      backgroundColor: prompt.trim() && !submitting ? c.accent : c.surfaceMuted,
                    },
                  ]}
                >
                  <Text
                    style={[
                      theme.typography.captionMedium,
                      { color: prompt.trim() && !submitting ? c.accentText : c.textMuted },
                    ]}
                  >
                    {submitting ? "提交中" : "继续"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View
              style={[
                styles.readonlyBar,
                { backgroundColor: c.surfaceMuted, borderTopColor: c.border },
              ]}
            >
              <Text style={[theme.typography.caption, { color: c.textSecondary }]}>
                {activeSession?.mode === "temporary"
                  ? "临时会话中为只读模式，切回普通会话可继续此 Codex 会话。"
                  : resumeCapabilityMissing
                    ? "该设备当前不支持续聊或已撤销，仅支持只读查看。"
                    : "当前凭据无续聊权限，仅支持只读查看。"}
              </Text>
            </View>
          )}
        </KeyboardAvoidingView>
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
    paddingBottom: 24,
  },
  metaCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    marginBottom: 14,
  },
  banner: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  retryBtn: {
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginTop: 14,
  },
  userRow: {
    alignItems: "flex-end",
    marginBottom: 10,
  },
  userBubble: {
    maxWidth: "84%",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  composerWrap: {
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  composerBox: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 6,
  },
  input: {
    flex: 1,
    maxHeight: 110,
    paddingTop: 6,
    paddingBottom: 6,
    marginRight: 8,
  },
  sendBtn: {
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  readonlyBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
  },
});
