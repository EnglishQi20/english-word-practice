'use strict';
/**
 * 存储层：路径推导、原子写、jsonl 只追加、启动备份、幂等迁移、运行日志、CSV 导出。
 * 铁律：只增不改、不删历史；每个 JSON 带 schemaVersion；写文件用临时文件＋原子替换。
 * v4：新增自定义词本 / 本地词典 / 发音复核结果三个数据文件与音频目录；
 *     config/progress/wrongbook 只新增字段（deepFill 只补 undefined），既有值一律保留。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backup');
const EXPORT_DIR = path.join(ROOT, 'export');
const LOG_DIR = path.join(ROOT, 'logs');
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SOURCE_DOCX = path.join(ROOT, '七年级上册英语单词背诵手册.docx');

const NAMES = {
  words: 'words.json',
  config: 'config.json',
  progress: 'progress.json',
  wrongbook: 'wrongbook.json',
  activeExam: 'exam_active.json',
  sessions: 'sessions.jsonl',
  events: 'events.jsonl',
  exams: 'exams.jsonl',
  // v4：自定义词本、本地 ECDICT 子集、发音复核结果（均为普通 JSON，走 deepFill 幂等迁移）
  customWords: 'custom_words.json',
  dictEcdict: 'dict_ecdict.json',
  speechVerify: 'speech_verify.json',
};

const JSONL_FILES = [NAMES.sessions, NAMES.events, NAMES.exams];

const DEFAULT_WORD_STATE = {
  box: 1,
  streak: 0,
  wrongCount: 0,
  mastered: false,
  nextReviewAt: '',
  lastSeenAt: '',
  firstSeenAt: '',
};

// v4：错词条目新增「已记忆打标」与「曾错题型」，供错词本页面与 Word 导出使用。
const DEFAULT_WRONG_ITEM = { count: 0, lastWrongAt: '', memorizedAt: '', qTypes: [] };

const DEFAULT_CONFIG = {
  schemaVersion: 1,
  dailyNew: 10,
  dailyReview: 15,
  exam: {
    window: '每天 00:00-23:59',
    durationMin: 40,
    questionCount: 30,
    typeRatio: { en2zh: 40, zh2en: 33, cloze: 27 },
    scope: 'week',
  },
  admin: { passcode: '5321' },
  plan: { startDate: '', weeks: 6 },
  dailyMinutes: { weekday: 15, sundayRecite: 20, sundayExam: 40 },
  // v2 遗留字段：为兼容旧 config.json 保留，但实际轮次词数已改为「跟随今日队列长度」，不再按此补足。
  learnRounds: { wordsPerRound: 20 },
  // 阶段 B 各题型题数；4 项全为 0 表示自动模式（每词 1 题、四型轮转）。
  // 任一项 >0 时，练习总题量 = 各项之和，题目从本轮词表按固定种子循环取词。
  quiz: {
    typeCounts: {
      word_to_zh: 0,
      zh_to_word: 0,
      sentence_fill: 0,
      zh_to_en_write: 0,
    },
    // v4 R1：答错后间隔 retryGap 题重出（换题型），每词最多重出 maxRetry 次，
    // 单次练习总补题不超过 maxRetryTotal，防止无限循环。
    retryGap: 2,
    maxRetry: 3,
    maxRetryTotal: 30,
  },
  // v4 R3：错词本独立背诵的一次词量、收录阈值（错误次数 >= threshold）。
  wrongbook: { batchSize: 10, threshold: 2 },
  // v4 R2：首页「使用自定义单词本」开关（服务端回显，前端也可存 localStorage）。
  wordbook: { useCustom: false },
  // v4 D1/D2：联网只在录入与复核时发生；关闭 enabled 即回到纯离线模式。
  network: { enabled: true, timeoutMs: 5000, retries: 1 },
};

/** v2 新增：progress.today 的两阶段字段。旧文件缺字段时按 card / 0 / 0 / 0 补齐。 */
const DEFAULT_TODAY_V2 = {
  stage: 'card',
  cardPos: 0,
  quizPos: 0,
  quizTotal: 0,
  cardSeen: [],
  round: null,
  quiz: null,
  completed: false,
  // v3：队列口径版本。旧快照缺此字段（补 0）会在启动时自动按新「新词+复习」口径重建。
  queueVersion: 0,
};

