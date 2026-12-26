// #299：claude 自清理（cleanupPeriodDays）绕过回收站直接删会话 jsonl。
// 网关启动/定时做快照（硬链接优先，安卓私有目录不支持时增量复制）；快照里有、项目目录和回收站都没有的会话
// 自动恢复；彻底删除时清掉快照不复活。
import { CFG } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { snapshotSessions, dropSessionSnapshots } from "../gw/sessionsnap.mjs";
import { trashSession, purgeTrash } from "../gw/sessionops.mjs";

const PROJ = "-snap299-test";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const projDir = path.join(CFG.home, ".claude", "projects", PROJ);
const snapRoot = path.join(CFG.home, ".claude", ".session-snapshots");
const snapFile = (id) => path.join(snapRoot, PROJ, id + ".jsonl");
const line = (id, text) => JSON.stringify({ type: "user", sessionId: id, cwd: "/tmp", timestamp: "2026-12-26T00:00:00.000Z", message: { role: "user", content: text } }) + "\n";
const mkSession = (id, text) => {
  fs.mkdirSync(path.join(projDir, id), { recursive: true });
  fs.writeFileSync(path.join(projDir, id + ".jsonl"), line(id, text));
  fs.writeFileSync(path.join(projDir, id, "side.txt"), "side-" + text);
};

after(() => {
  fs.rmSync(projDir, { recursive: true, force: true });
  fs.rmSync(snapRoot, { recursive: true, force: true });
});

test("快照并在 claude 直接删除后恢复（含附属目录）", () => {
  fs.rmSync(projDir, { recursive: true, force: true });
  fs.rmSync(snapRoot, { recursive: true, force: true });
  mkSession(S1, "hello");
  const now = new Date(2026, 11, 26, 12, 0, 0);
  const r1 = snapshotSessions({ now });
  assert.ok(r1.snapshotted >= 2, JSON.stringify(r1));
  assert.ok(fs.existsSync(snapFile(S1)));
  assert.equal(fs.readFileSync(snapFile(S1), "utf8"), line(S1, "hello"));

  // 模拟 claude 自清理：主记录和附属目录都不进回收站直接删掉
  fs.rmSync(path.join(projDir, S1 + ".jsonl"));
  fs.rmSync(path.join(projDir, S1), { recursive: true, force: true });
  const r2 = snapshotSessions({ now });
  assert.ok(r2.restored.includes(S1), JSON.stringify(r2));
  assert.equal(fs.readFileSync(path.join(projDir, S1 + ".jsonl"), "utf8"), line(S1, "hello"));
  assert.equal(fs.readFileSync(path.join(projDir, S1, "side.txt"), "utf8"), "side-hello");

  // 再次快照：内容没变就不重复写
  const r3 = snapshotSessions({ now });
  assert.equal(r3.snapshotted, 0, JSON.stringify(r3));
});

test("在回收站里的会话不恢复；彻底删除时快照一并清掉", async () => {
  fs.rmSync(projDir, { recursive: true, force: true });
  fs.rmSync(snapRoot, { recursive: true, force: true });
  mkSession(S2, "bye");
  const now = new Date(2026, 11, 26, 12, 0, 0);
  snapshotSessions({ now });
  assert.ok(fs.existsSync(snapFile(S2)));

  const t = trashSession(S2);
  assert.equal(t.ok, true, JSON.stringify(t));
  let r = snapshotSessions({ now });
  assert.ok(!r.restored.includes(S2), "回收站里的会话不能被恢复");
  assert.ok(!fs.existsSync(path.join(projDir, S2 + ".jsonl")));

  await purgeTrash([S2]);
  assert.ok(!fs.existsSync(snapFile(S2)), "彻底删除应清掉快照");
  r = snapshotSessions({ now });
  assert.ok(!r.restored.includes(S2), "彻底删除后不能再被恢复");
});

test("快照保留 7 天；dropSessionSnapshots 可清指定会话", () => {
  fs.rmSync(projDir, { recursive: true, force: true });
  fs.rmSync(snapRoot, { recursive: true, force: true });
  mkSession(S1, "x");
  const now = new Date(2026, 11, 26, 12, 0, 0);
  snapshotSessions({ now });
  const OLD = "deadbeef-0000-4000-8000-000000000000";
  fs.mkdirSync(path.join(snapRoot, PROJ), { recursive: true });
  fs.writeFileSync(snapFile(OLD), "{}\n");
  const idxFile = path.join(snapRoot, ".index.json");
  const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  idx[OLD] = { project: PROJ, lastSeen: Date.parse("2026-12-18T00:00:00Z") };
  fs.writeFileSync(idxFile, JSON.stringify(idx));
  snapshotSessions({ now });
  assert.ok(!fs.existsSync(snapFile(OLD)), "超过 7 天没再出现的快照删掉");
  assert.ok(fs.existsSync(snapFile(S1)), "活会话快照保留");
  assert.ok(dropSessionSnapshots(S1) >= 1);
  assert.ok(!fs.existsSync(snapFile(S1)));
});
