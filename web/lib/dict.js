'use strict';
/**
 * v4 联网词典服务（只在「录入新词」与「发音复核」时联网，取回即落盘）。
 *
 * 分层：本地 ECDICT 子集（离线，中文释义/音标/词性/中考标签/词形变化）
 *      → Express 服务端代理查 Free Dictionary API（联网，只补例句与英式音频）
 *      → 一次性下载英音 mp3 到 data/audio/（缓存复用，不每次在线播放）
 *      → 核心背诵 / 练习 / 考试 / 统计全程离线可用。
 *
 * 铁律：零新 npm 依赖（Node 18+ 内置 fetch）；密钥不下发前端；
 *      只上传「单个单词」用于查词，绝不上传学习记录、进度、错词；
 *      network.enabled=false 时回到纯离线模式；超时/失败一律降级，不卡死加词流程。
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');

const API_BASE = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
// SSRF 防护：音频只从这几个主机下载
const AUDIO_HOSTS = [
  'api.dictionaryapi.dev',
  'upload.wikimedia.org',
  'commons.wikimedia.org',
  'upload.wikimedia.org',
];

let dictCache = null;

/** 与前端 common.js 完全一致的服务端朗读文本标准化（用于入库清洗与 R5 体检）。 */
function normalizeSpeechText(text, kind) {
  let s = String(text === undefined || text === null ? '' : text);
  s = s
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/_{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (kind === 'word') {
    s = s.split('/')[0];
    s = s.replace(/\(([^)]*)\)/g, function (m, inner) {
      return /^[A-Za-z ]+$/.test(inner) ? ' ' + inner : '';
    });
    s = s.replace(/[^A-Za-z0-9'\- ]/g, '').replace(/\s+/g, ' ').trim();
  }
  return s;
}

/**
 * R5 发音文本体检：标准化后应非空、无中文混入、无挖空符、无非 ASCII 怪符号残留。
 * 返回 { ok, normalized, reasons[], notes[] }；notes 只作提示（如多写法归一），不算失败。
 */
function auditSpeechText(text, kind) {
  const raw = String(text === undefined || text === null ? '' : text);
  const normalized = normalizeSpeechText(raw, kind);
  const reasons = [];
  const notes = [];
  if (!normalized) reasons.push('empty');
  if (/[\u4e00-\u9fff]/.test(normalized)) reasons.push('chinese-mixed');
  if (/_{2,}/.test(raw)) reasons.push('blank-placeholder');
  if (/[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F\u2013\u2014\u2026\u00A0]/.test(normalized)) reasons.push('non-ascii-punct');
  if (kind === 'word' && /[()/]/.test(raw)) notes.push('multi-form-normalized');
  if (kind === 'word' && !/[\u4e00-\u9fff]/.test(normalized) && !/[A-Za-z]/.test(normalized)) reasons.push('no-latin');
  return { ok: reasons.length === 0, normalized, reasons, notes };
}

function loadDict() {
  if (dictCache) return dictCache;
  const doc = store.readJSON(store.NAMES.dictEcdict, store.DEFAULT_DICT_ECDICT);
  dictCache = doc && doc.entries && typeof doc.entries === 'object' ? doc : store.clone(store.DEFAULT_DICT_ECDICT);
  return dictCache;
}
function reloadDict() { dictCache = null; return loadDict(); }

/** 本地 ECDICT 子集查询（完全离线）。命中返回释义/音标/词性/标签/词形变化。 */
function lookupLocal(word) {
  const key = String(word || '').trim().toLowerCase();
  const doc = loadDict();
  const hit = doc.entries[key];
  if (!hit) return null;
  return {
    phon: hit.phon || '',
    meaning: hit.meaning || '',
    pos: hit.pos || '',
    tag: hit.tag || '',
    exchange: hit.exchange || '',
  };
}

function licenseText(l) {
  if (!l) return '';
  if (typeof l === 'string') return l;
  return [l.name, l.url].filter(Boolean).join(' (') + (l.url ? ')' : '');
}

function safeAudioUrl(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'https:') return '';
    return AUDIO_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h)) ? u.toString() : '';
  } catch (_) { return ''; }
}

