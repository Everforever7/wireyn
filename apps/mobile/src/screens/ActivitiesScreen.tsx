import React, { useEffect, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { mergeByVersion, type ActivitySummary } from "@wireyn/client";
import { getActivityStatusMeta, groupActivities } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";
import { StatusIcon } from "../components/StatusBadge.tsx";

type Props = {
  scopedSessionId?: string;
  onBack: () => void;
  onSelectActivity: (id: string) => void;
};

export function ActivitiesScreen({
  scopedSessionId,
  onBack,
  onSelectActivity,
}: Props) {
  const { theme } = useTheme();
  const c = theme.colors;
  const { activities, activeSession, sessions, refreshActivities } = useWireyn();

  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [filterSessionOnly, setFilterSessionOnly] = useState(Boolean(scopedSessionId));
  const [scopedItems, setScopedItems] = useState<ActivitySummary[] | null>(null);
  const loadRequestRef = useRef(0);

  const scopeSessionId =
    scopedSessionId ?? (filterSessionOnly ? activeSession?.id : undefined);
  const scopeSession =
    scopeSessionId === activeSession?.id
      ? activeSession
      : sessions.find((session) => session.id === scopeSessionId) ?? null;
  const scopeIsTemporary = scopeSession?.mode === "temporary";

  const load = async () => {
    const requestId = ++loadRequestRef.current;
    setRefreshing(true);
    setLoadError(false);
    try {
      if (scopeSessionId && scopeIsTemporary) {
        setScopedItems([]);
      } else if (scopeSessionId) {
        const list = await refreshActivities(scopeSessionId);
        if (loadRequestRef.current === requestId) {
          setScopedItems(list.filter((activity) => activity.session_id === scopeSessionId));
        }
      } else {
        await refreshActivities();
        if (loadRequestRef.current === requestId) {
          setScopedItems(null);
        }
      }
    } catch {
      if (loadRequestRef.current === requestId) setLoadError(true);
      if (loadRequestRef.current === requestId && scopeSessionId) {
        setScopedItems([]);
      }
    } finally {
      if (loadRequestRef.current === requestId) {
        setRefreshing(false);
      }
    }
  };

  useEffect(() => {
    setScopedItems(null);
    void load();
    return () => {
      loadRequestRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeSessionId, scopeIsTemporary]);

  const temporarySessionIds = new Set(
    sessions
      .filter((session) => session.mode === "temporary")
      .map((session) => session.id),
  );
  if (activeSession?.mode === "temporary") {
    temporarySessionIds.add(activeSession.id);
  }
  const visibleActivities = activities.filter(
    (activity) =>
      activity.session_id === "legacy" || !temporarySessionIds.has(activity.session_id),
  );
  const sourceList = scopeSessionId
    ? (!scopeSession || !scopedItems ? [] : mergeByVersion(visibleActivities, scopedItems)).filter(
        (activity) =>
          activity.session_id === scopeSessionId &&
          !temporarySessionIds.has(activity.session_id),
      )
    : visibleActivities;
  const groups = groupActivities(sourceList);

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]} edges={["top", "bottom"]}>
      <View style={[styles.topBar, { borderBottomColor: c.border }]}>
        <Pressable accessibilityLabel="返回" onPress={onBack} style={styles.backBtn}>
          <Text style={{ color: c.text, fontSize: 18 }}>←</Text>
        </Pressable>
        <Text style={[theme.typography.heading, { color: c.text }]}>活动</Text>
        <View style={{ width: 40 }} />
      </View>

      {!scopedSessionId && activeSession && activeSession.mode === "normal" && (
        <View style={styles.filterRow}>
          <Pressable
            onPress={() => setFilterSessionOnly(false)}
            style={[
              styles.chip,
              {
                backgroundColor: !filterSessionOnly ? c.accent : c.surfaceMuted,
              },
            ]}
          >
            <Text
              style={[
                theme.typography.captionMedium,
                { color: !filterSessionOnly ? c.accentText : c.textSecondary },
              ]}
            >
              全部
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setFilterSessionOnly(true)}
            style={[
              styles.chip,
              {
                backgroundColor: filterSessionOnly ? c.accent : c.surfaceMuted,
              },
            ]}
          >
            <Text
              style={[
                theme.typography.captionMedium,
                { color: filterSessionOnly ? c.accentText : c.textSecondary },
              ]}
            >
              当前会话
            </Text>
          </Pressable>
        </View>
      )}

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void load()} />
        }
      >
        {groups.length === 0 ? (
          <View style={styles.empty}>
            <Text style={[theme.typography.body, { color: c.textSecondary }]}>
              {loadError ? "加载失败，请下拉重试。" : refreshing ? "正在加载…" : scopeIsTemporary
                ? "临时会话中的活动不会出现在活动页。"
                : "暂无活动记录。"}
            </Text>
          </View>
        ) : (
          groups.map((group) => (
            <View key={group.key} style={styles.group}>
              <Text
                style={[
                  theme.typography.captionMedium,
                  { color: c.textMuted, marginBottom: 8, paddingHorizontal: 4 },
                ]}
              >
                {group.title}
              </Text>
              <View
                style={[
                  styles.card,
                  { backgroundColor: c.surface, borderColor: c.border },
                  theme.shadows.subtle,
                ]}
              >
                {group.items.map((act, idx) => {
                  const meta = getActivityStatusMeta(act.state);
                  return (
                    <Pressable
                      key={act.id}
                      accessibilityRole="button"
                      accessibilityLabel={`${act.title}，${meta.accessibilityLabel}，${act.summary}`}
                      onPress={() => onSelectActivity(act.id)}
                      style={[
                        styles.row,
                        idx < group.items.length - 1 && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: c.border,
                        },
                      ]}
                    >
                      <StatusIcon state={act.state} size={26} />
                      <View style={styles.rowBody}>
                        <View style={styles.titleRow}>
                          <Text
                            numberOfLines={1}
                            style={[theme.typography.bodyMedium, { color: c.text, flex: 1 }]}
                          >
                            {act.title}
                          </Text>
                          <Text
                            style={[
                              theme.typography.micro,
                              { color: c.textMuted, marginLeft: 8 },
                            ]}
                          >
                            {meta.label}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={[theme.typography.caption, { color: c.textSecondary, marginTop: 2 }]}
                        >
                          {act.summary || act.goal}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ))
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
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
  filterRow: {
    flexDirection: "row",
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  chip: {
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  content: {
    padding: 16,
    paddingBottom: 28,
  },
  empty: {
    paddingVertical: 60,
    alignItems: "center",
  },
  group: {
    marginBottom: 20,
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 12,
  },
  rowBody: {
    flex: 1,
    marginLeft: 12,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
  },
});