// v4：自定义词本 / 错词本独立背诵会话各自持有快照，绝不写入 progress.today。
const DEFAULT_PROGRESS = {
  schemaVersion: 2, items: {}, today: null,
  customSession: null, wrongbookSession: null,
};
const DEFAULT_WRONGBOOK = { schemaVersion: 1, items: {} };
const DEFAULT_ACTIVE_EXAM = { schemaVersion: 1, exam: null };

/** v4：自定义词本。词条不进 words.json（277 词硬校验不动），独立文件。 */
const DEFAULT_CUSTOM_WORDS = { schemaVersion: 1, items: [] };
/** v4：本地打包的 ECDICT 子集，entries 以小写单词为键，离线可查。 */
const DEFAULT_DICT_ECDICT = { schemaVersion: 1, source: 'ecdict', count: 0, entries: {} };
/** v4：内置 277 词发音复核结果（不改 words.json），含逐词 ok/fail 与复核时间。 */
const DEFAULT_SPEECH_VERIFY = { schemaVersion: 1, lastVerifiedAt: '', results: {} };

const DEFAULTS = {
  [NAMES.config]: DEFAULT_CONFIG,
  [NAMES.progress]: DEFAULT_PROGRESS,
  [NAMES.wrongbook]: DEFAULT_WRONGBOOK,
  [NAMES.activeExam]: DEFAULT_ACTIVE_EXAM,
  [NAMES.customWords]: DEFAULT_CUSTOM_WORDS,
  [NAMES.dictEcdict]: DEFAULT_DICT_ECDICT,
  [NAMES.speechVerify]: DEFAULT_SPEECH_VERIFY,
};

const clone = (v) => JSON.parse(JSON.stringify(v));
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function pad2(n) { return String(n).padStart(2, '0'); }
function dateKey(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function timeKey(d = new Date()) {
  return `${dateKey(d)}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
function nowIso() { return new Date().toISOString(); }

function ensureDirs() {
  for (const dir of [DATA_DIR, BACKUP_DIR, EXPORT_DIR, LOG_DIR, AUDIO_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // 三类 jsonl 只创建、绝不重写或清空
  for (const name of JSONL_FILES) {
    const f = path.join(DATA_DIR, name);
    if (!fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
  }
}

function filePath(name) { return path.join(DATA_DIR, name); }

/** 临时文件 + 原子替换；Windows 下 renameSync 覆盖同名文件。 */
function atomicWriteJSON(name, obj) {
  ensureDirs();
  const target = filePath(name);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    // 极少数文件系统不允许覆盖时的兜底：先移除旧文件再改名
    if (fs.existsSync(target)) fs.unlinkSync(target);
    fs.renameSync(tmp, target);
  }
}

/** 容错读取：文件缺失、损坏、缺字段都返回可用对象，页面不得报错。 */
function readJSON(name, fallback = null) {
  const f = filePath(name);
  if (!fs.existsSync(f)) return fallback === null ? null : clone(fallback);
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (err) {
    logLine('WARN', `${name} 解析失败，按默认值运行：${err.message}`);
    return fallback === null ? null : clone(fallback);
  }
}

function appendJSONL(name, obj) {
  ensureDirs();
  fs.appendFileSync(filePath(name), JSON.stringify(obj) + '\n', 'utf8');
}

/** 逐行解析，跳过坏行；从不修改原文件。 */
function readJSONL(name) {
  const f = filePath(name);
  if (!fs.existsSync(f)) return [];
  const text = fs.readFileSync(f, 'utf8');
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch (_) { /* 跳过损坏行 */ }
  }
  return out;
}

/** 只填 undefined 的键，绝不改名、绝不删除既有字段。 */
function deepFill(obj, def) {
  if (!isPlainObject(obj)) return obj;
  for (const key of Object.keys(def)) {
    if (obj[key] === undefined || obj[key] === null) {
      obj[key] = clone(def[key]);
    } else if (isPlainObject(def[key]) && isPlainObject(obj[key])) {
      deepFill(obj[key], def[key]);
    }
  }
  return obj;
}

/** 启动/升级前快照；只复制 data 根下的文件，不递归 backup/audio 目录；保留最近 30 份。 */
function backupAll(reason = 'startup') {
  ensureDirs();
  let stamp = timeKey();
  let dir = path.join(BACKUP_DIR, stamp);
  let suffix = 1;
  while (fs.existsSync(dir)) {
    dir = path.join(BACKUP_DIR, `${stamp}-${suffix++}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    fs.copyFileSync(path.join(DATA_DIR, entry.name), path.join(dir, entry.name));
    count++;
  }
  fs.writeFileSync(path.join(dir, '_meta.json'), JSON.stringify({
    reason, at: nowIso(), files: count, schemaVersions: readSchemaVersions(),
  }, null, 2) + '\n', 'utf8');
  pruneBackups(30);
  logLine('INFO', `备份完成 ${path.basename(dir)}（${count} 个文件，原因：${reason}）`);
  return dir;
}