/** 带超时 + 重试的 GET JSON。失败返回 null，绝不抛到调用方。 */
async function getJSON(url, cfg) {
  const timeout = Number(cfg.timeoutMs) || 5000;
  const retries = Math.max(0, Number(cfg.retries) || 0);
  let lastErr = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { Accept: 'application/json' } });
      if (!r.ok) { lastErr = 'HTTP ' + r.status; if (r.status === 404) break; continue; }
      return await r.json();
    } catch (err) { lastErr = err && err.name === 'TimeoutError' ? 'timeout' : (err.message || 'network'); }
  }
  store.logLine('WARN', `词典 API 请求失败 ${url}：${lastErr}`);
  return null;
}

/** 联网探测：只补例句与英式音频；network.enabled=false 或失败时返回降级结果。 */
async function probeRemote(word, cfg) {
  const out = { online: false, phonetic: '', examples: [], defs: [], ukAudio: '', audioSource: '', audioLicense: '', reason: '' };
  if (!cfg || cfg.enabled === false) { out.reason = 'network-disabled'; return out; }
  const w = String(word || '').trim().toLowerCase();
  if (!/^[a-z][a-z'\- ]{0,40}$/.test(w)) { out.reason = 'invalid-word'; return out; }
  const data = await getJSON(API_BASE + encodeURIComponent(w), cfg);
  if (!data || !Array.isArray(data) || !data.length) { out.reason = 'api-no-result'; return out; }
  const entry = data[0] || {};
  out.online = true;
  out.phonetic = String(entry.phonetic || '');
  const phonetics = Array.isArray(entry.phonetics) ? entry.phonetics : [];
  if (!out.phonetic) {
    const withText = phonetics.find((p) => p && p.text);
    if (withText) out.phonetic = String(withText.text);
  }
  // 英式音频优先：只取 -uk / _gb / uk.mp3
  const uk = phonetics.find((p) => p && p.audio && /(-uk|_gb|uk\.mp3)/i.test(p.audio));
  if (uk) {
    const safe = safeAudioUrl(uk.audio);
    if (safe) {
      out.ukAudio = safe;
      out.audioSource = String(uk.sourceUrl || '');
      out.audioLicense = licenseText(uk.license) || 'Wikimedia Commons / CC BY-SA';
    }
  }
  // 例句与英英释义（供家长挑选/复核，不静默作为最终释义）
  const seen = new Set();
  for (const m of (Array.isArray(entry.meanings) ? entry.meanings : [])) {
    for (const d of (Array.isArray(m.definitions) ? m.definitions : [])) {
      if (d && d.example) {
        const clean = normalizeSpeechText(d.example, 'sentence');
        if (clean && clean.length <= 180 && !seen.has(clean.toLowerCase())) {
          seen.add(clean.toLowerCase());
          out.examples.push(clean);
        }
      }
      if (d && d.definition && out.defs.length < 4) out.defs.push(String(d.definition).slice(0, 160));
    }
  }
  out.examples = out.examples.slice(0, 6);
  if (!out.ukAudio) out.reason = out.reason || 'no-uk-audio';
  return out;
}

function audioSlug(word) {
  return String(word || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40) || 'word';
}

/** 下载英音 mp3 到 data/audio/；已缓存则直接复用，绝不每次在线播放。 */
async function downloadAudio(url, word, cfg) {
  const safe = safeAudioUrl(url);
  if (!safe || !cfg || cfg.enabled === false) return '';
  const filename = 'uk-' + audioSlug(word) + '.mp3';
  const target = path.join(store.AUDIO_DIR, filename);
  try {
    if (fs.existsSync(target) && fs.statSync(target).size > 1024) return filename;
    const timeout = Number(cfg.timeoutMs) || 5000;
    let lastErr = '';
    for (let attempt = 0; attempt <= Math.max(0, Number(cfg.retries) || 0); attempt++) {
      try {
        const r = await fetch(safe, { signal: AbortSignal.timeout(timeout) });
        if (!r.ok) { lastErr = 'HTTP ' + r.status; continue; }
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length < 1024) { lastErr = 'too-small'; continue; }
        fs.mkdirSync(store.AUDIO_DIR, { recursive: true });
        fs.writeFileSync(target, buf);
        store.logLine('INFO', `英音音频已缓存 ${filename}（${buf.length} 字节，来源 ${new URL(safe).hostname}）`);
        return filename;
      } catch (err) { lastErr = err && err.name === 'TimeoutError' ? 'timeout' : (err.message || 'network'); }
    }
    store.logLine('WARN', `英音音频下载失败 ${word}：${lastErr}`);
  } catch (err) {
    store.logLine('WARN', `英音音频写盘失败 ${word}：${err.message}`);
  }
  return '';
}

/**
 * 组合查词：本地 ECDICT（离线优先） + 联网补例句/英音 → 可编辑预览。
 * 家长确认后由 /api/wordbook/add 落库；本函数绝不写 custom_words.json。
 */
async function lookup(word, cfg) {
  const cleanWord = normalizeSpeechText(String(word || '').trim(), 'word');
  const local = lookupLocal(cleanWord);
  const remote = await probeRemote(cleanWord, cfg);
  let audioFile = '';
  if (remote.ukAudio) audioFile = await downloadAudio(remote.ukAudio, cleanWord, cfg);

  const phon = (local && local.phon) || remote.phonetic || '';
  const meaning = (local && local.meaning) || '';
  const examples = remote.examples || [];
  const e1 = examples[0] || '';
  const e2 = examples[1] || '';
  const source = local && remote.online ? 'ecdict+dictapi'
    : local ? 'ecdict'
      : remote.online ? 'dictapi' : 'manual';
  const degraded = !remote.online || !local || !audioFile;
  const reasons = [];
  if (!remote.online) reasons.push(remote.reason || 'offline');
  if (!local) reasons.push('dict-miss: 本地词典未收录，中文释义需手填');
  if (!audioFile) reasons.push('no-local-audio: 单词发音回退 en-GB 语音合成');
  if (!e1) reasons.push('no-example: 未取到例句，可手填或留空');

  return {
    ok: true,
    word: cleanWord,
    phon, meaning,
    pos: (local && local.pos) || '',
    tag: (local && local.tag) || '',
    exchange: (local && local.exchange) || '',
    e1, c1: '', e2, c2: '',
    examples, defs: remote.defs || [],
    audioFile,
    audioSource: remote.audioSource || '',
    audioLicense: remote.audioLicense || '',
    source,
    dictHit: !!local,
    online: !!remote.online,
    phoneticFromApi: remote.phonetic || '',
    degraded,
    reason: reasons.join('；'),
  };
}

/* ============================================================
 * v5：自定义词条「联网自动填充」（单词 + 短语，零人工填写）
 * ------------------------------------------------------------
 * 命中判定只依据「本地 ECDICT / Free Dictionary API 有效词条」，
 * 绝不用翻译结果判定（翻译服务对无意义串会返回幻觉中文）。
 * 命中且能补齐「中文释义 + 例句 + 例句中文」时，服务端一次性填好并入库；
 * 否则返回 found=false，由前端提示「未找到对应词汇」并留空等待用户填入。
 * 旧 lookup() 预览接口语义完全不变。
 * ============================================================ */
const TRANSLATE_API = 'https://api.mymemory.translated.net/get';

/** 清洗输入的词条：支持单词与短语（空格），保留大小写、压缩空白、限长 60。 */
function cleanTerm(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00A0/g, ' ')
    .replace(/[^A-Za-z0-9'\- ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function decodeHtmlEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, function (m, h) { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return m; } })
    .replace(/&#(\d+);/g, function (m, n) { try { return String.fromCodePoint(Number(n)); } catch (_) { return m; } })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, function (m, e) { return named[e.toLowerCase()] || m; });
}

/** 英→中翻译（MyMemory，免密钥、只上传待翻译文本）；失败返回空串，绝不抛到调用方。 */
async function translateToZh(text, cfg) {
  const q = String(text || '').trim().slice(0, 400);
  if (!q || !cfg || cfg.enabled === false) return '';
  const url = TRANSLATE_API + '?q=' + encodeURIComponent(q) + '&langpair=' + encodeURIComponent('en|zh-CN');
  const data = await getJSON(url, cfg);
  if (!data || Number(data.responseStatus) !== 200 || data.quotaFinished === true) return '';
  let t = data.responseData && data.responseData.translatedText ? String(data.responseData.translatedText) : '';
  t = decodeHtmlEntities(t).replace(/\s+/g, ' ').trim();
  if (!t || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID REQUEST|PLEASE CONTACT/i.test(t)) return '';
  // 必须含中文：避免把原样回显的英文或异常响应当成中文释义/例句翻译
  if (!/[\u4e00-\u9fff]/.test(t)) return '';
  return t.slice(0, 200);
}

/**
 * 联网自动填充一个词条（单词或短语），返回可直接入库的字段。
 * 本函数不写 custom_words.json，由服务端 /api/wordbook/auto-add 决定落库。
 */
async function autoFill(term, cfg) {
  const word = cleanTerm(term);
  const online = !!cfg && cfg.enabled !== false;
  const result = {
    found: false, word, phon: '', meaning: '', e1: '', c1: '', e2: '', c2: '',
    defs: [], examples: [], audioFile: '', audioSource: '', audioLicense: '',
    source: 'auto', warnings: [], reason: '', online,
  };
  if (!word) { result.reason = 'invalid-term'; return result; }

  const local = lookupLocal(word);
  const remote = await probeRemote(word, cfg);
  const apiHit = !!remote.online && (remote.examples.length > 0 || remote.defs.length > 0);

  const e1 = remote.examples[0] || '';
  const e2 = remote.examples[1] || '';

  // 并行发起翻译（释义兜底 + 例句中文），缩短等待；翻译失败一律降级为空串。
  const needMeaning = !(local && local.meaning);
  const [tWord, tDef, t1, t2, audioFile] = await Promise.all([
    needMeaning && online ? translateToZh(word, cfg) : Promise.resolve(''),
    needMeaning && online && remote.defs.length ? translateToZh(remote.defs[0], cfg) : Promise.resolve(''),
    e1 && online ? translateToZh(e1, cfg) : Promise.resolve(''),
    e2 && online ? translateToZh(e2, cfg) : Promise.resolve(''),
    remote.ukAudio ? downloadAudio(remote.ukAudio, word, cfg) : Promise.resolve(''),
  ]);

  const meaning = (local && local.meaning) || tWord || tDef || '';
  const c1 = t1 || '';
  const c2 = t2 || '';
  const phon = (local && local.phon) || remote.phonetic || '';
  const parts = [local ? 'ecdict' : '', remote.online ? 'dictapi' : '',
    (needMeaning && meaning) || c1 || c2 ? 'mymemory' : ''].filter(Boolean);

  Object.assign(result, {
    phon, meaning, e1, c1, e2, c2,
    defs: remote.defs, examples: remote.examples,
    audioFile: audioFile || '', audioSource: remote.audioSource || '',
    audioLicense: remote.audioLicense || '',
    source: 'auto-' + (parts.join('+') || 'offline'),
  });

  // 契约：只有「词典命中 + 中文释义/例句/例句中文齐全」才算查找到并自动入库，
  // 否则按「未找到对应词汇」处理，前端全部留空等待用户填入。
  if (!(local || apiHit) || !meaning || !e1 || !c1) {
    result.found = false;
    result.reason = !online ? 'network-disabled'
      : !(local || apiHit) ? 'not-found: 词典 API 与本地词典均未收录该词条'
        : 'incomplete: 词典已命中但联网释义/例句/例句中文未取全';
    return result;
  }

  result.found = true;
  if (!e2 || !c2) result.warnings.push('词典 API 仅提供 1 条例句，例句 2 留空');
  if (!audioFile) result.warnings.push('无英音音频，发音回退 en-GB 语音合成');
  return result;
}

module.exports = {
  API_BASE, TRANSLATE_API, normalizeSpeechText, auditSpeechText,
  loadDict, reloadDict, lookupLocal, probeRemote, downloadAudio, lookup, audioSlug,
  cleanTerm, decodeHtmlEntities, translateToZh, autoFill,
};
