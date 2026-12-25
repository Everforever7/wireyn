import assert from "node:assert/strict";
import test from "node:test";
import type { ActivitySummary, PendingApproval, Session } from "@wireyn/client";
import {
  DEFAULT_THEME_PACK,
  resolveTheme,
  toCssVariables,
} from "../theme/tokens.ts";
import {
  groupActivities,
  groupSessionsByRecency,
  isApprovalAllowActionable,
  normalizeServerUrl,
  parseQrPairingPayload,
} from "./format.ts";

test("theme tokens emit CSS variables and honor overrides and density", () => {
  const theme = resolveTheme({
    mode: "dark",
    isDark: true,
    reduceMotion: true,
    pack: DEFAULT_THEME_PACK,
    density: "compact",
    override: {
      dark: { accent: "#38BDF8" },
      customCssVars: { "--brand-glow": "0 0 12px rgba(56,189,248,0.4)" },
    },
  });
  const vars = toCssVariables(theme);
  assert.equal(vars["--wireyn-bg"], "#111113");
  assert.equal(vars["--wireyn-accent"], "#38BDF8");
  assert.equal(vars["--wireyn-space-md"], "10px");
  assert.equal(vars["--wireyn-motion-fast"], "0ms");
  assert.equal(vars["--brand-glow"], "0 0 12px rgba(56,189,248,0.4)");
});

test("approval allow button requires parameters, scope, action and non-expired timestamp", () => {
  const base: PendingApproval = {
    approval_id: "ap-1",
    task_id: "t-1",
    run_id: "r-1",
    expires_at: 200,
    details: { method: "item/commandExecution/requestApproval", params: { command: "ls" } },
  };
  assert.equal(isApprovalAllowActionable(base, ["respond"], ["approve"], 100), true);
  assert.equal(isApprovalAllowActionable(base, ["respond"], ["activity"], 100), false);
  assert.equal(isApprovalAllowActionable(base, ["respond"], ["approve"], 200), false);
  assert.equal(
    isApprovalAllowActionable({ ...base, details: { method: "exec", params: {} } }, ["respond"], ["approve"], 100),
    false,
  );
});

test("groupSessionsByRecency separates main, temporary, today, week and older", () => {
  const mk = (id: string, patch: Partial<Session>): Session => ({
    id,
    identity_id: "id1",
    title: id,
    mode: "normal",
    is_main: false,
    archived_at: null,
    model_preference: null,
    allow_memory_read: true,
    cleared_before_seq: 0,
    expires_at: null,
    created_at: 1,
    updated_at: 1000,
    updated_seq: 1,
    ...patch,
  });
  const now = 10 * 86_400;
  const result = groupSessionsByRecency(
    [
      mk("main", { is_main: true, updated_at: now }),
      mk("tmp", { mode: "temporary", updated_at: now }),
      mk("today", { updated_at: now - 3600 }),
      mk("week", { updated_at: now - 3 * 86_400 }),
      mk("old", { updated_at: now - 9 * 86_400 }),
      mk("arch", { archived_at: now, updated_at: now }),
    ],
    now,
  );
  assert.equal(result.main?.id, "main");
  assert.deepEqual(
    result.groups.map((g) => [g.key, g.items.map((i) => i.id)]),
    [
      ["temporary", ["tmp"]],
      ["today", ["today"]],
      ["week", ["week"]],
      ["older", ["old"]],
    ],
  );
});

test("groupActivities orders needs_attention, in_progress and finished", () => {
  const mk = (id: string, state: ActivitySummary["state"], updated_at: number): ActivitySummary => ({
    id,
    session_id: "s1",
    source_message_id: null,
    title: id,
    goal: id,
    state,
    summary: "",
    progress: null,
    device_id: null,
    device_name: null,
    device_online: false,
    task_id: null,
    run_id: null,
    turn_id: null,
    pending_count: 0,
    result_version: 1,
    notify_on_complete: false,
    is_legacy: false,
    deleted_at: null,
    version: 1,
    created_at: 1,
    updated_at,
    updated_seq: 1,
  });
  const groups = groupActivities([
    mk("done", "completed", 10),
    mk("run", "running", 20),
    mk("wait", "waiting_device", 15),
    mk("attn", "needs_attention", 5),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.items.map((i) => i.id)]),
    [
      ["needs_attention", ["attn"]],
      ["in_progress", ["run", "wait"]],
      ["finished", ["done"]],
    ],
  );
});

test("normalizeServerUrl and parseQrPairingPayload handle common inputs", () => {
  assert.equal(normalizeServerUrl("https://wireyn.example.com/v1/"), "https://wireyn.example.com");
  assert.equal(normalizeServerUrl("  https://wireyn.example.com/// "), "https://wireyn.example.com");
  assert.deepEqual(
    parseQrPairingPayload('{"server":"https://wireyn.example.com/v1","code":"abc123"}'),
    { serverUrl: "https://wireyn.example.com", code: "abc123" },
  );
  assert.deepEqual(parseQrPairingPayload(" plain-code "), { code: "plain-code" });
});
