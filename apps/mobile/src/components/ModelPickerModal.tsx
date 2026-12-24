import React from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { ModelInfo } from "@wireyn/client";
import { useTheme } from "../theme/ThemeProvider.tsx";

type Props = {
  visible: boolean;
  title: string;
  models: ModelInfo[];
  defaultModel: string | null;
  selectedModel: string | null;
  allowAuto?: boolean;
  autoLabel?: string;
  onSelect: (model: string | null) => void;
  onClose: () => void;
};

export function ModelPickerModal({
  visible,
  title,
  models,
  defaultModel,
  selectedModel,
  allowAuto = true,
  autoLabel,
  onSelect,
  onClose,
}: Props) {
  const { theme } = useTheme();
  const c = theme.colors;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={[styles.backdrop, { backgroundColor: c.overlay }]} onPress={onClose}>
        <Pressable
          style={[
            styles.sheet,
            { backgroundColor: c.surface, borderColor: c.border },
            theme.shadows.drawer,
          ]}
        >
          <Text style={[theme.typography.heading, { color: c.text, marginBottom: 12 }]}>
            {title}
          </Text>
          <ScrollView style={{ maxHeight: 320 }}>
            {allowAuto && (
              <Pressable
                onPress={() => {
                  onSelect(null);
                  onClose();
                }}
                style={[
                  styles.option,
                  {
                    backgroundColor: selectedModel === null ? c.surfaceMuted : "transparent",
                    borderColor: c.border,
                  },
                ]}
              >
                <Text style={[theme.typography.bodyMedium, { color: c.text }]}>
                  {autoLabel ?? `自动（默认：${defaultModel ?? "未配置"}）`}
                </Text>
                {selectedModel === null && (
                  <Text style={[theme.typography.captionMedium, { color: c.accent }]}>✓</Text>
                )}
              </Pressable>
            )}
            {models.map((m) => {
              const active = selectedModel === m.id;
              return (
                <Pressable
                  key={m.id}
                  disabled={!m.available}
                  onPress={() => {
                    onSelect(m.id);
                    onClose();
                  }}
                  style={[
                    styles.option,
                    {
                      backgroundColor: active ? c.surfaceMuted : "transparent",
                      borderColor: c.border,
                      opacity: m.available ? 1 : 0.45,
                    },
                  ]}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={[theme.typography.bodyMedium, { color: c.text }]}>{m.label}</Text>
                    <Text style={[theme.typography.micro, { color: c.textMuted }]}>
                      {m.id}
                      {!m.available ? " · 不可用" : ""}
                    </Text>
                  </View>
                  {active && (
                    <Text style={[theme.typography.captionMedium, { color: c.accent }]}>✓</Text>
                  )}
                </Pressable>
              );
            })}
          </ScrollView>
          <Pressable
            onPress={onClose}
            style={[styles.closeBtn, { backgroundColor: c.surfaceMuted }]}
          >
            <Text style={[theme.typography.bodyMedium, { color: c.text }]}>取消</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
  },
  sheet: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
  },
  option: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 10,
    marginBottom: 4,
  },
  closeBtn: {
    marginTop: 12,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
  },
});
