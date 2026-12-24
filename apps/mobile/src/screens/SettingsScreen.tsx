import React, { useEffect, useRef, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider.tsx";
import type { ThemeMode } from "../theme/tokens.ts";
import { useWireyn } from "../store/WireynProvider.tsx";
import { ModelPickerModal } from "../components/ModelPickerModal.tsx";

type Props = {
  onBack: () => void;
  onOpenDeviceThreads: (deviceId: string) => void;
};

export function SettingsScreen({ onBack, onOpenDeviceThreads }: Props) {
  const { theme, mode, setMode } = useTheme();
  const c = theme.colors;
  const {
    credentials,
    identity,
    models,
    devices,
    notificationPermission,
    hasScope,
    updateIdentity,
    setDefaultModel,
    issueDevicePairingCode,
    revokeDevice,
    refreshDevices,
    requestNotifications,
    disconnect,
  } = useWireyn();

  const [name, setName] = useState(identity?.name ?? "Wireyn");
  const [persona, setPersona] = useState(identity?.persona ?? "");
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const [issuingPairCode, setIssuingPairCode] = useState(false);
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [deviceFeedback, setDeviceFeedback] = useState<string | null>(null);
  const identityEditedRef = useRef(false);

  const canReadDevices = hasScope("devices:read");
  const canManageDevices = hasScope("devices:manage");

  useEffect(() => {
    if (!identity || identityEditedRef.current) return;
    setName(identity.name);
    setPersona(identity.persona);
  }, [identity]);

  const handleSaveIdentity = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (!identity) return Alert.alert("角色尚未加载，请稍后重试");
    try {
      await updateIdentity({ name: trimmed, persona: persona.trim() });
      setSavedMsg("角色设定已保存");
      setTimeout(() => setSavedMsg(null), 2000);
    } catch (error) {
      Alert.alert("保存失败", error instanceof Error ? error.message : "请稍后重试");
    }
  };

  const handleIssueDeviceCode = async () => {
    setDeviceFeedback(null);
    setIssuingPairCode(true);
    try {
      const code = await issueDevicePairingCode();
      setPairCode(code);
      setDeviceFeedback("配对码已生成，请在过期前使用。");
    } catch (err) {
      Alert.alert("生成配对码失败", err instanceof Error ? err.message : "未知错误");
    } finally {
      setIssuingPairCode(false);
    }
  };

  const handleRefreshDevices = async () => {
    setDeviceFeedback(null);
    setRefreshingDevices(true);
    try {
      await refreshDevices();
      setDeviceFeedback("设备状态已刷新。");
    } catch (err) {
      Alert.alert("刷新设备失败", err instanceof Error ? err.message : "未知错误");
    } finally {
      setRefreshingDevices(false);
    }
  };

  const handleRevokeDevice = async (deviceId: string, deviceName: string) => {
    setDeviceFeedback(null);
    setRevokingDeviceId(deviceId);
    try {
      await revokeDevice(deviceId);
      setDeviceFeedback(`已撤销「${deviceName}」的设备授权。`);
    } catch (err) {
      Alert.alert("撤销设备失败", err instanceof Error ? err.message : "未知错误");
    } finally {
      setRevokingDeviceId(null);
    }
  };

  const confirmRevokeDevice = (deviceId: string, deviceName: string) => {
    Alert.alert("撤销设备授权？", `撤销后「${deviceName}」将无法继续同步或接收任务。`, [
      { text: "取消", style: "cancel" },
      {
        text: "撤销",
        style: "destructive",
        onPress: () => void handleRevokeDevice(deviceId, deviceName),
      },
    ]);
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      await disconnect();
    } catch (err) {
      Alert.alert("断开失败", err instanceof Error ? err.message : "未知错误");
    } finally {
      setDisconnecting(false);
    }
  };

  const themeOptions: { value: ThemeMode; label: string }[] = [
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
    { value: "system", label: "跟随系统" },
  ];

  const notifLabel =
    notificationPermission === "granted"
      ? "已开启（锁屏隐藏私人内容）"
      : notificationPermission === "denied"
        ? "未开启 · 回到应用仍可查看待办和结果"
        : notificationPermission === "unavailable"
          ? "当前平台不支持系统通知"
          : "未决定";

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]} edges={["top", "bottom"]}>
      <View style={[styles.topBar, { borderBottomColor: c.border }]}>
        <Pressable accessibilityLabel="返回" onPress={onBack} style={styles.backBtn}>
          <Text style={{ color: c.text, fontSize: 18 }}>←</Text>
        </Pressable>
        <Text style={[theme.typography.heading, { color: c.text }]}>设置</Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        {/* 角色 */}
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Text style={[theme.typography.heading, { color: c.text, marginBottom: 10 }]}>
            角色
          </Text>
          <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 4 }]}>
            助手名称
          </Text>
          <TextInput
            value={name}
            onChangeText={(value) => {
              identityEditedRef.current = true;
              setName(value);
            }}
            style={[styles.input, { backgroundColor: c.surfaceMuted, color: c.text }]}
          />
          <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 4 }]}>
            基础人格与习惯
          </Text>
          <TextInput
            value={persona}
            onChangeText={(value) => {
              identityEditedRef.current = true;
              setPersona(value);
            }}
            multiline
            placeholder="简洁、可靠、自然交流。"
            placeholderTextColor={c.textMuted}
            style={[styles.input, styles.multiline, { backgroundColor: c.surfaceMuted, color: c.text }]}
          />
          <Pressable
            onPress={() => void handleSaveIdentity()}
            style={[styles.primaryBtn, { backgroundColor: c.accent }]}
          >
            <Text style={[theme.typography.captionMedium, { color: c.accentText }]}>
              {savedMsg ?? "保存角色设定"}
            </Text>
          </Pressable>
        </View>

        {/* 模型服务 */}
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Text style={[theme.typography.heading, { color: c.text, marginBottom: 8 }]}>
            模型服务
          </Text>
          <Text style={[theme.typography.caption, { color: c.textSecondary, marginBottom: 10 }]}>
            状态：{models?.configured ? "已配置（密钥由服务端保管）" : "未配置"}
          </Text>
          <Pressable
            disabled={!models?.configured}
            onPress={() => setModelModalOpen(true)}
            style={[styles.rowBtn, { backgroundColor: c.surfaceMuted }]}
          >
            <Text style={[theme.typography.body, { color: c.text }]}>全局默认模型</Text>
            <Text style={[theme.typography.captionMedium, { color: c.textSecondary }]}>
              {models?.default_model ?? "未配置"} ›
            </Text>
          </Pressable>
        </View>

        {/* 设备 */}
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <View style={styles.sectionHeader}>
            <Text style={[theme.typography.heading, { color: c.text }]}>设备</Text>
            {canReadDevices && (
              <Pressable
                disabled={refreshingDevices}
                onPress={() => void handleRefreshDevices()}
              >
                <Text style={[theme.typography.captionMedium, { color: c.textSecondary }]}>
                  {refreshingDevices ? "刷新中…" : "刷新"}
                </Text>
              </Pressable>
            )}
          </View>
          {deviceFeedback && (
            <Text
              accessibilityLiveRegion="polite"
              style={[theme.typography.caption, { color: c.statusSuccess, marginTop: 4 }]}
            >
              {deviceFeedback}
            </Text>
          )}
          {devices.length === 0 ? (
            <Text style={[theme.typography.caption, { color: c.textMuted, marginTop: 6 }]}>
              暂无已配对的电脑节点。
            </Text>
          ) : (
            devices.map((d) => {
              const canBrowseThreads =
                !d.revoked && d.capabilities.includes("history") && hasScope("activity");
              return (
              <View key={d.device_id} style={[styles.deviceRow, { borderTopColor: c.border }]}>
                <Pressable
                  disabled={!canBrowseThreads}
                  onPress={() => onOpenDeviceThreads(d.device_id)}
                  style={{ flex: 1 }}
                >
                  <Text style={[theme.typography.bodyMedium, { color: c.text }]}>
                    {d.name} · {d.revoked ? "已撤销" : d.online ? "在线" : "离线"}
                  </Text>
                  <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 2 }]}>
                    能力：{d.capabilities.join(", ") || "未上报"}
                    {canBrowseThreads ? " · 点击浏览项目会话" : ""}
                  </Text>
                </Pressable>
                {canManageDevices && !d.revoked && (
                  <Pressable
                    disabled={revokingDeviceId === d.device_id}
                    onPress={() => confirmRevokeDevice(d.device_id, d.name)}
                  >
                    <Text style={[theme.typography.captionMedium, { color: c.statusDanger }]}>
                      {revokingDeviceId === d.device_id ? "撤销中…" : "撤销"}
                    </Text>
                  </Pressable>
                )}
              </View>
              );
            })
          )}
          {canManageDevices && (
            <View style={{ marginTop: 12 }}>
              <Pressable
                disabled={issuingPairCode}
                onPress={() => void handleIssueDeviceCode()}
                style={[
                  styles.secondaryBtn,
                  { backgroundColor: c.surfaceMuted, opacity: issuingPairCode ? 0.6 : 1 },
                ]}
              >
                <Text style={[theme.typography.captionMedium, { color: c.text }]}>
                  {issuingPairCode ? "生成中…" : "生成节点配对码"}
                </Text>
              </Pressable>
              {pairCode && (
                <Text selectable style={[theme.typography.caption, { color: c.textSecondary, marginTop: 8 }]}>
                  一次性配对码（300 秒内有效）：{pairCode}
                </Text>
              )}
            </View>
          )}
        </View>

        {/* 外观 */}
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Text style={[theme.typography.heading, { color: c.text, marginBottom: 10 }]}>
            外观
          </Text>
          <View style={styles.segmentRow}>
            {themeOptions.map((opt) => {
              const active = mode === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => void setMode(opt.value)}
                  style={[
                    styles.segmentBtn,
                    { backgroundColor: active ? c.accent : c.surfaceMuted },
                  ]}
                >
                  <Text
                    style={[
                      theme.typography.captionMedium,
                      { color: active ? c.accentText : c.textSecondary },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* 通知 */}
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Text style={[theme.typography.heading, { color: c.text, marginBottom: 6 }]}>
            通知
          </Text>
          <Text style={[theme.typography.caption, { color: c.textSecondary, marginBottom: 10 }]}>
            {notifLabel}
          </Text>
          {notificationPermission !== "granted" && notificationPermission !== "unavailable" && (
            <Pressable
              onPress={() => void requestNotifications()}
              style={[styles.secondaryBtn, { backgroundColor: c.surfaceMuted }]}
            >
              <Text style={[theme.typography.captionMedium, { color: c.text }]}>
                申请通知权限
              </Text>
            </Pressable>
          )}
        </View>

        {/* 连接与凭据 */}
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Text style={[theme.typography.heading, { color: c.text, marginBottom: 6 }]}>
            连接与凭据
          </Text>
          <Text style={[theme.typography.caption, { color: c.textSecondary }]}>
            服务：{credentials?.demoMode ? "本地演示模式" : credentials?.baseUrl}
          </Text>
          <Text style={[theme.typography.micro, { color: c.textMuted, marginTop: 4, marginBottom: 12 }]}>
            权限：{credentials?.scopes.join(", ")}
          </Text>
          <Pressable
            disabled={disconnecting}
            onPress={() =>
              Alert.alert("断开并清除本机凭据？", "之后需要重新使用一次性配对码连接。", [
                { text: "取消", style: "cancel" },
                { text: "断开", style: "destructive", onPress: () => void handleDisconnect() },
              ])
            }
            style={[
              styles.dangerBtn,
              { borderColor: c.statusDanger, opacity: disconnecting ? 0.6 : 1 },
            ]}
          >
            <Text style={[theme.typography.captionMedium, { color: c.statusDanger }]}>
              {disconnecting ? "正在断开…" : "断开连接"}
            </Text>
          </Pressable>
        </View>
      </ScrollView>

      <ModelPickerModal
        visible={modelModalOpen}
        title="选择全局默认模型"
        models={models?.models ?? []}
        defaultModel={models?.default_model ?? null}
        selectedModel={models?.default_model ?? null}
        allowAuto={false}
        onSelect={(m) => {
          if (m) void setDefaultModel(m).catch(() => Alert.alert("默认模型保存失败"));
        }}
        onClose={() => setModelModalOpen(false)}
      />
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
  content: { padding: 16, paddingBottom: 36 },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    marginBottom: 14,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 4,
  },
  input: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 10,
    fontSize: 15,
  },
  multiline: {
    minHeight: 72,
    textAlignVertical: "top",
  },
  primaryBtn: {
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
  secondaryBtn: {
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
  dangerBtn: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
    alignItems: "center",
  },
  rowBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
  },
  deviceRow: {
    flexDirection: "row",
    alignItems: "center",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    marginTop: 10,
  },
  segmentRow: { flexDirection: "row", gap: 8 },
  segmentBtn: {
    flex: 1,
    borderRadius: 10,
    paddingVertical: 9,
    alignItems: "center",
  },
});
