import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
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
import { useTheme } from "../theme/ThemeProvider.tsx";
import { useWireyn } from "../store/WireynProvider.tsx";

function hasCustomIdentity(identity: {
  name: string;
  persona: string;
  avatar_ref: string | null;
  version: number;
}): boolean {
  return (
    identity.version > 1 ||
    identity.name.trim().toLowerCase() !== "wireyn" ||
    identity.persona.trim().length > 0 ||
    Boolean(identity.avatar_ref)
  );
}

export function OnboardingScreen() {
  const { theme } = useTheme();
  const c = theme.colors;
  const {
    credentials,
    identity,
    needsIdentitySetup,
    connectWithPairing,
    startDemoMode,
    updateIdentity,
    completeIdentitySetup,
    lastError,
    refreshAll,
  } = useWireyn();

  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:8787");
  const [pairingCode, setPairingCode] = useState("");
  const [deviceName, setDeviceName] = useState(
    Platform.OS === "ios" ? "iPhone" : "Android",
  );
  const [assistantName, setAssistantName] = useState(identity?.name ?? "Wireyn");
  const [persona, setPersona] = useState(identity?.persona ?? "");
  const [busy, setBusy] = useState(false);
  const [retryingIdentity, setRetryingIdentity] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const identityEditedRef = useRef(false);

  const showIdentityStep = Boolean(credentials && needsIdentitySetup);

  useEffect(() => {
    if (!identity) return;
    if (hasCustomIdentity(identity)) {
      completeIdentitySetup();
      return;
    }
    if (identityEditedRef.current) return;
    setAssistantName(identity.name);
    setPersona(identity.persona);
  }, [completeIdentitySetup, identity]);

  const handlePair = async () => {
    setError(null);
    if (!baseUrl.trim() || !pairingCode.trim()) {
      setError("请填写服务器地址和一次性配对码。");
      return;
    }
    setBusy(true);
    try {
      await connectWithPairing(baseUrl, pairingCode, deviceName);
    } catch (err) {
      setError(err instanceof Error ? err.message : "连接或配对失败");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveIdentity = async () => {
    setError(null);
    const trimmed = assistantName.trim();
    if (!trimmed) {
      setError("助手名称不能为空。");
      return;
    }
    setBusy(true);
    try {
      await updateIdentity({ name: trimmed, persona: persona.trim() });
      completeIdentitySetup();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存角色设定失败");
    } finally {
      setBusy(false);
    }
  };

  const handleRetryIdentity = async () => {
    setError(null);
    setRetryingIdentity(true);
    try {
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取身份失败");
    } finally {
      setRetryingIdentity(false);
    }
  };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: c.bg }]}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <Text style={[theme.typography.micro, { color: c.textMuted, marginBottom: 6 }]}>
            WIREYN
          </Text>
          {!showIdentityStep ? (
            <>
              <Text style={[theme.typography.title, { color: c.text, marginBottom: 8 }]}>
                连接你的私人服务
              </Text>
              <Text style={[theme.typography.body, { color: c.textSecondary, marginBottom: 24 }]}>
                使用管理端签发的一次性移动端配对码完成授权。App 仅保存可撤销的客户端凭据，不会保存服务器管理密钥。
              </Text>

              <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 6 }]}>
                服务器地址（HTTPS 或本机回环 HTTP）
              </Text>
              <TextInput
                value={baseUrl}
                onChangeText={setBaseUrl}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="https://wireyn.example.com"
                placeholderTextColor={c.textMuted}
                style={[
                  styles.input,
                  { backgroundColor: c.surface, borderColor: c.border, color: c.text },
                ]}
              />

              <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 6 }]}>
                一次性配对码
              </Text>
              <TextInput
                value={pairingCode}
                onChangeText={setPairingCode}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="由管理端 POST /v1/clients/pairing 生成"
                placeholderTextColor={c.textMuted}
                style={[
                  styles.input,
                  { backgroundColor: c.surface, borderColor: c.border, color: c.text },
                ]}
              />

              <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 6 }]}>
                此设备名称
              </Text>
              <TextInput
                value={deviceName}
                onChangeText={setDeviceName}
                placeholder="我的手机"
                placeholderTextColor={c.textMuted}
                style={[
                  styles.input,
                  { backgroundColor: c.surface, borderColor: c.border, color: c.text },
                ]}
              />

              {error && (
                <Text style={[theme.typography.caption, { color: c.statusDanger, marginBottom: 12 }]}>
                  {error}
                </Text>
              )}

              <Pressable
                disabled={busy}
                onPress={() => void handlePair()}
                style={[styles.primaryBtn, { backgroundColor: c.accent, opacity: busy ? 0.6 : 1 }]}
              >
                {busy ? (
                  <ActivityIndicator color={c.accentText} />
                ) : (
                  <Text style={[theme.typography.bodyMedium, { color: c.accentText }]}>
                    配对并连接
                  </Text>
                )}
              </Pressable>

              <Pressable
                disabled={busy}
                onPress={() => void startDemoMode()}
                style={[
                  styles.secondaryBtn,
                  { backgroundColor: c.surfaceMuted, borderColor: c.border },
                ]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.text }]}>
                  先用本地演示模式体验
                </Text>
              </Pressable>
            </>
          ) : !identity ? (
            <>
              <Text style={[theme.typography.title, { color: c.text, marginBottom: 8 }]}>
                正在读取已有身份
              </Text>
              {retryingIdentity ? (
                <ActivityIndicator color={c.accent} style={{ marginTop: 24 }} />
              ) : lastError || error ? (
                <>
                  <Text style={[theme.typography.caption, { color: c.statusDanger, marginBottom: 16 }]}>
                    {error ?? lastError}
                  </Text>
                  <Pressable
                    onPress={() => void handleRetryIdentity()}
                    style={[styles.primaryBtn, { backgroundColor: c.accent }]}
                  >
                    <Text style={[theme.typography.bodyMedium, { color: c.accentText }]}>
                      重试
                    </Text>
                  </Pressable>
                </>
              ) : (
                <>
                  <Text style={[theme.typography.body, { color: c.textSecondary, marginBottom: 24 }]}>
                    配对成功后将读取服务器上已有的身份。已有自定义身份会直接进入对话，不会覆盖现有设定。
                  </Text>
                  <ActivityIndicator color={c.accent} />
                </>
              )}
            </>
          ) : (
            <>
              <Text style={[theme.typography.title, { color: c.text, marginBottom: 8 }]}>
                设置你的助手
              </Text>
              <Text style={[theme.typography.body, { color: c.textSecondary, marginBottom: 24 }]}>
                Wireyn 是应用名；聊天界面会显示你为她起的名字。之后可随时在设置中修改，切换模型也不会影响同一身份。
              </Text>

              <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 6 }]}>
                助手名称
              </Text>
              <TextInput
                value={assistantName}
                onChangeText={(value) => {
                  identityEditedRef.current = true;
                  setAssistantName(value);
                }}
                placeholder="例如：Mina 或保留中性名称"
                placeholderTextColor={c.textMuted}
                style={[
                  styles.input,
                  { backgroundColor: c.surface, borderColor: c.border, color: c.text },
                ]}
              />

              <Text style={[theme.typography.captionMedium, { color: c.textSecondary, marginBottom: 6 }]}>
                基础性格与表达习惯（可选）
              </Text>
              <TextInput
                value={persona}
                onChangeText={(value) => {
                  identityEditedRef.current = true;
                  setPersona(value);
                }}
                multiline
                placeholder="保持简洁、直接，工作和生活都用同一个自然语气。"
                placeholderTextColor={c.textMuted}
                style={[
                  styles.input,
                  styles.multiline,
                  { backgroundColor: c.surface, borderColor: c.border, color: c.text },
                ]}
              />

              {error && (
                <Text style={[theme.typography.caption, { color: c.statusDanger, marginBottom: 12 }]}>
                  {error}
                </Text>
              )}

              <Pressable
                disabled={busy}
                onPress={() => void handleSaveIdentity()}
                style={[styles.primaryBtn, { backgroundColor: c.accent, opacity: busy ? 0.6 : 1 }]}
              >
                {busy ? (
                  <ActivityIndicator color={c.accentText} />
                ) : (
                  <Text style={[theme.typography.bodyMedium, { color: c.accentText }]}>
                    进入对话
                  </Text>
                )}
              </Pressable>

              <Pressable
                disabled={busy}
                onPress={completeIdentitySetup}
                style={[
                  styles.secondaryBtn,
                  { backgroundColor: c.surfaceMuted, borderColor: c.border },
                ]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.text }]}>
                  沿用已有设定
                </Text>
              </Pressable>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    flexGrow: 1,
    justifyContent: "center",
    padding: 24,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 16,
    fontSize: 15,
  },
  multiline: {
    minHeight: 88,
    textAlignVertical: "top",
  },
  primaryBtn: {
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: "center",
    marginTop: 4,
  },
  secondaryBtn: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 10,
  },
});
