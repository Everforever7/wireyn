import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { DeviceThreadsResponse } from "@wireyn/client";
import { formatRelativeTime, groupThreadsByProject } from "../logic/format.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";

type Props = {
  initialDeviceId?: string;
  onBack: () => void;
  onSelectThread: (deviceId: string, threadId: string) => void;
};

export function CodexThreadsScreen({
  initialDeviceId,
  onBack,
  onSelectThread,
}: Props) {
  const { theme } = useTheme();
  const c = theme.colors;
  const { devices, refreshDevices, loadDeviceThreads } = useWireyn();

  const capableDevices = useMemo(
    () => devices.filter((d) => !d.revoked && d.capabilities.includes("history")),
    [devices],
  );
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(
    initialDeviceId ?? capableDevices[0]?.device_id ?? devices[0]?.device_id ?? null,
  );
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [data, setData] = useState<DeviceThreadsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSequenceRef = useRef(0);

  useEffect(() => {
    void refreshDevices().catch(() => {});
  }, [refreshDevices]);

  useEffect(() => {
    if (devices.length === 0) return;
    const selected = devices.find((d) => d.device_id === selectedDeviceId);
    if (selected && !selected.revoked && selected.capabilities.includes("history")) return;
    const nextDeviceId = capableDevices[0]?.device_id ?? null;
    if (nextDeviceId === selectedDeviceId) return;
    setSelectedDeviceId(nextDeviceId);
    setSelectedCwd(null);
    setData(null);
    setError(null);
  }, [capableDevices, devices, selectedDeviceId]);

  const fetchThreads = useCallback(async (refresh = false) => {
    const deviceId = selectedDeviceId;
    if (!deviceId) {
      setData(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const sequence = ++requestSequenceRef.current;
    if (refresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const resp = await loadDeviceThreads(deviceId, {
        cwd: selectedCwd ?? undefined,
        q: query.trim() || undefined,
        refresh,
      });
      if (sequence !== requestSequenceRef.current || resp.device_id !== deviceId) return;
      setData(resp);
    } catch (err) {
      if (sequence === requestSequenceRef.current) {
        setError(err instanceof Error ? err.message : "加载项目会话失败");
      }
    } finally {
      if (sequence === requestSequenceRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [loadDeviceThreads, query, selectedCwd, selectedDeviceId]);

  useEffect(() => {
    requestSequenceRef.current += 1;
    if (!selectedDeviceId) {
      setData(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => void fetchThreads(false), 120);
    return () => clearTimeout(timer);
  }, [fetchThreads, selectedDeviceId]);

  useEffect(
    () => () => {
      requestSequenceRef.current += 1;
    },
    [],
  );

  const visibleData = data?.device_id === selectedDeviceId ? data : null;

  useEffect(() => {
    if (
      selectedCwd &&
      visibleData &&
      !visibleData.workspaces.some((workspace) => workspace.path === selectedCwd)
    ) {
      setSelectedCwd(null);
    }
  }, [selectedCwd, visibleData]);

  const groups = groupThreadsByProject(visibleData?.threads ?? []);

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]} edges={["top", "bottom"]}>
      <View style={[styles.topBar, { borderBottomColor: c.border }]}>
        <Pressable accessibilityLabel="返回" onPress={onBack} style={styles.backBtn}>
          <Text style={{ color: c.text, fontSize: 18 }}>←</Text>
        </Pressable>
        <Text style={[theme.typography.heading, { color: c.text }]}>项目会话</Text>
        <View style={{ width: 40 }} />
      </View>

      {capableDevices.length > 1 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsRow}
        >
          {capableDevices.map((d) => {
            const active = d.device_id === selectedDeviceId;
            return (
              <Pressable
                key={d.device_id}
                onPress={() => {
                  setSelectedDeviceId(d.device_id);
                  setSelectedCwd(null);
                }}
                style={[
                  styles.chip,
                  { backgroundColor: active ? c.accent : c.surfaceMuted },
                ]}
              >
                <Text
                  style={[
                    theme.typography.captionMedium,
                    { color: active ? c.accentText : c.textSecondary },
                  ]}
                >
                  {d.name}
                  {d.online ? "" : "（离线）"}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="搜索会话标题、摘要或目录…"
          placeholderTextColor={c.textMuted}
          style={[
            styles.search,
            { backgroundColor: c.surfaceMuted, color: c.text },
          ]}
        />
      </View>

      {visibleData && visibleData.workspaces.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsRow}
        >
          <Pressable
            onPress={() => setSelectedCwd(null)}
            style={[
              styles.chip,
              { backgroundColor: selectedCwd === null ? c.accent : c.surfaceMuted },
            ]}
          >
            <Text
              style={[
                theme.typography.captionMedium,
                { color: selectedCwd === null ? c.accentText : c.textSecondary },
              ]}
            >
              全部项目
            </Text>
          </Pressable>
          {visibleData.workspaces.map((ws) => {
            const active = selectedCwd === ws.path;
            return (
              <Pressable
                key={ws.path}
                onPress={() => setSelectedCwd(ws.path)}
                style={[
                  styles.chip,
                  { backgroundColor: active ? c.accent : c.surfaceMuted },
                ]}
              >
                <Text
                  style={[
                    theme.typography.captionMedium,
                    { color: active ? c.accentText : c.textSecondary },
                  ]}
                >
                  {ws.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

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
            accessibilityLabel="重试加载项目会话"
            onPress={() => void fetchThreads(Boolean(visibleData))}
          >
            <Text style={[theme.typography.captionMedium, { color: c.statusDanger }]}>
              重试
            </Text>
          </Pressable>
        </View>
      )}

      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void fetchThreads(true)} />
        }
      >
        {!selectedDeviceId ? (
          <View style={styles.empty}>
            <Text style={[theme.typography.body, { color: c.textSecondary }]}>
              暂无支持历史会话浏览的配对设备。
            </Text>
          </View>
        ) : loading && !visibleData ? (
          <View style={styles.empty}>
            <ActivityIndicator color={c.accent} />
          </View>
        ) : error && !visibleData ? (
          <View style={styles.empty}>
            <Text style={[theme.typography.body, { color: c.textSecondary }]}>
              加载失败，请重试。
            </Text>
          </View>
        ) : groups.length === 0 ? (
          <View style={styles.empty}>
            <Text style={[theme.typography.body, { color: c.textSecondary }]}>
              授权目录内暂无 Codex 会话记录。
            </Text>
          </View>
        ) : (
          groups.map((group) => (
            <View key={group.cwd} style={styles.group}>
              <Text
                style={[
                  theme.typography.captionMedium,
                  { color: c.textMuted, marginBottom: 6, paddingHorizontal: 4 },
                ]}
              >
                {group.name}
              </Text>
              <View
                style={[
                  styles.card,
                  { backgroundColor: c.surface, borderColor: c.border },
                  theme.shadows.subtle,
                ]}
              >
                {group.items.map((th, idx) => (
                  <Pressable
                    key={th.thread_id}
                    accessibilityRole="button"
                    accessibilityLabel={`${th.title}${th.active_warning ? "，桌面可能活跃" : ""}`}
                    onPress={() => onSelectThread(selectedDeviceId, th.thread_id)}
                    style={[
                      styles.row,
                      idx < group.items.length - 1 && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: c.border,
                      },
                    ]}
                  >
                    <View style={styles.rowTop}>
                      <Text
                        numberOfLines={1}
                        style={[theme.typography.bodyMedium, { color: c.text, flex: 1 }]}
                      >
                        {th.title}
                      </Text>
                      {th.active_warning && (
                        <View
                          style={[
                            styles.warnPill,
                            { backgroundColor: c.statusAttentionBg },
                          ]}
                        >
                          <Text
                            style={[
                              theme.typography.micro,
                              { color: c.statusAttention },
                            ]}
                          >
                            桌面可能活跃
                          </Text>
                        </View>
                      )}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[theme.typography.caption, { color: c.textSecondary, marginTop: 3 }]}
                    >
                      {th.git_branch ? `${th.git_branch} · ` : ""}
                      {formatRelativeTime(th.updated_at)}
                      {th.preview ? ` · ${th.preview.replace(/\s+/g, " ")}` : ""}
                    </Text>
                  </Pressable>
                ))}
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
  chipsRow: {
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 8,
  },
  chip: {
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  search: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 15,
  },
  banner: {
    marginHorizontal: 16,
    marginTop: 10,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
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
    marginBottom: 18,
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  row: {
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  warnPill: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
});
