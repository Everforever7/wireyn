import test from "node:test";
import assert from "node:assert/strict";
import { createMockFixtures, type WireynClient } from "@wireyn/client";
import { MessageSync, mergeMessages } from "../store/messageSync.ts";
import { parseDeepLink } from "./deeplink.ts";
import { approvalHasParameters } from "./format.ts";

test("a newer direct response does not hide an earlier report on the next page", async () => {
  const sync = new MessageSync();
  const fixture = createMockFixtures().messages.messages[0]!;
  const report = { ...fixture, id: "report", seq: 2, updated_seq: 101 };
  const reply = { ...fixture, id: "reply", seq: 3, updated_seq: 104 };
  let rows = [reply];
  const seen: number[] = [];
  const client = {
    async *messagePages(_id: string, cursor = 0) {
      seen.push(cursor);
      const messages = cursor === 100 ? [report] : [];
      yield { messages, next_cursor: cursor === 0 ? 100 : 104, has_more: false, latest_change_seq: 104 };
    },
  } satisfies Pick<WireynClient, "messagePages">;
  for (let i = 0; i < 3; i++) {
    await sync.pull(client, "main", page => { rows = mergeMessages(rows, page, 0); });
  }
  assert.deepEqual(seen, [0, 100, 104]);
  assert.deepEqual(rows.map(m => m.id), ["report", "reply"]);
  assert.deepEqual(mergeMessages([], rows, 2), [reply]);
});

test("clearing a session invalidates a delayed page and its cursor", async () => {
  const sync = new MessageSync();
  const client = {
    async *messagePages() { yield createMockFixtures().messages; },
  } satisfies Pick<WireynClient, "messagePages">;
  const pending = sync.pull(client, "main", () => assert.fail("stale response"));
  sync.invalidate("main");
  await pending;
});

test("malformed or extra deep link segments are ignored", () => {
  for (const path of ["%", "%xx", "foo/bar", "..", "%2e"]) {
    assert.equal(parseDeepLink("wireyn://activity/" + path), null);
  }
  assert.equal(parseDeepLink("wireyn://activity/legacy%3Aid")?.id, "legacy:id");
});

test("allow requires concrete approval details", () => {
  const approval = createMockFixtures().detail.pending[0]!;
  for (const details of [null, {}, {method:"exec"}, {method:"exec",params:{}}, {approval_id:"id"}]) {
    assert.equal(approvalHasParameters({...approval, details}), false);
  }
  assert.equal(approvalHasParameters({...approval, details:{method:"exec",params:{command:"list"}}}), true);
  assert.equal(approvalHasParameters({...approval, details:{command:"list"}}), true);
});
