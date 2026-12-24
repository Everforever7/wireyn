import assert from "node:assert/strict";
import test from "node:test";
import {
  WireynApiError,
  createClient,
  createMockFixtures,
  mergeByVersion,
  nextCursor,
  validateBaseUrl,
  type Snapshot,
  type StreamEvent,
} from "./index.ts";

test("validateBaseUrl accepts https and loopback http only", () => {
  assert.equal(validateBaseUrl("https://wireyn.example.com/"), "https://wireyn.example.com/v1");
  assert.equal(validateBaseUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787/v1");
  assert.equal(validateBaseUrl("http://localhost:8787"), "http://localhost:8787/v1");
  assert.throws(() => validateBaseUrl("http://example.com"));
  assert.throws(() => validateBaseUrl("https://user:pass@example.com"));
});

test("nextCursor advances only on contiguous sequences", () => {
  const page: Snapshot = {
    task_id: "t1",
    device_id: "d1",
    run_id: "r1",
    thread_id: null,
    turn_id: null,
    prompt: "hi",
    created: 0,
    state: "running",
    cursor: 3,
    events: [
      { seq: 1, event: { type: "output", text: "a" } },
      { seq: 2, event: { type: "output", text: "b" } },
    ],
    pending: [],
  };
  assert.equal(nextCursor(0, page), 2);
  assert.throws(() => nextCursor(1, page));
});

test("mergeByVersion preserves newer versions and replaces older ones", () => {
  const merged = mergeByVersion(
    [
      { id: "a", version: 2, text: "new" },
      { id: "b", version: 1, text: "old" },
    ],
    [
      { id: "a", version: 1, text: "stale" },
      { id: "a", version: 2, text: "duplicate" },
      { id: "b", version: 3, text: "updated" },
      { id: "c", version: 1, text: "fresh" },
    ],
  );
  const byId = new Map(merged.map((x) => [x.id, x]));
  assert.equal(byId.get("a")?.text, "new");
  assert.equal(byId.get("b")?.text, "updated");
  assert.equal(byId.get("c")?.text, "fresh");
});

test("WireynApiError preserves status, code, message, and details", () => {
  const err = new WireynApiError(422, "model_unavailable", "missing", {
    requested: "foo",
    available: ["bar"],
  });
  assert.equal(err.status, 422);
  assert.equal(err.code, "model_unavailable");
  assert.equal(err.message, "missing");
  assert.deepEqual(err.details, { requested: "foo", available: ["bar"] });
});

test("createMockFixtures returns consistent activity and session data", () => {
  const fx = createMockFixtures();
  assert.equal(fx.messages.next_cursor, 4);
  assert.equal(fx.messages.has_more, false);
  assert.equal(fx.sessions[0]?.is_main, true);
  assert.equal(fx.activities.activities.some((a) => a.state === "needs_attention"), true);
  assert.equal(fx.detail.pending.length, 1);
});

const client = createClient("https://wireyn.example.com", "test");

function stream(...events: StreamEvent[]) {
  return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\r\n\r\n").join(""));
}

test("recovery follows page cursors and deduplicates replay and lag snapshots", async (t) => {
  const message = {
    ...createMockFixtures().messages.messages[1]!,
    status: "streaming" as const,
    activity_id: null,
    text: "a",
  };
  const recovered = { ...message, text: "abc", version: 4, updated_seq: 9 };
  const lag = { ...recovered, version: 7, text: "abcdef", updated_seq: 12 };
  const delta = { event: "delta", message_id: message.id, version: 3, delta: "b" } as const;
  const responses = [
    stream({ event: "snapshot", message }, delta, delta),
    Response.json({
      messages: [{ ...message, id: "other", updated_seq: 6 }],
      next_cursor: 6, has_more: true, latest_change_seq: 20,
    }),
    Response.json({
      messages: [recovered], next_cursor: 9, has_more: false, latest_change_seq: 20,
    }),
    stream(
      { event: "snapshot", message: recovered },
      delta,
      { event: "snapshot", message: lag },
      { ...delta, version: 7 },
      { ...delta, version: 8, delta: "g" },
      { event: "done", message: { ...lag, version: 8, text: "abcdefg", status: "completed" } },
    ),
  ];
  const requests: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(new URL(url).searchParams.get("after_change"));
    return responses.shift()!;
  });
  const events: StreamEvent[] = [];
  for await (const event of client.streamMessage("main", "m2", { retryDelayMs: 0 })) {
    events.push(event);
  }
  assert.deepEqual(requests, [null, "4", "6", null]);
  assert.deepEqual(events.map((e) => e.event === "delta" ? e.delta : e.event), [
    "snapshot", "b", "snapshot", "snapshot", "g", "done",
  ]);
});

test("a terminal recovery page closes the stream without another connection", async (t) => {
  const page = createMockFixtures().messages;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 1) throw new TypeError("disconnected");
    return Response.json(page);
  });
  const events: StreamEvent[] = [];
  for await (const event of client.streamMessage("main", "m2", { retryDelayMs: 0 })) {
    events.push(event);
  }
  assert.equal(calls, 2);
  assert.deepEqual(events.at(-1), { event: "done", message: page.messages[1] });
});

test("pagination rejects a stuck cursor", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ messages: [], next_cursor: 4, has_more: true, latest_change_seq: 12 }),
  );
  await assert.rejects(client.messagePages("main", 4).next(), /cursor/);
});

test("authentication failures do not trigger recovery", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  await assert.rejects(client.streamMessage("main", "m2").next(), { status: 401 });
  assert.equal(fetchMock.mock.callCount(), 1);
});
