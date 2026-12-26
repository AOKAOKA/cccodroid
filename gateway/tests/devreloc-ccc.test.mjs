// ccc 等改名构建（cc.codroid → cc.ccc.app）的工具包适配：
//   1) 组件/模块包装前把路径等长重写（普通文件、软链、zip 内部）
//   2) 定制工具包 sha 映射到官方 devkit base，组件列表能认出可用版本
import { CFG, PREFIX } from "../gw/config.mjs";
import "./fixtures/uc-baseline.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";

const CCC_SHA = "1f0f23387127a4350e05735015604c858889335d346484162e3eebb3d4c67b21";
const OFFICIAL_BASE = "2bb52baec3174d2565aa645f3a56286733899317bc22b609772f149c5a00a86a";

function crc32(buf) { let c = -1; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (c ^ -1) >>> 0; }
function mkzip(name, data) {
  const n = Buffer.from(name), d = data, crc = crc32(data);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(n.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0, 10); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(d.length, 20); cen.writeUInt32LE(d.length, 24); cen.writeUInt16LE(n.length, 28); cen.writeUInt32LE(0, 42);
  const body = Buffer.concat([lh, n, d]), cd = Buffer.concat([cen, n]);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, cd, eocd]);
}

test("路径重写：普通文件（含跨块边界）、软链、zip 内部；非等长目标不做事", async () => {
  const { relocateTree } = await import("../gw/devreloc.mjs");
  const dir = fs.mkdtempSync(path.join(process.env.CCAPP_TMP || CFG.home, "reloc-"));
  try {
    const pre = Buffer.alloc((1 << 20) - 3, 65);
    fs.writeFileSync(path.join(dir, "big.bin"), Buffer.concat([pre, Buffer.from("/data/data/cc.codroid/files/usr/bin/sh\n"), Buffer.alloc(64, 66)]));
    fs.symlinkSync("/data/data/cc.codroid/files/usr/bin/sh", path.join(dir, "link"));
    fs.writeFileSync(path.join(dir, "a.zip"), mkzip("x.sh", Buffer.from("#!/data/data/cc.codroid/files/usr/bin/sh\necho cc.codroid\n")));
    fs.writeFileSync(path.join(dir, "plain.txt"), "nothing here\n");
    assert.equal(await relocateTree(dir, "cc.codroid"), 0, "同包名不做事");
    assert.equal(await relocateTree(dir, "too-long-target"), 0, "非等长不做事");
    const n = await relocateTree(dir, "cc.ccc.app");
    assert.equal(n, 3);
    const big = fs.readFileSync(path.join(dir, "big.bin"));
    assert.ok(big.includes(Buffer.from("cc.ccc.app")) && !big.includes(Buffer.from("cc.codroid")));
    assert.equal(fs.readlinkSync(path.join(dir, "link")), "/data/data/cc.ccc.app/files/usr/bin/sh");
    const zip = fs.readFileSync(path.join(dir, "a.zip"));
    assert.ok(zip.includes(Buffer.from("cc.ccc.app")) && !zip.includes(Buffer.from("cc.codroid")));
    assert.equal(fs.readFileSync(path.join(dir, "plain.txt"), "utf8"), "nothing here\n");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("定制工具包（ccc sha）能匹配到官方 devkit base 的组件构建", async () => {
  if (!PREFIX) return;   // 开发端没有假前缀就跳过
  const server = http.createServer((req, res) => {
    if (req.url !== "/preset.json") { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ components: { bili: { name: { zh: "bili", en: "bili" }, builds: [{ base: OFFICIAL_BASE, version: "1.0-r1", bytes: 100, installed: 100, sha256: "a".repeat(64), url: "https://github.com/x/y.tar.gz" }] } } }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const B = `http://127.0.0.1:${server.address().port}`;
  process.env.CCAPP_COMPONENTS_INDEX = B + "/preset.json";
  process.env.CCAPP_COMPONENTS_INDEX_MIRROR = B + "/preset-m.json";
  process.env.CCAPP_COMPONENTS_COMMUNITY_INDEX = B + "/community.json";
  process.env.CCAPP_COMPONENTS_COMMUNITY_INDEX_MIRROR = B + "/community-m.json";
  process.env.CCAPP_COMPONENTS_ALLOW_UNSIGNED = "1";
  const dkdir = path.join(PREFIX, "libexec", "devkit");
  fs.mkdirSync(dkdir, { recursive: true });
  fs.writeFileSync(path.join(PREFIX, ".devkit-ok"), JSON.stringify({ sha256: CCC_SHA, base: "file:///tmp/x/", at: Date.now() }));
  fs.writeFileSync(path.join(dkdir, "modules.json"), JSON.stringify({ target: "cc.ccc.app", release: "devkit-2026.11.21.2", modules: [] }));
  try { fs.rmSync(path.join(path.dirname(PREFIX), "components", "index.cache"), { force: true }); } catch {}
  try {
    const { compList } = await import("../gw/components.mjs?reloc=" + Date.now());
    const r = await compList(false);
    const it = r.items.find((x) => x.id === "bili");
    assert.ok(it, "有 bili 组件");
    assert.equal(it.available, true, "定制工具包应匹配到官方 base 构建");
    assert.equal(it.version, "1.0-r1");
  } finally {
    server.close();
    fs.rmSync(path.join(PREFIX, ".devkit-ok"), { force: true });
    fs.rmSync(dkdir, { recursive: true, force: true });
  }
});

test("启动自愈：文件齐全但缺 .ok 的模块自动补标记，缺文件的模块不补", async () => {
  if (!PREFIX) return;
  const { healModuleMarks } = await import("../gw/modules.mjs");
  const dk = path.join(PREFIX, "libexec", "devkit");
  fs.mkdirSync(dk, { recursive: true });
  fs.writeFileSync(path.join(PREFIX, ".devkit-ok"), JSON.stringify({ sha256: CCC_SHA, at: Date.now() }));
  const mk = (id, files) => {
    const d = path.join(dk, "modules", id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "MANIFEST"), "x\n");
    fs.writeFileSync(path.join(d, "FILES"), files.map((f) => f.rel).join("\n") + "\n");
    for (const f of files) if (f.present) {
      fs.mkdirSync(path.dirname(path.join(PREFIX, f.rel)), { recursive: true });
      fs.writeFileSync(path.join(PREFIX, f.rel), "x");
    }
  };
  mk("good", [{ rel: "bin/good", present: true }, { rel: "share/doc/good/copyright", present: false }]);
  mk("bad", [{ rel: "bin/bad", present: false }]);
  fs.writeFileSync(path.join(dk, "modules.json"), JSON.stringify({ target: "cc.ccc.app", release: "devkit-2026.11.21.2", modules: [
    { id: "base", kind: "base", dir: "libexec/devkit", gz: { sha256: "x" } },
    { id: "good", kind: "module", dir: "libexec/devkit/modules/good", gz: { sha256: "g" } },
    { id: "bad", kind: "module", dir: "libexec/devkit/modules/bad", gz: { sha256: "b" } },
  ] }));
  try {
    const n = await healModuleMarks();
    assert.equal(n, 1);
    assert.ok(fs.existsSync(path.join(dk, "modules", "good", ".ok")));
    assert.ok(!fs.existsSync(path.join(dk, "modules", "bad", ".ok")));
  } finally {
    fs.rmSync(path.join(PREFIX, "bin", "good"), { force: true });
    fs.rmSync(path.join(dk, "modules"), { recursive: true, force: true });
    fs.rmSync(path.join(PREFIX, ".devkit-ok"), { force: true });
  }
});

test("校验基线自愈：生成 usr 相对路径的 MANIFEST.local 并修正 .devkit-manifest 自指条目", async () => {
  if (!PREFIX) return;
  const crypto = await import("node:crypto");
  const { healDevkitManifests } = await import("../gw/modules.mjs");
  const dk = path.join(PREFIX, "libexec", "devkit");
  const m1 = path.join(dk, "modules", "m1");
  fs.mkdirSync(m1, { recursive: true });
  fs.writeFileSync(path.join(PREFIX, ".devkit-ok"), JSON.stringify({ sha256: CCC_SHA, at: Date.now() }));
  fs.writeFileSync(path.join(dk, "MANIFEST"), "base\n");
  const bh = crypto.createHash("sha256").update("base\n").digest("hex");
  fs.writeFileSync(path.join(PREFIX, ".devkit-manifest"), `deadbeef 1 libexec/devkit/MANIFEST\n${bh} 5 libexec/devkit/MANIFEST\n`);
  fs.writeFileSync(path.join(dk, "modules.json"), JSON.stringify({ target: "cc.ccc.app", release: "devkit-2026.11.21.2", modules: [
    { id: "base", kind: "base", dir: "libexec/devkit", gz: { sha256: "x" } },
    { id: "m1", kind: "module", dir: "libexec/devkit/modules/m1", gz: { sha256: "g" } },
  ] }));
  fs.writeFileSync(path.join(m1, "MANIFEST"), "aaa 1 FILES\n");
  fs.writeFileSync(path.join(m1, "FILES"), "bin/m1\n");
  fs.writeFileSync(path.join(m1, "first-run.sh"), "x\n");
  fs.writeFileSync(path.join(m1, ".ok"), "{}\n");
  fs.mkdirSync(path.join(PREFIX, "bin"), { recursive: true });
  fs.writeFileSync(path.join(PREFIX, "bin", "m1"), "hi\n");
  try {
    const n = await healDevkitManifests();
    assert.equal(n, 2);
    const loc = fs.readFileSync(path.join(m1, "MANIFEST.local"), "utf8").split("\n").filter(Boolean);
    assert.ok(loc.some((l) => l.endsWith(" bin/m1")));
    assert.ok(loc.some((l) => l.endsWith(" libexec/devkit/modules/m1/FILES")));
    assert.ok(loc.some((l) => l.endsWith(" libexec/devkit/modules/m1/first-run.sh")));
    assert.ok(!loc.some((l) => l.endsWith(" libexec/devkit/modules/m1/MANIFEST")));
    const dm = fs.readFileSync(path.join(PREFIX, ".devkit-manifest"), "utf8");
    assert.ok(dm.includes(`${bh} 5 libexec/devkit/MANIFEST`));
    assert.ok(!dm.includes("deadbeef"));
  } finally {
    fs.rmSync(path.join(PREFIX, "bin", "m1"), { force: true });
    fs.rmSync(path.join(dk, "modules"), { recursive: true, force: true });
    fs.rmSync(path.join(PREFIX, ".devkit-ok"), { force: true });
    fs.rmSync(path.join(PREFIX, ".devkit-manifest"), { force: true });
    fs.rmSync(path.join(dk, "MANIFEST"), { force: true });
    fs.rmSync(path.join(dk, "modules.json"), { force: true });
  }
});