function pruneBackups(keep) {
  const dirs = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{8}-\d{6}/.test(e.name))
    .map((e) => e.name).sort();
  while (dirs.length > keep) {
    const old = dirs.shift();
    fs.rmSync(path.join(BACKUP_DIR, old), { recursive: true, force: true });
  }
}

function readSchemaVersions() {
  const out = {};
  for (const name of [NAMES.words, ...Object.keys(DEFAULTS)]) {
    const obj = readJSON(name, null);
    out[name] = obj && typeof obj.schemaVersion === 'number' ? obj.schemaVersion : null;
  }
  return out;
}

/** 幂等迁移：只新增字段并给默认值；任一步失败即抛错由启动流程回滚。 */
function migrateAll() {
  ensureDirs();
  const report = [];
  for (const [name, def] of Object.entries(DEFAULTS)) {
    const raw = readJSON(name, null);
    if (raw === null) {
      atomicWriteJSON(name, clone(def));
      report.push({ file: name, action: 'created' });
      continue;
    }
    const obj = deepFill(clone(raw), def);
    if (typeof obj.schemaVersion !== 'number') obj.schemaVersion = 1;
    if (name === NAMES.progress) {
      // v2 迁移：版本号只升不降；today 只补两阶段新字段，既有值一律保留。
      if (!Number.isFinite(obj.schemaVersion) || obj.schemaVersion < 2) obj.schemaVersion = 2;
      obj.items = isPlainObject(obj.items) ? obj.items : {};
      for (const id of Object.keys(obj.items)) {
        obj.items[id] = deepFill(isPlainObject(obj.items[id]) ? obj.items[id] : {}, DEFAULT_WORD_STATE);
      }
      if (isPlainObject(obj.today)) ensureTodayV2(obj.today);
    }
    if (name === NAMES.wrongbook && isPlainObject(obj.items)) {
      for (const id of Object.keys(obj.items)) {
        obj.items[id] = deepFill(isPlainObject(obj.items[id]) ? obj.items[id] : {}, DEFAULT_WRONG_ITEM);
      }
    }
    if (name === NAMES.config && !obj.plan.startDate) {
      obj.plan.startDate = dateKey(); // 仅首次初始化，不改动已有值
    }
    const changed = JSON.stringify(obj) !== JSON.stringify(raw);
    if (changed) atomicWriteJSON(name, obj);
    report.push({ file: name, action: changed ? 'migrated' : 'unchanged' });
  }
  return report;
}

/** v2：运行期补齐 today 的两阶段字段（幂等，只增不覆盖已有值）。 */
function ensureTodayV2(today) {
  if (!isPlainObject(today)) return today;
  return deepFill(today, DEFAULT_TODAY_V2);
}

