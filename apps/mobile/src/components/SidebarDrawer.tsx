import React, { useEffect, useState } from "react";
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WireynApiError, type Session } from "@wireyn/client";
import { groupSessionsByRecency } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";

type Props = {
  visible: boolean;
  onClose: () => void;
  onOpenActivities: () => void;
  onOpenCodexThreads: () => void;
  onOpenSettings: () => void;
  onNewNormal: () => void;
  onNewTemporary: () => void;
};

export function SidebarDrawer({
  visible,
  onClose,
  onOpenActivities,
  onOpenCodexThreads,
  onOpenSettings,
  onNewNormal,
  onNewTemporary,
}: Props) {
  const { theme } = useTheme();
  const c = theme.colors;
  const {
    identity,
    sessions,
    activeSessionId,
    activeSession,
    hasScope,
    selectSession,
    searchSessions,
    renameSession,
    archiveSession,
    deleteSession,
    clearSession,
    setDraft,
    pendingAttentionCount,
  } = useWireyn();

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Session[] | null>(null);
  const [actionSession, setActionSession] = useState<Session | null>(null);
  const [renaming, setRenaming] = useState<Session | null>(null);
  const [renameText, setRenameText] = useState("");

  useEffect(() => {
    if (!visible) {
      setQuery("");
      setSearchResults(null);
      setActionSession(null);
      setRenaming(null);
      return;
    }
  }, [visible]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults(null);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void searchSessions(trimmed)
        .then((res) => {
          if (alive) setSearchResults(res);
        })
        .catch(() => {});
    }, 200);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, searchSessions]);

  const { main, groups } = groupSessionsByRecency(searchResults ?? sessions);

  const clearHistory = (session: Session) => {
    void clearSession(session.id).catch(() => Alert.alert("清空会话失败"));
  };

  const confirmDelete = (session: Session) => {
    Alert.alert(
      session.mode === "temporary" ? "结束临时会话？" : "删除会话？",
      session.mode === "temporary"
        ? "此会话的正文将在服务端删除，且不会进入普通历史。若仍有后台执行，系统会再次确认是否停止。"
        : "删除后将无法恢复此会话消息。",
      [
        { text: "取消", style: "cancel" },
        {
          text: "确认",
          style: "destructive",
          onPress: () => {
            void deleteSession(session.id, false)
              .catch((error) => {
                if (!(error instanceof WireynApiError) || error.status !== 409) {
                  Alert.alert(
                    session.mode === "temporary" ? "无法结束临时会话" : "无法删除会话",
                    "当前凭据没有清理权限，或服务暂时不可用。请稍后重试。",
                  );
                  return;
                }
                Alert.alert(
                  "仍有后台执行",
                  "删除会话需要先停止正在排队或运行的执行。是否停止并删除？",
                  [
                    { text: "取消", style: "cancel" },
                    {
                      text: "停止并删除",
                      style: "destructive",
                      onPress: () => {
                        void deleteSession(session.id, true).catch(() => {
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

  const openSessionActions = (session: Session) => {
    if (session.is_main) {
      Alert.alert(session.title, "永久主对话不能归档或删除。", [
        {
          text: "清空当前显示历史",
          style: "destructive",
          onPress: () => clearHistory(session),
        },
        { text: "取消", style: "cancel" },
      ]);
      return;
    }
    setActionSession(session);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.root}>
        <SafeAreaView
          style={[
            styles.drawer,
            { backgroundColor: c.surface, borderRightColor: c.border },
            theme.shadows.drawer,
          ]}
          edges={["top", "bottom", "left"]}
        >
          <View style={styles.header}>
            <Text style={[theme.typography.title, { color: c.text }]}>
              {identity?.name || "Wireyn"}
            </Text>
            <Pressable
              accessibilityLabel="关闭侧边栏"
              onPress={onClose}
              style={styles.iconBtn}
            >
              <Text style={{ color: c.textSecondary, fontSize: 18 }}>✕</Text>
            </Pressable>
          </View>

          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索普通会话…"
            placeholderTextColor={c.textMuted}
            style={[
              styles.search,
              {
                backgroundColor: c.surfaceMuted,
                color: c.text,
                fontSize: theme.typography.body.fontSize,
              },
            ]}
          />

          <View style={styles.quickRow}>
            <Pressable
              onPress={() => {
                onClose();
                onNewNormal();
              }}
              style={[styles.quickBtn, { backgroundColor: c.surfaceMuted }]}
            >
              <Text style={[theme.typography.captionMedium, { color: c.text }]}>+ 新建对话</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                onClose();
                onNewTemporary();
              }}
              style={[styles.quickBtn, { backgroundColor: c.tempBannerBg }]}
            >
              <Text style={[theme.typography.captionMedium, { color: c.tempBannerText }]}>
                临时会话
              </Text>
            </Pressable>
          </View>

          {activeSession?.mode === "normal" && hasScope("activity") && (
          <Pressable
            onPress={() => {
              onClose();
              onOpenActivities();
            }}
            style={[styles.navRow, { backgroundColor: c.surfaceMuted }]}
          >
            <Text style={[theme.typography.bodyMedium, { color: c.text }]}>活动</Text>
            {pendingAttentionCount > 0 && (
              <View
                style={[styles.badge, { backgroundColor: c.statusAttention }]}
              >
                <Text style={[theme.typography.micro, { color: "#FFFFFF" }]}>
                  {pendingAttentionCount} 待处理
                </Text>
              </View>
            )}
          </Pressable>
          )}
          {activeSession?.mode === "normal" && hasScope("activity") && hasScope("devices:read") && (
          <Pressable
            onPress={() => {
              onClose();
              onOpenCodexThreads();
            }}
            style={[styles.navRow, { backgroundColor: c.surfaceMuted }]}
          >
            <Text style={[theme.typography.bodyMedium, { color: c.text }]}>项目会话</Text>
            <Text style={[theme.typography.micro, { color: c.textMuted }]}>Codex</Text>
          </Pressable>
          )}

          <ScrollView style={styles.list} contentContainerStyle={{ paddingBottom: 16 }}>
            {main && (
              <Pressable
                onPress={() => {
                  void selectSession(main.id);
                  onClose();
                }}
                onLongPress={() => openSessionActions(main)}
                style={[
                  styles.sessionRow,
                  activeSessionId === main.id && { backgroundColor: c.surfaceMuted },
                ]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.text }]}>
                  {main.title}
                </Text>
                <Text style={[theme.typography.micro, { color: c.textMuted }]}>固定</Text>
              </Pressable>
            )}

            {groups.map((group) => (
              <View key={group.key} style={{ marginTop: 14 }}>
                <Text
                  style={[
                    theme.typography.micro,
                    { color: c.textMuted, paddingHorizontal: 10, marginBottom: 4 },
                  ]}
                >
                  {group.title}
                </Text>
                {group.items.map((s) => (
                  <Pressable
                    key={s.id}
                    onPress={() => {
                      void selectSession(s.id);
                      onClose();
                    }}
                    onLongPress={() => openSessionActions(s)}
                    style={[
                      styles.sessionRow,
                      activeSessionId === s.id && { backgroundColor: c.surfaceMuted },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[theme.typography.body, { color: c.text, flex: 1 }]}
                    >
                      {s.title}
                    </Text>
                    {s.mode === "temporary" && (
                      <Text
                        style={[
                          theme.typography.micro,
                          { color: c.tempBannerText, marginLeft: 6 },
                        ]}
                      >
                        临时
                      </Text>
                    )}
                  </Pressable>
                ))}
              </View>
            ))}
          </ScrollView>

          <View style={[styles.footer, { borderTopColor: c.border }]}>
            <Pressable
              onPress={() => {
                onClose();
                onOpenSettings();
              }}
              style={styles.settingsBtn}
            >
              <Text style={[theme.typography.bodyMedium, { color: c.text }]}>设置</Text>
              <Text style={[theme.typography.caption, { color: c.textMuted }]}>Wireyn</Text>
            </Pressable>
          </View>
        </SafeAreaView>

        <Pressable style={[styles.scrim, { backgroundColor: c.overlay }]} onPress={onClose} />
      </View>

      <Modal
        visible={actionSession !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setActionSession(null)}
      >
        <Pressable
          style={[styles.renameBackdrop, { backgroundColor: c.overlay }]}
          onPress={() => setActionSession(null)}
        >
          {actionSession && (
            <Pressable style={[styles.renameBox, { backgroundColor: c.surface }]}>
              <Text
                numberOfLines={1}
                style={[theme.typography.heading, { color: c.text, marginBottom: 12 }]}
              >
                {actionSession.title}
              </Text>
              <Pressable
                onPress={() => {
                  const target = actionSession;
                  setActionSession(null);
                  setRenaming(target);
                  setRenameText(target.title);
                }}
                style={[styles.actionBtn, { backgroundColor: c.surfaceMuted }]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.text }]}>重命名</Text>
              </Pressable>
              {actionSession.mode === "normal" && (
                <Pressable
                  onPress={() => {
                    const target = actionSession;
                    setActionSession(null);
                    void archiveSession(target.id, true)
                      .then(() => setDraft(target.id, ""))
                      .catch(() => Alert.alert("归档失败"));
                  }}
                  style={[styles.actionBtn, { backgroundColor: c.surfaceMuted }]}
                >
                  <Text style={[theme.typography.bodyMedium, { color: c.text }]}>归档</Text>
                </Pressable>
              )}
              <Pressable
                onPress={() => {
                  const target = actionSession;
                  setActionSession(null);
                  confirmDelete(target);
                }}
                style={[styles.actionBtn, { backgroundColor: c.statusDangerBg }]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.statusDanger }]}>
                  {actionSession.mode === "temporary" ? "结束并清理" : "删除"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setActionSession(null)}
                style={[styles.actionBtn, { backgroundColor: c.surfaceMuted }]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.text }]}>取消</Text>
              </Pressable>
            </Pressable>
          )}
        </Pressable>
      </Modal>

      <Modal
        visible={renaming !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setRenaming(null)}
      >
        <Pressable
          style={[styles.renameBackdrop, { backgroundColor: c.overlay }]}
          onPress={() => setRenaming(null)}
        >
          <Pressable style={[styles.renameBox, { backgroundColor: c.surface }]}>
            <Text style={[theme.typography.heading, { color: c.text, marginBottom: 10 }]}>
              重命名会话
            </Text>
            <TextInput
              value={renameText}
              onChangeText={setRenameText}
              autoFocus
              style={[
                styles.search,
                { backgroundColor: c.surfaceMuted, color: c.text, marginBottom: 12 },
              ]}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                onPress={() => setRenaming(null)}
                style={[styles.quickBtn, { backgroundColor: c.surfaceMuted }]}
              >
                <Text style={[theme.typography.captionMedium, { color: c.text }]}>取消</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  const target = renaming;
                  const nextTitle = renameText.trim();
                  setRenaming(null);
                  if (target && nextTitle) {
                    void renameSession(target.id, nextTitle);
                  }
                }}
                style={[styles.quickBtn, { backgroundColor: c.accent }]}
              >
                <Text style={[theme.typography.captionMedium, { color: c.accentText }]}>保存</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    flexDirection: "row",
  },
  drawer: {
    width: "82%",
    maxWidth: 320,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
  },
  scrim: {
    flex: 1,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 12,
  },
  iconBtn: {
    padding: 6,
  },
  search: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 10,
  },
  quickRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 10,
  },
  quickBtn: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 9,
    paddingHorizontal: 10,
    alignItems: "center",
  },
  navRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    marginBottom: 8,
  },
  badge: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  list: {
    flex: 1,
  },
  sessionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
  },
  settingsBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  renameBackdrop: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
  },
  renameBox: {
    borderRadius: 16,
    padding: 18,
  },
  actionBtn: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    marginBottom: 6,
  },
});
