import React, { useEffect, useRef, useState } from "react";
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WireynApiError, type Message } from "@wireyn/client";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";
import { SidebarDrawer } from "../components/SidebarDrawer.tsx";
import { ModelPickerModal } from "../components/ModelPickerModal.tsx";
import { StatusPill } from "../components/StatusBadge.tsx";

type Props = {
  onOpenActivities: (sessionId?: string) => void;
  onOpenActivityDetail: (activityId: string) => void;
  onOpenCodexThreads: () => void;
  onOpenSettings: () => void;
};

export function ChatScreen({
  onOpenActivities,
  onOpenActivityDetail,
  onOpenCodexThreads,
  onOpenSettings,
}: Props) {
  const { theme } = useTheme();
  const c = theme.colors;
  const {
    identity,
    models,
    activeSessionId,
    activeSession,
    messagesBySession,
    activities,
    streamingMessageId,
    pendingModelError,
    drafts,
    setDraft,
    clearModelError,
    lastError,
    clearError,
    createSession,
    deleteSession,
    setSessionModel,
    sendMessage,
    abortStreamingMessage,
    pendingAttentionCount,
  } = useWireyn();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [oneShotModel, setOneShotModel] = useState<string | null>(null);
  const [sendingBySession, setSendingBySession] = useState<Record<string, boolean>>({});
  const listRef = useRef<FlatList<Message>>(null);
  const activeSessionIdRef = useRef(activeSessionId);
  const restoredModelErrorRef = useRef<NonNullable<typeof pendingModelError> | null>(null);

  const messages = messagesBySession[activeSessionId] ?? [];
  const draft = drafts[activeSessionId] ?? "";
  const isSending = sendingBySession[activeSessionId] === true;
  const isTemporary = activeSession?.mode === "temporary";
  const effectiveModel =
    oneShotModel ?? activeSession?.model_preference ?? models?.default_model ?? null;
  const titleText =
    activeSession && !activeSession.is_main
      ? activeSession.title
      : identity?.name || "Wireyn";

  useEffect(() => {
    setOneShotModel(null);
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    if (!pendingModelError) {
      restoredModelErrorRef.current = null;
      return;
    }
    if (restoredModelErrorRef.current === pendingModelError) return;
    restoredModelErrorRef.current = pendingModelError;
    if (pendingModelError.sessionId !== activeSessionId) return;
    if (!(drafts[activeSessionId] ?? "").trim()) {
      setDraft(activeSessionId, pendingModelError.text);
    }
  }, [activeSessionId, drafts, pendingModelError, setDraft]);

  useEffect(() => {
    if (messages.length > 0) {
      setTimeout(() => listRef.current?.scrollToEnd({ animated: false }), 50);
    }
  }, [messages.length, activeSessionId]);

  const handleSend = async () => {
    const sessionId = activeSessionId;
    const text = draft.trim();
    if (!text || streamingMessageId || sendingBySession[sessionId]) return;
    const chosen = oneShotModel ?? undefined;
    setSendingBySession((prev) => ({ ...prev, [sessionId]: true }));
    try {
      const accepted = await sendMessage(sessionId, text, chosen);
      if (!accepted) return;
      if (activeSessionIdRef.current === sessionId) {
        setOneShotModel(null);
      }
    } finally {
      setSendingBySession((prev) => ({ ...prev, [sessionId]: false }));
    }
  };

  const handleEndTemporary = () => {
    if (!activeSession || activeSession.mode !== "temporary") return;
    const sessionId = activeSession.id;
    Alert.alert(
      "结束临时会话并清理？",
      "临时会话正文将在服务端删除，不会进入普通历史或长期记忆索引。若仍有后台执行，系统会再次确认是否停止。",
      [
        { text: "取消", style: "cancel" },
        {
          text: "结束并清理",
          style: "destructive",
          onPress: () => {
            void deleteSession(sessionId, false)
              .catch((error) => {
                if (!(error instanceof WireynApiError) || error.status !== 409) {
                  Alert.alert(
                    "无法结束临时会话",
                    "当前凭据没有清理权限，或服务暂时不可用。请稍后重试。",
                  );
                  return;
                }
                Alert.alert(
                  "仍有后台执行",
                  "结束临时会话需要先停止正在排队或运行的执行。是否停止并清理？",
                  [
                    { text: "取消", style: "cancel" },
                    {
                      text: "停止并清理",
                      style: "destructive",
                      onPress: () => {
                        void deleteSession(sessionId, true).catch(() => {
                          Alert.alert(
                            "无法停止后台执行",
                            "当前凭据没有停止并删除的权限，或服务暂时不可用。",
                          );
                        });
                      },
                    },
                  ],
                );
              });
          },
        },
      ],
    );
  };

  const handleNewSessionMenu = () => {
    Alert.alert("新建会话", "默认创建普通会话；临时会话不会进入普通历史或跨会话搜索。", [
      { text: "新建普通会话", onPress: () => void createSession("normal").catch(() => Alert.alert("创建会话失败")) },
      { text: "新建临时会话", onPress: () => void createSession("temporary").catch(() => Alert.alert("创建临时会话失败")) },
      { text: "取消", style: "cancel" },
    ]);
  };

  const renderItem = ({ item }: { item: Message }) => {
    if (item.role === "user") {
      return (
        <View style={styles.userRow}>
          <View
            style={[
              styles.userBubble,
              { backgroundColor: c.userBubble, borderRadius: theme.radii.lg },
            ]}
          >
            <Text style={[theme.typography.body, { color: c.userBubbleText }]}>{item.text}</Text>
          </View>
        </View>
      );
    }

    const linkedAct = item.activity_id
      ? activities.find((a) => a.id === item.activity_id)
      : null;

    return (
      <View style={styles.assistantRow}>
        <Text style={[theme.typography.body, { color: c.text }]}>
          {item.text || (item.status === "streaming" ? "…" : "")}
        </Text>

        {item.status === "aborted" && (
          <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 4 }]}>
            已停止生成
          </Text>
        )}
        {item.status === "failed" && (
          <Text style={[theme.typography.micro, { color: c.statusDanger, marginTop: 4 }]}>
            回复失败，请稍后重试
          </Text>
        )}

        {!isTemporary && item.activity_id && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="查看关联活动"
            onPress={() => onOpenActivityDetail(item.activity_id!)}
            style={[
              styles.activityCard,
              { backgroundColor: c.surface, borderColor: c.border },
              theme.shadows.subtle,
            ]}
          >
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text
                numberOfLines={1}
                style={[theme.typography.captionMedium, { color: c.text }]}
              >
                {linkedAct?.title ?? "关联活动"}
              </Text>
              <Text
                numberOfLines={1}
                style={[theme.typography.micro, { color: c.textSecondary, marginTop: 2 }]}
              >
                {linkedAct?.summary ?? "点击查看进展与执行记录"}
              </Text>
            </View>
            {linkedAct ? (
              <StatusPill state={linkedAct.state} />
            ) : (
              <Text style={[theme.typography.captionMedium, { color: c.textSecondary }]}>
                查看 →
              </Text>
            )}
          </Pressable>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]} edges={["top", "bottom"]}>
      <View style={[styles.topBar, { borderBottomColor: c.border }]}>
        <Pressable
          accessibilityLabel="打开侧边栏"
          onPress={() => setDrawerOpen(true)}
          style={styles.topBtn}
        >
          <Text style={{ color: c.text, fontSize: 19 }}>☰</Text>
          {pendingAttentionCount > 0 && (
            <View style={[styles.dot, { backgroundColor: c.statusAttention }]} />
          )}
        </Pressable>

        <Pressable
          accessibilityLabel="选择模型"
          onPress={() => setModelPickerOpen(true)}
          style={styles.titleWrap}
        >
          <Text numberOfLines={1} style={[theme.typography.heading, { color: c.text }]}>
            {titleText}
          </Text>
          <Text numberOfLines={1} style={[theme.typography.micro, { color: c.textMuted }]}>
            {effectiveModel ? `模型：${effectiveModel}` : "自动选择模型"}
            {oneShotModel ? "（仅本次）" : ""}
          </Text>
        </Pressable>

        <Pressable
          accessibilityLabel="新建会话"
          onPress={handleNewSessionMenu}
          style={styles.topBtn}
        >
          <Text style={{ color: c.text, fontSize: 22 }}>＋</Text>
        </Pressable>
      </View>

      {isTemporary && (
        <View style={[styles.tempBanner, { backgroundColor: c.tempBannerBg }]}>
          <Text style={[theme.typography.captionMedium, { color: c.tempBannerText, flex: 1 }]}>
            临时会话 · 不进入普通历史，暂不支持委派持久任务
          </Text>
          <Pressable onPress={handleEndTemporary} style={styles.tempEndBtn}>
            <Text style={[theme.typography.captionMedium, { color: c.tempBannerText }]}>
              结束并清理
            </Text>
          </Pressable>
        </View>
      )}

      {lastError && (
        <Pressable
          onPress={clearError}
          style={[styles.errorBanner, { backgroundColor: c.statusDangerBg }]}
        >
          <Text style={[theme.typography.caption, { color: c.statusDanger }]}>
            {lastError}（点击关闭）
          </Text>
        </Pressable>
      )}

      {pendingModelError && (
        <View
          style={[
            styles.errorBanner,
            { backgroundColor: c.statusAttentionBg, flexDirection: "row", alignItems: "center" },
          ]}
        >
          <Text style={[theme.typography.caption, { color: c.statusAttention, flex: 1 }]}>
            所选模型 {pendingModelError.requested} 当前不可用。
          </Text>
          <Pressable
            onPress={() => {
              clearModelError();
              setModelPickerOpen(true);
            }}
            style={{ marginLeft: 8 }}
          >
            <Text style={[theme.typography.captionMedium, { color: c.statusAttention }]}>
              更换模型
            </Text>
          </Pressable>
          <Pressable onPress={clearModelError} style={{ marginLeft: 10 }}>
            <Text style={[theme.typography.caption, { color: c.textMuted }]}>关闭</Text>
          </Pressable>
        </View>
      )}

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        {messages.length === 0 ? (
          <View style={styles.empty}>
            <Text style={[theme.typography.title, { color: c.text, marginBottom: 6 }]}>
              {isTemporary
                ? "这是一段临时会话"
                : `你好，我是 ${identity?.name || "Wireyn"}`}
            </Text>
            <Text
              style={[
                theme.typography.body,
                { color: c.textSecondary, textAlign: "center", maxWidth: 280 },
              ]}
            >
              {isTemporary
                ? "内容不会写入普通历史或跨会话搜索，结束时可立即清理。"
                : "直接聊天或交代任务，后台进展会归入活动页，不打断你的对话。"}
            </Text>
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(m) => m.id}
            renderItem={renderItem}
            contentContainerStyle={styles.listContent}
            keyboardDismissMode="interactive"
          />
        )}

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
              value={draft}
              onChangeText={(text) => setDraft(activeSessionId, text)}
              editable={!isSending}
              multiline
              placeholder={isTemporary ? "临时对话…" : `发消息给 ${identity?.name || "Wireyn"}…`}
              placeholderTextColor={c.textMuted}
              style={[
                styles.input,
                theme.typography.body,
                { color: c.text },
              ]}
            />
            {streamingMessageId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="停止生成"
                onPress={() => void abortStreamingMessage()}
                style={[styles.sendBtn, { backgroundColor: c.statusDanger }]}
              >
                <Text style={[theme.typography.captionMedium, { color: "#FFFFFF" }]}>停止</Text>
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="发送消息"
                disabled={!draft.trim() || isSending}
                onPress={() => void handleSend()}
                style={[
                  styles.sendBtn,
                  {
                    backgroundColor: draft.trim() && !isSending ? c.accent : c.surfaceMuted,
                  },
                ]}
              >
                <Text
                  style={[
                    theme.typography.captionMedium,
                    { color: draft.trim() && !isSending ? c.accentText : c.textMuted },
                  ]}
                >
                  {isSending ? "发送中" : "发送"}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>

      <SidebarDrawer
        visible={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onOpenActivities={() => onOpenActivities(isTemporary ? activeSessionId : undefined)}
        onOpenCodexThreads={onOpenCodexThreads}
        onOpenSettings={onOpenSettings}
        onNewNormal={() => void createSession("normal").catch(() => Alert.alert("创建会话失败"))}
        onNewTemporary={() => void createSession("temporary").catch(() => Alert.alert("创建临时会话失败"))}
      />

      <ModelPickerModal
        visible={modelPickerOpen}
        title="选择本次对话模型"
        models={models?.models ?? []}
        defaultModel={models?.default_model ?? null}
        selectedModel={oneShotModel ?? activeSession?.model_preference ?? null}
        autoLabel={`自动（跟随默认：${models?.default_model ?? "未配置"}）`}
        onSelect={(m) => {
          setOneShotModel(m);
          if (activeSession && m !== null) {
            Alert.alert("应用范围", "仅用于下一条消息，还是设为当前会话默认？", [
              { text: "仅本次" },
              {
                text: "设为本会话",
                onPress: () => {
                  setOneShotModel(null);
                  void setSessionModel(activeSession.id, m).catch(() => Alert.alert("会话模型保存失败"));
                },
              },
            ]);
          } else if (activeSession && m === null) {
            void setSessionModel(activeSession.id, null).catch(() => Alert.alert("恢复默认模型失败"));
          }
        }}
        onClose={() => setModelPickerOpen(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  topBtn: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    position: "absolute",
    top: 8,
    right: 8,
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  titleWrap: {
    flex: 1,
    alignItems: "center",
    paddingHorizontal: 8,
  },
  tempBanner: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  tempEndBtn: {
    marginLeft: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  errorBanner: {
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  empty: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 28,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 20,
  },
  userRow: {
    alignItems: "flex-end",
    marginBottom: 14,
  },
  userBubble: {
    maxWidth: "82%",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  assistantRow: {
    alignItems: "flex-start",
    marginBottom: 18,
  },
  activityCard: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    marginTop: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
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
    maxHeight: 120,
    paddingTop: 6,
    paddingBottom: 6,
    marginRight: 8,
  },
  sendBtn: {
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },
});
