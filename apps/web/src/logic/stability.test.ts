import test from "node:test";
import assert from "node:assert/strict";
import { createMockFixtures } from "@wireyn/client";
import { mergeMessages } from "./messageSync.ts";
import { deviceStatus } from "./format.ts";
import { connectionUrl, credentialStorage, type StoredConnection } from "../platform/bridge.ts";
import { Submissions } from "./submissions.ts";

test("unknown result retains its ID, prevents double submission and resets after success", async () => {
  const requests = new Submissions();
  const key = "message:main";
  const first = requests.run(key, "hello", async () => { throw new Error("offline"); }, "original");
  await assert.rejects(requests.run(key, "hello", async () => "duplicate"), /正在提交/);
  await assert.rejects(first, /offline/);
  const echo = async (id: string) => id;
  assert.equal(await requests.run(key, "hello", echo, "retry"), "original");
  assert.equal(await requests.run(key, "hello", echo, "next"), "next");
});

test("changing the message or discarding a session detaches previous IDs", async () => {
  const requests = new Submissions();
  const fail = async () => { throw new Error("offline"); };
  const echo = async (id: string) => id;
  await assert.rejects(requests.run("a", "one", fail, "old"));
  assert.equal(await requests.run("a", "two", echo, "new"), "new");
  await assert.rejects(requests.run("a", "one", fail, "old"));
  requests.forget("a");
  assert.equal(await requests.run("a", "one", echo, "fresh"), "fresh");
});

test("remote clear prunes cached and late messages even with no incoming page", () => {
  const [sample] = createMockFixtures().messages.messages;
  const old = { ...sample, id: "old", seq: 3 };
  const kept = { ...sample, id: "new", seq: 4 };
  assert.deepEqual(mergeMessages([old, kept], [], 3), [kept]);
  assert.deepEqual(mergeMessages([kept], [old], 3), [kept]);
});

test("browser persistence is opt-in and never stores management credentials long-term", () => {
  const live: StoredConnection = {
    baseUrl: "https://example.invalid", clientId: "id", clientName: "test",
    token: "mock", mode: "live", remember: false, scopes: ["activity"],
  };
  assert.equal(credentialStorage(live), "memory");
  assert.equal(credentialStorage({ ...live, remember: true }), "local");
  for (const scope of ["clients:manage", "devices:manage"] as const) {
    assert.equal(credentialStorage({ ...live, remember: true, scopes: [scope] }), "session");
  }
});

test("target policy restricts browser connections to their hosting server", () => {
  const web = { kind: "web" as const, defaultServerUrl: () => "https://host.test" };
  assert.equal(connectionUrl(web, "https://host.test/v1/"), "https://host.test");
  for (const raw of ["https://other.test", "https://host.test.other.test", "http://host.test", "https://host.test:444"]) {
    assert.throws(() => connectionUrl(web, raw), /不一致/);
  }
  assert.equal(connectionUrl({ ...web, kind: "tauri" }, "https://other.test"), "https://other.test");
});

test("target policy distinguishes stale devices from confirmed offline and revoked devices", () => {
  const device = { online: true, revoked: false };
  assert.equal(deviceStatus(device, true), "在线");
  assert.equal(deviceStatus(device, false), "状态未知");
  assert.equal(deviceStatus(undefined, true), "状态未知");
  assert.equal(deviceStatus({ ...device, online: false }, true), "离线");
  assert.equal(deviceStatus({ ...device, revoked: true }, false), "已撤销");
});
