// 会话快照兜底（#299）：claude 自己的 cleanupPeriodDays 清理会直接删 .claude/projects 下的 jsonl
// （连同附属目录），不进回收站。网关启动和定时把现有会话文件快照到 ~/.claude/.session-snapshots/ 下：
// 能硬链接就硬链接（同 inode 不占空间）；安卓 app 私有目录拒绝硬链接（EACCES），退回按 size+mtime 增量复制。
// 发现快照里有、项目目录和回收站里都没有的会话，就从快照恢复并打日志。
// 回收站彻底删除入口会删掉对应快照，避免复活用户主动删除的会话。
import fs from "node:fs";
import path from "node:path";
import { CFG, SID_RE, log } from "./config.mjs";

const KEEP_DAYS = 7;
const SNAP_DIR = () => path.join(CFG.home, ".claude", ".session-snapshots");
const INDEX_FILE = () => path.join(SNAP_DIR(), ".index.json");
const projectsDir = () => path.join(CFG.home, ".claude", "projects");
const trashSlot = (id) => path.join(CFG.home, ".ccapp-trash", id);

function liveSessions() {
  const m = new Map();
  let projects = [];
  try { projects = fs.readdirSync(projectsDir(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return m; }
  for (const project of projects) {
    let names = [];
    try { names = fs.readdirSync(path.join(projectsDir(), project)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const id = n.slice(0, -6);
      if (!SID_RE.test(id)) continue;
      const file = path.join(projectsDir(), project, n);
      let side = null;
      try { const st = fs.statSync(path.join(projectsDir(), project, id)); if (st.isDirectory()) side = path.join(projectsDir(), project, id); } catch {}
      m.set(id, { project, file, side });
    }
  }
  return m;
}

function loadIndex() {
  try {
    const j = JSON.parse(fs.readFileSync(INDEX_FILE(), "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) {
      const o = {};
      for (const [id, v] of Object.entries(j)) {
        if (SID_RE.test(id) && v && typeof v === "object" && typeof v.project === "string" && Number.isFinite(v.lastSeen)) o[id] = { project: v.project, lastSeen: v.lastSeen };
      }
      return o;
    }
  } catch {}
  return {};
}

function saveIndex(idx) {
  try {
    fs.mkdirSync(SNAP_DIR(), { recursive: true });
    const tmp = INDEX_FILE() + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(idx));
    fs.renameSync(tmp, INDEX_FILE());
  } catch {}
}

/** 把 src 同步到 dst：能硬链接就硬链接；不能就按 size+mtime 增量复制（保留 mtime）。返回是否新建/更新 */
function syncFile(src, dst) {
  let s;
  try { s = fs.statSync(src); if (!s.isFile()) return false; } catch { return false; }
  let d = null;
  try { d = fs.statSync(dst); } catch {}
  if (d) {
    if (d.dev === s.dev && d.ino === s.ino) return false;          // 硬链接：内容随源文件同步变化
    if (d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) < 2) return false;
  }
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (d) fs.rmSync(dst, { force: true });
    try { fs.linkSync(src, dst); return true; } catch {}
    const tmp = dst + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    try {
      fs.copyFileSync(src, tmp);
      fs.utimesSync(tmp, s.atime, s.mtime);
      fs.renameSync(tmp, dst);
      return true;
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
  } catch { return false; }
}

function syncTree(src, dst) {
  let n = 0;
  let ents = [];
  try { ents = fs.readdirSync(src, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) n += syncTree(s, d);
    else if (e.isFile() && syncFile(s, d)) n++;
  }
  return n;
}

function restoreTree(src, dst) {
  let ents = [];
  try { ents = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
  fs.mkdirSync(dst, { recursive: true });
  for (const e of ents) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) restoreTree(s, d);
    else if (e.isFile() && !fs.existsSync(d)) {
      let st; try { st = fs.statSync(s); } catch { continue; }
      const tmp = d + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
      try {
        try { fs.linkSync(s, d); } catch { fs.copyFileSync(s, tmp); fs.utimesSync(tmp, st.atime, st.mtime); fs.renameSync(tmp, d); }
      } catch { try { fs.rmSync(tmp, { force: true }); } catch {} }
    }
  }
}

function restoreOne(id, ent) {
  const liveDir = path.join(projectsDir(), ent.project);
  const liveFile = path.join(liveDir, id + ".jsonl");
  if (fs.existsSync(liveFile)) return false;
  try {
    fs.mkdirSync(liveDir, { recursive: true });
    const st = fs.statSync(ent.file);
    const tmp = liveFile + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    try {
      try { fs.linkSync(ent.file, liveFile); } catch { fs.copyFileSync(ent.file, tmp); fs.utimesSync(tmp, st.atime, st.mtime); fs.renameSync(tmp, liveFile); }
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
    const snapSide = path.join(SNAP_DIR(), ent.project, id);
    if (fs.existsSync(snapSide)) restoreTree(snapSide, path.join(liveDir, id));
    return true;
  } catch (e) {
    log(`会话快照恢复失败 ${id.slice(0, 8)}: ${e.message}`);
    return false;
  }
}

/** 快照现有会话，并从旧快照恢复未经回收站消失的会话。返回 { snapshotted, restored, missing } */
export function snapshotSessions({ now = new Date(), restore = true } = {}) {
  const root = SNAP_DIR();
  const idx = loadIndex();
  const live = liveSessions();
  let snapshotted = 0;
  for (const [id, info] of live) {
    if (syncFile(info.file, path.join(root, info.project, id + ".jsonl"))) snapshotted++;
    if (info.side) snapshotted += syncTree(info.side, path.join(root, info.project, id));
    idx[id] = { project: info.project, lastSeen: now.getTime() };
  }
  // 清理：既不在活会话里、也不在回收站里，且超过 7 天没再出现过的快照
  const cut = now.getTime() - KEEP_DAYS * 86400000;
  for (const [id, ent] of Object.entries(idx)) {
    if (live.has(id) || fs.existsSync(trashSlot(id))) { if (!live.has(id)) delete idx[id]; continue; }
    if (ent.lastSeen >= cut) continue;
    for (const f of [path.join(root, ent.project, id + ".jsonl"), path.join(root, ent.project, id)]) {
      try { fs.rmSync(f, { recursive: true, force: true }); } catch {}
    }
    delete idx[id];
  }
  // 发现快照里有、项目目录和回收站都没有的会话
  const missing = [], restored = [];
  for (const [id, ent] of Object.entries(idx)) {
    if (live.has(id)) continue;
    if (fs.existsSync(trashSlot(id))) continue;   // 在回收站里：用户自己删的
    const file = path.join(root, ent.project, id + ".jsonl");
    if (!fs.existsSync(file)) continue;
    missing.push(id);
    if (restore && restoreOne(id, { project: ent.project, file })) restored.push(id);
  }
  saveIndex(idx);
  if (missing.length) {
    const ids = (restored.length ? restored : missing).map((x) => x.slice(0, 8)).join("、");
    log(restored.length
      ? `⚠️ 发现 ${missing.length} 个会话未经回收站消失（claude 自清理），已从快照恢复 ${restored.length} 个：${ids}`
      : `⚠️ 发现 ${missing.length} 个会话未经回收站消失，快照在 ${root}（可手动恢复）：${ids}`);
  }
  return { snapshotted, restored, missing };
}

/** 用户主动彻底删除会话时调用：删掉它的快照，避免被当成意外消失又恢复回来 */
export function dropSessionSnapshots(id) {
  if (typeof id !== "string" || !SID_RE.test(id)) return 0;
  const root = SNAP_DIR();
  const idx = loadIndex();
  let n = 0;
  const ent = idx[id];
  const projs = ent ? [ent.project] : [];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !projs.includes(e.name)) projs.push(e.name);
  } catch {}
  for (const p of projs) {
    for (const f of [path.join(root, p, id + ".jsonl"), path.join(root, p, id)]) {
      try { if (fs.existsSync(f)) { fs.rmSync(f, { recursive: true, force: true }); n++; } } catch {}
    }
  }
  if (ent) { delete idx[id]; saveIndex(idx); }
  return n;
}
