// 工具包路径重写（cc.codroid → 当前应用包名，如 cc.ccc.app）：组件包 / 模块包都是按官方包名
// cc.codroid 构建的；ccc 等改名构建（等长 10 字符）装上之后，脚本 shebang、配置路径、ELF RUNPATH 里
// 还是 cc.codroid，跑不起来。这里照 devkit.mjs 的做法做等长字节替换，zip/jar/jmod 类归档解压条目后再换。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const FROM = "cc.codroid";
const ZIP_EXT = [".jmod", ".jar", ".zip", ".whl", ".egg", ".aar", ".apk"];
const looksLikeZip = (name) => ZIP_EXT.some((e) => name.toLowerCase().endsWith(e));

const SIG_LOC = 0x04034b50, SIG_CEN = 0x02014b50, SIG_EOCD = 0x06054b50;
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function zipBase(buf) {
  if (buf.length >= 4 && buf.readUInt32LE(0) === SIG_LOC) return 0;
  for (let o = 4; o <= 8 && o + 4 <= buf.length; o += 4)
    if (buf.readUInt32LE(o) === SIG_LOC) return o;
  return -1;
}

/** 等长替换 buf 里的 from → to；返回 [新buf, 命中次数] */
function swapBuf(buf, fromB, toB) {
  let i = buf.indexOf(fromB, 0);
  if (i < 0) return [buf, 0];
  const parts = [];
  let pos = 0, hits = 0;
  while (i >= 0) {
    parts.push(buf.subarray(pos, i), toB);
    pos = i + fromB.length; hits++;
    i = buf.indexOf(fromB, pos);
  }
  parts.push(buf.subarray(pos));
  return [Buffer.concat(parts), hits];
}

/** zip 类归档内部条目名与内容都换一遍（从 devkit.mjs 的 rewriteZip 移植） */
function rewriteZip(buf, fromB, toB) {
  const base = zipBase(buf);
  if (base < 0) return [buf, 0];
  let eocd = -1;
  for (let i = buf.length - 22; i >= base && i >= buf.length - 22 - 65535; i--)
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  if (eocd < 0) return [buf, 0];
  const nent = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16) + base;
  if (nent === 0xffff || cdOff === 0xffffffff) return [buf, 0];
  let hits = 0, pos = base, p = cdOff;
  const locals = [], cens = [];
  for (let i = 0; i < nent; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CEN) return [buf, 0];
    const cen = Buffer.from(buf.subarray(p, p + 46));
    const nlen = cen.readUInt16LE(28), elen = cen.readUInt16LE(30), clen = cen.readUInt16LE(32);
    const name = Buffer.from(buf.subarray(p + 46, p + 46 + nlen));
    const extra = Buffer.from(buf.subarray(p + 46 + nlen, p + 46 + nlen + elen));
    const comment = Buffer.from(buf.subarray(p + 46 + nlen + elen, p + 46 + nlen + elen + clen));
    const method = cen.readUInt16LE(10), csize = cen.readUInt32LE(20);
    const lo = cen.readUInt32LE(42) + base;
    p += 46 + nlen + elen + clen;
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== SIG_LOC) return [buf, 0];
    const lnlen = buf.readUInt16LE(lo + 26), lelen = buf.readUInt16LE(lo + 28);
    const lhOut = Buffer.from(buf.subarray(lo, lo + 30));
    const lname = Buffer.from(buf.subarray(lo + 30, lo + 30 + lnlen));
    const lextra = buf.subarray(lo + 30 + lnlen, lo + 30 + lnlen + lelen);
    const [nameOut, kn] = swapBuf(name, fromB, toB);
    const [lnameOut, kn2] = swapBuf(lname, fromB, toB);
    hits += kn + kn2;
    let data = Buffer.from(buf.subarray(lo + 30 + lnlen + lelen, lo + 30 + lnlen + lelen + csize));
    let usize = cen.readUInt32LE(24), crc = cen.readUInt32LE(16);
    if (method === 8) {
      let raw;
      try { raw = zlib.inflateRawSync(data); } catch { return [buf, 0]; }
      const [dec, k] = swapBuf(raw, fromB, toB);
      if (k) {
        hits += k;
        data = zlib.deflateRawSync(dec, { level: 9 });
        usize = dec.length; crc = crc32(dec);
        cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(usize, 24); cen.writeUInt32LE(crc, 16);
      }
    } else if (method === 0) {
      const [d, k] = swapBuf(data, fromB, toB);
      if (k) { hits += k; data = d; crc = crc32(d); cen.writeUInt32LE(crc, 16); }
    } else return [buf, 0];
    lhOut.writeUInt16LE(lhOut.readUInt16LE(6) & ~8, 6); cen.writeUInt16LE(cen.readUInt16LE(8) & ~8, 8);
    cen.writeUInt32LE(pos - base, 42);
    lhOut.writeUInt32LE(data.length, 18); lhOut.writeUInt32LE(usize, 22); lhOut.writeUInt32LE(crc, 14);
    locals.push(lhOut, lnameOut, lextra, data);
    cens.push(cen, nameOut, extra, comment);
    pos += 30 + lnlen + lelen + data.length;
  }
  if (!hits) return [buf, 0];
  const cdBuf = Buffer.concat(cens);
  const eocdOut = Buffer.from(buf.subarray(eocd, eocd + 22));
  eocdOut.writeUInt32LE(cdBuf.length, 12);
  eocdOut.writeUInt32LE(pos - base, 16);
  return [Buffer.concat([buf.subarray(0, base), ...locals, cdBuf, eocdOut, buf.subarray(eocd + 22)]), hits];
}

