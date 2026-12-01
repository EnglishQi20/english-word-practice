'use strict';
/**
 * 初始化脚本：把《七年级上册英语单词背诵手册.docx》解析为 data/words.json（277 词）。
 * 用 Node 内置 zlib 直接读 zip 包内的 word/document.xml，零第三方依赖、零联网。
 * 首次导入后 words.json 只读；重复执行不会覆盖已有词库快照。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const store = require('../lib/store');

/** 从 docx(zip) 中按文件名取出一个条目，返回 Buffer。 */
function readZipEntry(buf, wanted) {
  let eocd = -1;
  const lower = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= lower; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 docx/zip 文件（未找到 EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('zip 中央目录损坏');
    }
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (name === wanted) {
      if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('zip 本地头损坏');
      const ln = buf.readUInt16LE(localOff + 26);
      const le = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + ln + le;
      const data = buf.subarray(start, start + compSize);
      return method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`zip 中未找到 ${wanted}`);
}

function decodeEntities(s) {
  const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X'
        ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch (_) { return m; }
    }
    return map[e] !== undefined ? map[e] : m;
  });
}

/** 按 Word 段落抽取纯文本，表格单元格按视觉顺序逐个段落成行。 */
function extractParagraphs(xml) {
  const out = [];
  const paraRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  const textRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m;
  while ((m = paraRe.exec(xml)) !== null) {
    let text = '';
    let t;
    textRe.lastIndex = 0;
    while ((t = textRe.exec(m[1])) !== null) text += decodeEntities(t[1]);
    const trimmed = text.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/** 每个词条固定 8 行：序号 / 单词 / 音标 / 词义 / ①e1 / 译：c1 / ②e2 / 译：c2。 */
function parseWords(paragraphs) {
  const lines = paragraphs.map((s) => s.trim()).filter(Boolean);
  const words = [];
  let unit = '';
  const unitCount = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let mu = /^过渡单元\s*Starter\s*Unit\s*([1-3])/.exec(line);
    if (mu) { unit = 'S' + mu[1]; continue; }
    mu = /^Unit\s*([1-7])\s*[（(]/.exec(line);
    if (mu) { unit = mu[1]; continue; }

    if (!/^\d{1,3}$/.test(line) || i + 7 >= lines.length) continue;
    if (!/^①/.test(lines[i + 4]) || !/^②/.test(lines[i + 6])) continue;

    const seq = Number(line);
    const item = {
      id: 'W' + String(seq).padStart(4, '0'),
      seq,
      word: lines[i + 1],
      phon: lines[i + 2],
      meaning: lines[i + 3],
      e1: lines[i + 4].replace(/^①\s*/, ''),
      c1: lines[i + 5].replace(/^译[：:]\s*/, ''),
      e2: lines[i + 6].replace(/^②\s*/, ''),
      c2: lines[i + 7].replace(/^译[：:]\s*/, ''),
      unit: unit || 'S1',
    };
    words.push(item);
    unitCount[item.unit] = (unitCount[item.unit] || 0) + 1;
    i += 7;
  }
  return { words, unitCount };
}

function main() {
  store.ensureDirs();
  const outFile = path.join(store.DATA_DIR, 'words.json');
  if (fs.existsSync(outFile)) {
    const existing = store.readJSON(store.NAMES.words, null);
    if (existing && Array.isArray(existing.words) && existing.words.length === 277) {
      console.log('[init] words.json 已存在且含 277 词，跳过导入（词库只读）');
      return existing;
    }
    throw new Error('words.json 已存在但词条数不是 277，为保护数据拒绝覆盖，请检查 data 目录');
  }
  if (!fs.existsSync(store.SOURCE_DOCX)) {
    throw new Error('缺少词库源文件：' + store.SOURCE_DOCX);
  }
  const xml = readZipEntry(fs.readFileSync(store.SOURCE_DOCX), 'word/document.xml').toString('utf8');
  const { words, unitCount } = parseWords(extractParagraphs(xml));
  if (words.length !== 277) {
    throw new Error(`词库解析结果 ${words.length} 词，预期 277 词，已中止导入`);
  }
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.seq !== i + 1) throw new Error(`序号不连续：第 ${i + 1} 条为 ${w.seq}`);
    for (const key of ['word', 'phon', 'meaning', 'e1', 'c1', 'e2', 'c2', 'unit']) {
      if (!w[key]) throw new Error(`第 ${w.seq} 词字段 ${key} 为空`);
    }
  }
  const snapshot = {
    schemaVersion: 1,
    importedAt: store.nowIso(),
    source: path.basename(store.SOURCE_DOCX),
    total: 277,
    words,
  };
  store.atomicWriteJSON(store.NAMES.words, snapshot);
  if (!fs.existsSync(path.join(store.DATA_DIR, store.NAMES.config))) {
    store.atomicWriteJSON(store.NAMES.config, store.clone(store.DEFAULT_CONFIG));
  }
  console.log(`[init] 导入成功：277 词，单元分布 ${JSON.stringify(unitCount)}`);
  return snapshot;
}

module.exports = { main, readZipEntry, extractParagraphs, parseWords };
if (require.main === module) {
  try { main(); } catch (err) {
    console.error('[init] 失败：' + err.message);
    process.exit(1);
  }
}
