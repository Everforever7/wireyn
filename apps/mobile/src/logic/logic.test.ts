import assert from "node:assert/strict";
import test from "node:test";
import type { ActivitySummary, PendingApproval, Session } from "@wireyn/client";
import { buildDeepLink, parseDeepLink } from "./deeplink.ts";
import {
  formatRemainingSeconds,
  getActivityStatusMeta,
  groupActivities,
  groupSessionsByRecency,
  groupThreadsByProject,
  isApprovalActionable,
} from "./format.ts";
import { buildPrivacySafeNotification } from "./notifications.ts";

function makeActivity(partial: Partial<ActivitySummary> & Pick<ActivitySummary, "id" | "state">): ActivitySummary {
  return {
    session_id: "main",
    source_message_id: null,
    title: partial.id,
    goal: "goal",
    summary: "summary",
    progress: null,
    device_id: "d1",
    device_name: "PC",
    device_online: true,
    task_id: "t1",
    run_id: "r1",
    turn_id: "turn1",
    pending_count: 0,
    result_version: 0,
    notify_on_complete: true,
    is_legacy: false,
    deleted_at: null,
    version: 1,
    created_at: 100,
    updated_at: 100,
    updated_seq: 1,
    ...partial,
  };
}

function makeSession(partial: Partial<Session> & Pick<Session, "id">): Session {
  return {
    identity_id: "default",
    title: partial.id,
    mode: "normal",
    is_main: false,
    archived_at: null,
    model_preference: null,
    allow_memory_read: true,
    cleared_before_seq: 0,
    expires_at: null,
    created_at: 100,
    updated_at: 100,
    updated_seq: 1,
    ...partial,
  };
}

test("groupActivities orders needs_attention first and hides empty groups", () => {
  const groups = groupActivities([
    makeActivity({ id: "done", state: "completed", updated_at: 500 }),
    makeActivity({ id: "attn", state: "needs_attention", updated_at: 200 }),
    makeActivity({ id: "wait", state: "waiting_device", updated_at: 300 }),
    makeActivity({ id: "run", state: "running", updated_at: 400 }),
    makeActivity({ id: "deleted", state: "failed", deleted_at: 1 }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.key),
    ["needs_attention", "in_progress", "finished"],
  );
  assert.deepEqual(groups[0]?.items.map((x) => x.id), ["attn"]);
  assert.deepEqual(groups[1]?.items.map((x) => x.id), ["run", "wait"]);
  assert.deepEqual(groups[2]?.items.map((x) => x.id), ["done"]);

  const onlyDone = groupActivities([makeActivity({ id: "d", state: "completed" })]);
  assert.deepEqual(onlyDone.map((g) => g.key), ["finished"]);
});

test("status meta distinguishes failed, interrupted, and unknown", () => {
  assert.equal(getActivityStatusMeta("failed").label, "执行失败");
  assert.equal(getActivityStatusMeta("interrupted").label, "已中断");
  assert.equal(getActivityStatusMeta("unknown").label, "结果待确认");
  assert.notEqual(
    getActivityStatusMeta("failed").icon,
    getActivityStatusMeta("interrupted").icon,
  );
  assert.notEqual(
    getActivityStatusMeta("interrupted").icon,
    getActivityStatusMeta("unknown").icon,
  );
});

test("groupSessionsByRecency pins main, isolates temporary, and buckets normal sessions", () => {
  const now = 10_000_000;
  const res = groupSessionsByRecency(
    [
      makeSession({ id: "main", is_main: true, updated_at: now - 10 }),
      makeSession({ id: "tmp", mode: "temporary", updated_at: now - 20 }),
      makeSession({ id: "today", updated_at: now - 3600 }),
      makeSession({ id: "week", updated_at: now - 3 * 86_400 }),
      makeSession({ id: "older", updated_at: now - 20 * 86_400 }),
      makeSession({ id: "arch", archived_at: now - 100, updated_at: now }),
    ],
    now,
  );
  assert.equal(res.main?.id, "main");
  assert.deepEqual(
    res.groups.map((g) => [g.key, g.items.map((s) => s.id)]),
    [
      ["temporary", ["tmp"]],
      ["today", ["today"]],
      ["week", ["week"]],
      ["older", ["older"]],
    ],
  );
});

test("parseDeepLink and buildDeepLink round-trip activity and session links", () => {
  const aLink = buildDeepLink({ kind: "activity", id: "a:1/2" });
  assert.deepEqual(parseDeepLink(aLink), { kind: "activity", id: "a:1/2" });
  assert.deepEqual(parseDeepLink("wireyn://session/main"), { kind: "session", id: "main" });
  assert.equal(parseDeepLink("https://example.com/activity/1"), null);
  assert.equal(parseDeepLink("wireyn://unknown/1"), null);
});

test("buildPrivacySafeNotification omits sensitive payloads", () => {
  const n = buildPrivacySafeNotification("needs_attention", "act-123");
  assert.equal(n.title, "Wireyn");
  assert.equal(n.data.url, "wireyn://activity/act-123");
  assert.ok(!n.body.includes("act-123"));
  assert.ok(!n.body.includes("rm -rf"));
});

test("isApprovalActionable enforces scope, capability, and expiry", () => {
  const approval: PendingApproval = {
    approval_id: "ap1",
    task_id: "t1",
    run_id: "r1",
    expires_at: 200,
  };
  assert.equal(isApprovalActionable(approval, ["respond"], ["chat", "approve"], 100), true);
  assert.equal(isApprovalActionable(approval, ["respond"], ["chat", "approve"], 200), false);
  assert.equal(isApprovalActionable(approval, ["respond"], ["chat"], 100), false);
  assert.equal(isApprovalActionable(approval, ["steer"], ["chat", "approve"], 100), false);
  assert.equal(formatRemainingSeconds(200, 135), "剩余 1 分 5 秒");
  assert.equal(formatRemainingSeconds(100, 100), "已过期");
});

test("groupThreadsByProject groups by cwd and sorts by latest update", () => {
  const groups = groupThreadsByProject([
    {
      thread_id: "t1",
      title: "Alpha old",
      preview: "",
      cwd: "S:\\Projects\\alpha",
      updated_at: 100,
      created_at: 50,
      originator: "Codex Desktop",
      model: null,
      git_branch: "main",
      status: "notLoaded",
      active_warning: false,
    },
    {
      thread_id: "t2",
      title: "Beta new",
      preview: "",
      cwd: "S:\\Projects\\beta",
      updated_at: 500,
      created_at: 400,
      originator: "Codex Desktop",
      model: null,
      git_branch: null,
      status: "loaded",
      active_warning: true,
    },
    {
      thread_id: "t3",
      title: "Alpha newer",
      preview: "",
      cwd: "S:\\Projects\\alpha",
      updated_at: 300,
      created_at: 200,
      originator: "Codex Desktop",
      model: null,
      git_branch: "feat",
      status: "notLoaded",
      active_warning: false,
    },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.name, g.items.map((i) => i.thread_id)]),
    [
      ["beta", ["t2"]],
      ["alpha", ["t3", "t1"]],
    ],
  );
});