function writeTmp(file, data, st) {
  const tmp = file + ".reloc-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, data);
  try { fs.chmodSync(tmp, st.mode & 0o7777); } catch {}
  fs.renameSync(tmp, file);
}

/** 普通文件：先分块扫有没有命中；命中再流式换（不整读大文件） */
function relocatePlain(file, st, fromB, toB) {
  const chunk = Buffer.alloc(1 << 20);
  const fd = fs.openSync(file, "r");
  let hit = false, carry = Buffer.alloc(0);
  try {
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!n) break;
      const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : Buffer.from(chunk.subarray(0, n));
      if (data.indexOf(fromB) >= 0) { hit = true; break; }
      carry = data.length >= fromB.length - 1 ? Buffer.from(data.subarray(data.length - (fromB.length - 1))) : data;
    }
  } finally { fs.closeSync(fd); }
  if (!hit) return 0;
  const tmp = file + ".reloc-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  const inFd = fs.openSync(file, "r"), outFd = fs.openSync(tmp, "w", st.mode & 0o7777);
  let hits = 0, pending = Buffer.alloc(0);
  try {
    while (true) {
      const n = fs.readSync(inFd, chunk, 0, chunk.length, null);
      if (!n) break;
      const data = pending.length ? Buffer.concat([pending, chunk.subarray(0, n)]) : Buffer.from(chunk.subarray(0, n));
      const safeEnd = Math.max(0, data.length - (fromB.length - 1));
      const parts = [];
      let pos = 0, i = 0;
      while (true) {
        const j = data.indexOf(fromB, i);
        if (j < 0 || j >= safeEnd) break;
        parts.push(data.subarray(pos, j), toB);
        pos = j + fromB.length; hits++; i = pos;
      }
      parts.push(data.subarray(pos, safeEnd));
      const out = Buffer.concat(parts);
      if (out.length) fs.writeSync(outFd, out);
      pending = Buffer.from(data.subarray(safeEnd));
    }
    if (pending.length) fs.writeSync(outFd, pending);
  } finally { fs.closeSync(inFd); fs.closeSync(outFd); }
  fs.renameSync(tmp, file);
  return hits;
}

/** 把 root 下所有文件/软链里的 FROM 换成 target。返回改动的文件数。target 不是等长包名时不做事 */
export async function relocateTree(root, target) {
  if (typeof target !== "string" || target === FROM || target.length !== FROM.length || !/^[a-z0-9._]+$/.test(target)) return 0;
  const fromB = Buffer.from(FROM), toB = Buffer.from(target);
  let changed = 0, seen = 0;
  const walk = async (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      if (++seen % 64 === 0) await new Promise((r) => setImmediate(r));
      if (e.isSymbolicLink()) {
        let l = "";
        try { l = fs.readlinkSync(p); } catch { continue; }
        if (!l.includes(FROM)) continue;
        try { fs.unlinkSync(p); fs.symlinkSync(l.split(FROM).join(target), p); changed++; } catch {}
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      let hits = 0;
      if (looksLikeZip(p) && st.size <= 512 * 1024 * 1024) {
        let buf;
        try { buf = fs.readFileSync(p); } catch { continue; }
        const [out, k] = rewriteZip(buf, fromB, toB);
        if (k) { writeTmp(p, out, st); hits = k; }
      } else {
        try { hits = relocatePlain(p, st, fromB, toB); } catch {}
      }
      if (hits) changed++;
    }
  };
  await walk(root);
  return changed;
}