/** v2：progress 整体规范化，迁移与载入共用；旧数据缺字段一律按默认值运行。 */
function normalizeProgressV2(obj) {
  if (!isPlainObject(obj)) return obj;
  if (!Number.isFinite(obj.schemaVersion) || obj.schemaVersion < 2) obj.schemaVersion = 2;
  obj.items = isPlainObject(obj.items) ? obj.items : {};
  if (isPlainObject(obj.today)) ensureTodayV2(obj.today);
  return obj;
}

/**
 * v2：迁移失败时自动回滚到最近一次启动快照。
 * 只恢复可迁移 JSON；三类 jsonl（只追加历史）与 words.json（只读快照）绝不动，
 * 因此不会清空或重建 data，也不会丢掉迁移期间产生的新记录。
 * v4：把自定义词本与发音复核结果也纳入回滚（静态词典 dict_ecdict 属分发数据，不回滚）。
 */
function rollbackLatestBackup() {
  try {
    const dirs = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{8}-\d{6}/.test(e.name))
      .map((e) => e.name).sort();
    if (!dirs.length) return null;
    const name = dirs[dirs.length - 1];
    const dir = path.join(BACKUP_DIR, name);
    const restored = [];
    for (const file of [NAMES.config, NAMES.progress, NAMES.wrongbook, NAMES.activeExam,
      NAMES.customWords, NAMES.speechVerify]) {
      const src = path.join(dir, file);
      if (!fs.existsSync(src)) continue;
      fs.copyFileSync(src, filePath(file));
      restored.push(file);
    }
    logLine('WARN', `迁移失败，已从 ${name} 回滚：${restored.join(', ')}；jsonl 历史与 words.json 保持不变`);
    return { dir, restored };
  } catch (err) {
    logLine('ERROR', '自动回滚失败：' + err.message);
    return null;
  }
}

/** 运行日志按天滚动：logs/server.log 为当天，历史为 server-YYYY-MM-DD.log。 */
function logLine(level, msg) {
  try {
    ensureDirs();
    const logFile = path.join(LOG_DIR, 'server.log');
    if (fs.existsSync(logFile)) {
      const mtime = fs.statSync(logFile).mtime;
      if (dateKey(mtime) !== dateKey()) {
        const archived = path.join(LOG_DIR, `server-${dateKey(mtime)}.log`);
        if (!fs.existsSync(archived)) fs.renameSync(logFile, archived);
      }
    }
    fs.appendFileSync(logFile, `[${nowIso()}] [${level}] ${msg}\n`, 'utf8');
  } catch (_) { /* 日志失败不影响主流程 */ }
}

/** 导出 CSV（UTF-8 BOM，Excel 直接打开不乱码）；返回绝对路径。 */
function exportCSV(filename, header, rows) {
  ensureDirs();
  const esc = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [header.map(esc).join(',')].concat(rows.map((r) => r.map(esc).join(',')));
  const target = path.join(EXPORT_DIR, filename);
  fs.writeFileSync(target, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
  logLine('INFO', `导出 CSV ${filename}（${rows.length} 行）`);
  return target;
}

module.exports = {
  ROOT, DATA_DIR, BACKUP_DIR, EXPORT_DIR, LOG_DIR, AUDIO_DIR, PUBLIC_DIR, SOURCE_DOCX,
  NAMES, JSONL_FILES, DEFAULT_CONFIG, DEFAULT_PROGRESS, DEFAULT_WRONGBOOK,
  DEFAULT_ACTIVE_EXAM, DEFAULT_WORD_STATE, DEFAULT_WRONG_ITEM, DEFAULT_TODAY_V2,
  DEFAULT_CUSTOM_WORDS, DEFAULT_DICT_ECDICT, DEFAULT_SPEECH_VERIFY,
  clone, isPlainObject, dateKey, timeKey, nowIso, deepFill,
  ensureDirs, filePath, atomicWriteJSON, readJSON, appendJSONL, readJSONL,
  backupAll, pruneBackups, readSchemaVersions, migrateAll,
  ensureTodayV2, normalizeProgressV2, rollbackLatestBackup, logLine, exportCSV,
};
