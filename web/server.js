'use strict';
/**
 * 服务端入口：仅监听 127.0.0.1:8787，零外网请求、零数据库。
 * 启动流程：词库校验 -> 备份 -> 幂等迁移 -> 载入 -> 会话兜底 -> 启动。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const store = require('./lib/store');
const srs = require('./lib/srs');
const dict = require('./lib/dict');
const docx = require('./lib/docx');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const PORT = 3000;
const HOST = '0.0.0.0';
const N = store.NAMES;
const state = {
  words: [], byId: new Map(),
  config: null, progress: null, wrongbook: null, activeExam: null,
  // v4：自定义词本、发音复核结果（本地词典按需通过 dict.loadDict() 读取）
  customWords: null, speechVerify: null,
  sessions: [], events: [], exams: [],
};
const adminTokens = new Map();
const authState = { fails: 0, lockedUntil: 0 };
const heartbeats = new Map();

function fail(res, code, msg) { return res.status(code).json({ ok: false, error: msg }); }
function ok(res, data) { return res.json(Object.assign({ ok: true }, data)); }

function loadState() {
  const wordsDoc = store.readJSON(N.words, null);
  if (!wordsDoc || !Array.isArray(wordsDoc.words) || wordsDoc.words.length !== 277) {
    throw new Error('words.json 缺失或不是 277 词，请先执行 npm run init');
  }
  state.words = wordsDoc.words;
  state.byId = new Map(state.words.map((w) => [w.id, w]));
  state.config = store.readJSON(N.config, store.DEFAULT_CONFIG);
  state.progress = store.readJSON(N.progress, store.DEFAULT_PROGRESS);
  state.wrongbook = store.readJSON(N.wrongbook, store.DEFAULT_WRONGBOOK);
  state.activeExam = store.readJSON(N.activeExam, store.DEFAULT_ACTIVE_EXAM);
  state.sessions = store.readJSONL(N.sessions);
  state.events = store.readJSONL(N.events);
  state.exams = store.readJSONL(N.exams);
  // v4：新增数据文件同样走 deepFill 幂等补齐，绝不覆盖已有内容。
  state.customWords = store.readJSON(N.customWords, store.DEFAULT_CUSTOM_WORDS);
  state.speechVerify = store.readJSON(N.speechVerify, store.DEFAULT_SPEECH_VERIFY);
  store.deepFill(state.config, store.DEFAULT_CONFIG);
  store.deepFill(state.progress, store.DEFAULT_PROGRESS);
  store.deepFill(state.wrongbook, store.DEFAULT_WRONGBOOK);
  store.deepFill(state.activeExam, store.DEFAULT_ACTIVE_EXAM);
  store.deepFill(state.customWords, store.DEFAULT_CUSTOM_WORDS);
  store.deepFill(state.speechVerify, store.DEFAULT_SPEECH_VERIFY);
  // v2：旧 progress 载入后统一补齐两阶段字段（幂等，只增不覆盖）。
  store.normalizeProgressV2(state.progress);
  state.progress.items = state.progress.items || {};
  state.wrongbook.items = state.wrongbook.items || {};
  if (!Array.isArray(state.customWords.items)) state.customWords.items = [];
  if (!state.speechVerify.results || typeof state.speechVerify.results !== 'object') state.speechVerify.results = {};
}

function saveProgress() { store.atomicWriteJSON(N.progress, state.progress); }
function saveWrongbook() { store.atomicWriteJSON(N.wrongbook, state.wrongbook); }
function saveActiveExam() { store.atomicWriteJSON(N.activeExam, state.activeExam); }
function saveCustomWords() { store.atomicWriteJSON(N.customWords, state.customWords); }
function saveSpeechVerify() { store.atomicWriteJSON(N.speechVerify, state.speechVerify); }
function logEvent(e) { store.appendJSONL(N.events, e); state.events.push(e); }
function logSession(s) { store.appendJSONL(N.sessions, s); state.sessions.push(s); }

function todayQueue(force = false) {
  const today = store.dateKey();
  let t = state.progress.today;
  // 自愈 1：旧版本可能已把「周六休息」空队列写进当天快照，改版后需重建
  const staleRest = t && t.reason === '周六休息' && !(t.queue || []).length;
  // 自愈 2：v3 之前的队列按「错词与复习各占一份」或固定 20 补足生成，需按新口径重建
  const staleVersion = t && (t.queueVersion || 0) < 3;
  if (force || !t || t.date !== today || staleRest || staleVersion) {
    t = srs.buildLearnQueue({
      words: state.words, progress: state.progress, wrongbook: state.wrongbook,
      config: state.config, today, dayOfWeek: new Date().getDay(),
    });
    state.progress.today = t;
    store.ensureTodayV2(t);
    saveProgress();
  }
  store.ensureTodayV2(t);
  return t;
}

// ---------- v4 scope 抽象：normal / custom / wrongbook 共用同一套背词链路 ----------

const SCOPES = ['normal', 'custom', 'wrongbook'];
function scopeKeyOf(v) { return SCOPES.indexOf(String(v || '')) >= 0 ? String(v) : 'normal'; }
function scopeSessionKey(scope) { return scope === 'custom' ? 'customSession' : 'wrongbookSession'; }

/** 自定义词本词条：结构与内置词一致，保证组卷 / 干扰项 / 发音全部复用。 */
function customWordObjects() {
  return (state.customWords.items || []).filter((w) => w && w.id && w.word);
}

/** 错词本收录：错误次数 >= threshold（默认 2，严格 >1），按次数降序。 */
function wrongbookWordObjects() {
  const th = srs.clamp(state.config.wrongbook && state.config.wrongbook.threshold, 1, 99, 2);
  return Object.keys(state.wrongbook.items)
    .filter((id) => (state.wrongbook.items[id].count || 0) >= th && state.byId.has(id))
    .sort((a, b) => (state.wrongbook.items[b].count || 0) - (state.wrongbook.items[a].count || 0)
      || state.byId.get(a).seq - state.byId.get(b).seq)
    .map((id) => state.byId.get(id));
}

/**
 * 干扰项池：scope 词条在前，内置 277 词并入其后（只作干扰项，不计入本轮词表）。
 * 解决自定义词本 / 错词本词数 < 4 时 pickQuizDistractors 取不到 3 个干扰项的问题。
 */
function mergedWordsFor(scope, scopeList) {
  const seen = new Set();
  const out = [];
  for (const w of scopeList) {
    if (w && w.id && !seen.has(w.id)) { seen.add(w.id); out.push(w); }
  }
  if (scope !== 'normal') {
    for (const w of state.words) {
      if (!seen.has(w.id)) { seen.add(w.id); out.push(w); }
    }
  }
  return out;
}

/** 构造一个独立的 scope 会话快照（绝不写 progress.today）。 */
function newScopeSession(scope, today) {
  const list = scope === 'custom' ? customWordObjects() : wrongbookWordObjects();
  const cfg = state.config;
  let limit;
  if (scope === 'wrongbook') {
    limit = srs.clamp(cfg.wrongbook && cfg.wrongbook.batchSize, 0, 30, 10);
  } else {
    const daily = srs.clamp(cfg.dailyNew, 0, 20, 10) + srs.clamp(cfg.dailyReview, 0, 30, 15);
    limit = Math.max(1, daily);
  }
  const picked = list.slice(0, limit);
  const queue = picked.map((w, i) => ({
    wordId: w.id,
    phase: scope === 'wrongbook' ? 'wrong' : 'new',
    qType: i % 2 === 0 ? 'en2zh' : 'zh2en',
    seed: srs.hash32(`${today}|${scope}|${w.id}|${i}`),
  }));
  return {
    date: today, scope,
    queue, pos: 0, completed: queue.length === 0,
    stage: 'card', cardPos: 0, cardSeen: [], round: null, quiz: null,
    quizPos: 0, quizTotal: 0,
    // custom 词是词库外词条：独立记忆盒与错词记录，绝不污染 277 词统计口径。
    items: {}, wrongItems: {},
  };
}

/** 取（或按当天新建）scope 会话；force 时强制重建。 */
function ensureScopeSession(scope, force) {
  const key = scopeSessionKey(scope);
  const today = store.dateKey();
  let s = state.progress[key];
  if (force || !s || s.date !== today || !Array.isArray(s.queue)) {
    s = newScopeSession(scope, today);
    state.progress[key] = s;
    saveProgress();
  }
  store.ensureTodayV2(s);
  return s;
}

function resetScopeSession(scope) {
  state.progress[scopeSessionKey(scope)] = null;
  saveProgress();
  return ensureScopeSession(scope, true);
}

/**
 * 解析本次请求的学习作用域，返回统一上下文。
 * normal 完全复用 progress.today（今日任务 / 统计 / 印章口径零改动）；
 * custom / wrongbook 使用独立会话快照，events 用独立 source，不污染今日正确率。
 */
function resolveScope(req) {
  const raw = (req.query && req.query.scope) || (req.body && req.body.scope);
  const scope = scopeKeyOf(raw);
  if (scope === 'normal') {
    return {
      scope, t: todayQueue(), words: state.words, byId: state.byId,
      isolated: false, session: null,
    };
  }
  const session = ensureScopeSession(scope, false);
  const scopeList = scope === 'custom' ? customWordObjects() : wrongbookWordObjects();
  const words = mergedWordsFor(scope, scopeList);
  return {
    scope, t: session, words, byId: new Map(words.map((w) => [w.id, w])),
    isolated: true, session,
  };
}

function questionFor(item, index, total) {
  const target = state.byId.get(item.wordId);
  if (!target) return null;
  const q = srs.makeQuestion(target, state.words, item.qType, item.seed);
  if (!q) {
    const retry = srs.makeQuestion(target, state.words, 'en2zh', item.seed + 1);
    return retry ? srs.publicQuestion(retry, index, total) : null;
  }
  return srs.publicQuestion(q, index, total);
}

function cardFor(item, index, total) {
  const w = state.byId.get(item.wordId);
  if (!w) return null;
  return {
    index, wordId: w.id, phase: item.phase, qType: item.qType, seed: item.seed,
    word: w.word, phon: w.phon, meaning: w.meaning, unit: w.unit,
    e1: w.e1, c1: w.c1, e2: w.e2, c2: w.c2,
    question: questionFor(item, index, total),
  };
}

/** 考试开放时段：支持「每天/周末/周日/周六/周一至周五」+「HH:MM-HH:MM」。
 *  「周末」= 周六+周日，任意一天都可考试；不写周几则每天开放。 */
function isExamOpen(windowText, now = new Date()) {
  const text = String(windowText || '每天 00:00-23:59');
  const m = /(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/.exec(text);
  const mins = now.getHours() * 60 + now.getMinutes();
  if (m) {
    const start = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    if (mins < start || mins > end) return false;
  }
  let allowed = null;
  if (/周末/.test(text)) allowed = [0, 6];
  else if (/周一至周五/.test(text)) allowed = [1, 2, 3, 4, 5];
  else {
    const map = { 周日: 0, 周天: 0, 周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6 };
    const found = [];
    for (const [k, v] of Object.entries(map)) if (text.includes(k)) found.push(v);
    if (found.length) allowed = [...new Set(found)].sort();
  }
  return !allowed || allowed.includes(now.getDay());
}

function publicExam(exam) {
  const remainingSec = Math.max(0, Math.round((Date.parse(exam.endsAt) - Date.now()) / 1000));
  return {
    examId: exam.examId,
    startedAt: exam.startedAt,
    endsAt: exam.endsAt,
    durationSec: exam.durationSec,
    remainingSec,
    total: exam.questions.length,
    answers: exam.answers || {},
    switchCount: exam.switchCount || 0,
    questions: exam.questions.map((q, i) => srs.publicQuestion(q, i, exam.questions.length)),
  };
}

function newExam() {
  const examId = 'EX' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
  const startedAt = store.nowIso();
  const durationMin = srs.clamp(state.config.exam.durationMin, 5, 40, 40);
  const endsAt = new Date(Date.parse(startedAt) + durationMin * 60000).toISOString();
  const questions = srs.buildExamPaper({
    words: state.words, progress: state.progress, wrongbook: state.wrongbook,
    config: state.config, today: store.dateKey(), examId,
  });
  if (!questions.length) throw new Error('组卷失败：未生成任何题目');
  state.activeExam = {
    schemaVersion: 1,
    exam: {
      examId, startedAt, endsAt, durationSec: durationMin * 60,
      questions, answers: {}, switchCount: 0,
    },
  };
  saveActiveExam();
  store.logLine('INFO', `开考 ${examId}（${questions.length} 题，限时 ${durationMin} 分钟）`);
  return state.activeExam.exam;
}

/** 交卷统一判分；写 exams 与 events 原始记录；清空活动试卷。 */
function finalizeExam(answers, switchCount, auto) {
  if (!state.activeExam || !state.activeExam.exam) return null;
  const exam = state.activeExam.exam;
  const arr = exam.questions.map((_, i) => (Number.isInteger(answers && answers[i]) ? answers[i] : -1));
  const graded = srs.gradeExam(exam.questions, arr);
  const endedAt = store.nowIso();
  const durationSec = Math.max(0, Math.min(7200,
    Math.round((Date.parse(endedAt) - Date.parse(exam.startedAt)) / 1000)));
  const record = {
    examId: exam.examId, startedAt: exam.startedAt, endedAt, durationSec,
    questionCount: graded.total, correctCount: graded.correctCount,
    score: graded.score, accuracy: graded.accuracy,
    wrong: graded.wrong, switchCount: Number(switchCount) || 0,
    auto: !!auto, detail: graded.detail,
  };
  store.appendJSONL(N.exams, record);
  state.exams.push(record);
  const date = store.dateKey();
  exam.questions.forEach((q, i) => {
    logEvent({
      ts: endedAt, date, sessionId: 'exam-' + exam.examId, examId: exam.examId,
      wordId: q.wordId, qType: q.qType,
      chosen: q.options[arr[i]] || '', correct: arr[i] === q.correctIndex,
      ms: 0, source: 'exam', isFirst: true,
    });
  });
  state.activeExam = { schemaVersion: 1, exam: null };
  saveActiveExam();
  store.logLine('INFO', `交卷 ${exam.examId} 得分 ${record.score}（${record.correctCount}/${record.questionCount}）`);
  return record;
}

function expireExamIfNeeded() {
  const ae = state.activeExam && state.activeExam.exam;
  if (ae && Date.parse(ae.endsAt) <= Date.now()) {
    return finalizeExam(ae.answers, ae.switchCount, true);
  }
  return null;
}

function reconcileSessions() {
  const merged = srs.mergeSessions(state.sessions);
  for (const s of merged) {
    if (!s.enterAt || s.exitAt) continue;
    const base = Date.parse(s.lastHeartbeatAt || s.enterAt);
    if (!Number.isFinite(base) || Date.now() - base <= 5 * 60 * 1000) continue;
    const enter = Date.parse(s.enterAt);
    const exitMs = Math.min(base + 5 * 60 * 1000, enter + 2 * 3600 * 1000);
    const durationSec = Math.max(0, Math.min(7200, Math.round((exitMs - enter) / 1000)));
    logSession({ type: 'close', sessionId: s.sessionId, exitAt: new Date(exitMs).toISOString(), durationSec, reason: 'timeout' });
  }
}

function requireAdmin(req, res, next) {
  const token = req.get('X-Admin-Token');
  const exp = token ? adminTokens.get(token) : 0;
  if (!exp || exp < Date.now()) return fail(res, 401, '管理口令未验证或已过期，请重新输入');
  next();
}

function statsPayload() {
  const today = store.dateKey();
  const acc = srs.dailyAccuracy(state.events, today);
  const learnEvents = state.events.filter((e) => e.source === 'learn');
  const mastered = Object.values(state.progress.items).filter((x) => x.mastered).length;
  const sessions = srs.mergeSessions(state.sessions).reverse().slice(0, 60);
  const wrongWords = Object.entries(state.wrongbook.items)
    .map(([id, v]) => {
      const w = state.byId.get(id);
      return { wordId: id, word: w ? w.word : id, meaning: w ? w.meaning : '', unit: w ? w.unit : '', count: v.count || 0, lastWrongAt: v.lastWrongAt || '' };
    })
    .sort((a, b) => b.count - a.count);
  const days = [...new Set(learnEvents.map((e) => e.date).filter(Boolean))].sort();
  let streakDays = 0;
  let cursor = new Date();
  for (let i = 0; i < 400; i++) {
    if (days.includes(store.dateKey(cursor))) streakDays++;
    else if (i > 0) break;
    cursor.setDate(cursor.getDate() - 1);
  }
  return {
    today,
    dailyAccuracy: acc,
    totalAnswered: learnEvents.length,
    totalCorrect: learnEvents.filter((e) => e.correct).length,
    mastered, masteredRate: Math.round(mastered / 277 * 100),
    streakDays,
    sessions,
    wrongWords,
    exams: state.exams.slice().reverse(),
    config: state.config,
    schemaVersions: store.readSchemaVersions(),
    backupCount: fs.readdirSync(store.BACKUP_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).length,
  };
}

// ---------- 学生端接口 ----------

app.get('/api/bootstrap', (req, res) => {
  const t = todayQueue();
  const today = store.dateKey();
  const dow = new Date().getDay();
  const dayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const mastered = Object.values(state.progress.items).filter((x) => x.mastered).length;
  const acc = srs.dailyAccuracy(state.events, today);
  ok(res, {
    date: today, dayOfWeek: dow, dayLabel: dayNames[dow],
    isSaturday: dow === 6,
    config: {
      dailyNew: state.config.dailyNew, dailyReview: state.config.dailyReview,
      exam: state.config.exam, plan: state.config.plan,
      dailyMinutes: state.config.dailyMinutes, quiz: state.config.quiz,
      // v4：首页开关、错词本批量、联网开关（不下发任何密钥）
      wordbook: state.config.wordbook,
      wrongbook: state.config.wrongbook,
      network: { enabled: !!state.config.network.enabled, timeoutMs: state.config.network.timeoutMs },
    },
    scope: 'normal',
    counts: {
      customWords: (state.customWords.items || []).length,
      wrongbook: wrongbookWordObjects().length,
    },
    todayTask: {
      newCount: t.newCount, reviewCount: t.reviewCount, wrongCount: t.wrongCount,
      total: t.queue.length, done: Math.min(t.pos || 0, t.queue.length),
      completed: !!t.completed, reason: t.reason || '',
    },
    stamps: {
      todayCompleted: !!t.completed, mastered,
      masteredRate: Math.round(mastered / 277 * 100),
      weeklyBadge: mastered >= 46, streakDays: statsPayload().streakDays,
      dailyAccuracy: acc.accuracy,
    },
    examOpen: isExamOpen(state.config.exam.window),
    examWindow: state.config.exam.window,
    examActive: !!(state.activeExam && state.activeExam.exam),
    schemaVersions: store.readSchemaVersions(),
  });
});

app.get('/api/queue/today', (req, res) => {
  const mode = req.query.mode === 'wrong' ? 'wrong' : 'normal';
  let t;
  let queue;
  if (mode === 'wrong') {
    const today = store.dateKey();
    const wrongIds = [...new Set(state.events
      .filter((e) => e.date === today && e.source === 'learn' && !e.correct)
      .map((e) => e.wordId))].filter((id) => state.byId.has(id));
    queue = wrongIds.map((id, i) => ({
      wordId: id, phase: 'drill', qType: i % 2 === 0 ? 'en2zh' : 'zh2en',
      seed: srs.hash32(`${today}|drill|${id}|${i}`),
    }));
    t = { date: today, queue, pos: 0, completed: queue.length === 0, newCount: 0, reviewCount: 0, wrongCount: queue.length };
  } else {
    t = todayQueue(req.query.again === '1');
    queue = t.queue || [];
  }
  const cards = queue.map((item, i) => cardFor(item, i, queue.length)).filter(Boolean);
  ok(res, {
    date: t.date, mode, pos: Math.min(t.pos || 0, queue.length), completed: !!t.completed,
    total: cards.length, newCount: t.newCount, reviewCount: t.reviewCount,
    wrongCount: t.wrongCount, reason: t.reason || '', cards,
  });
});

app.post('/api/answer', (req, res) => {
  const b = req.body || {};
  const target = state.byId.get(b.wordId);
  if (!target) return fail(res, 400, '词条不存在');
  const q = srs.makeQuestion(target, state.words, b.qType === 'zh2en' ? 'zh2en' : 'en2zh', Number(b.seed) || 0);
  if (!q) return fail(res, 500, '题目重建失败');
  const chosenIndex = Number.isInteger(b.chosenIndex) ? b.chosenIndex : -1;
  const correct = chosenIndex === q.correctIndex;
  const today = store.dateKey();
  const isFirst = !state.events.some((e) => e.date === today && e.source === 'learn' && e.wordId === b.wordId && e.qType === q.qType);
  logEvent({
    ts: store.nowIso(), date: today, sessionId: String(b.sessionId || ''),
    wordId: b.wordId, qType: q.qType, chosen: q.options[chosenIndex] || String(b.chosen || ''),
    correct, ms: Number(b.ms) || 0, source: 'learn', isFirst,
  });
  const st = srs.applyAnswer({ progress: state.progress, wrongbook: state.wrongbook, wordId: b.wordId, correct, today });
  saveProgress();
  saveWrongbook();

  let pos = 0; let total = 0; let completed = false;
  if (!b.drill) {
    const t = todayQueue();
    const idx = (t.queue || []).findIndex((x) => x.wordId === b.wordId && x.seed === Number(b.seed));
    if (idx >= 0 && idx >= (t.pos || 0)) t.pos = idx + 1;
    if (t.pos >= (t.queue || []).length) { t.completed = true; }
    pos = t.pos; total = (t.queue || []).length; completed = !!t.completed;
    saveProgress();
  }
  ok(res, {
    correct, correctText: q.correctText, correctIndex: q.correctIndex,
    word: target.word, phon: target.phon, meaning: target.meaning,
    e1: target.e1, c1: target.c1, e2: target.e2, c2: target.c2,
    streak: st.streak, mastered: st.mastered, box: st.box,
    pos, total, completed,
  });
});

// ---------- v2 背词链路：卡片背诵 + 循环练习（旧接口保持原样） ----------

/** v3：本轮词数严格等于今日队列长度（由后台每日新词/复习数决定），不再按固定 20 补足。 */
function roundSize(t) {
  const q = (t && t.queue) || (state.progress.today && state.progress.today.queue) || [];
  return q.length;
}

/** 本轮词表严格等于今日队列；队列长度变化（后台调整任务量）时自动重建并同步页面。
 *  v4：words 由 scope 上下文提供（custom/wrongbook 会并入内置词作干扰项池）。 */
function ensureRound(t, ctx) {
  const words = (ctx && ctx.words) || state.words;
  const today = store.dateKey();
  const size = roundSize(t);
  const r = t.round;
  if (r && r.date === today && r.size === size && Array.isArray(r.words)) return r;
  t.round = srs.buildRoundWords({
    words, queue: t.queue || [], progress: state.progress,
    today, size, round: (r && r.round) || 1,
  });
  t.cardPos = Math.min(t.cardPos || 0, Math.max(0, t.round.words.length - 1));
  saveProgress();
  return t.round;
}

/** v4：为旧练习卷补 qid / attempt / retryOf，只增不删，保证用户进行中的练习可续答。 */
function ensureQids(quiz) {
  let changed = false;
  (quiz.questions || []).forEach((q) => {
    if (q.attempt === undefined) { q.attempt = 0; changed = true; }
    if (!q.qid) { q.qid = srs.questionQid(q, q.attempt || 0); changed = true; }
    if (q.retryOf === undefined) { q.retryOf = null; changed = true; }
    if (quiz.retryAdded === undefined) { quiz.retryAdded = 0; changed = true; }
  });
  return changed;
}

/** 练习卷：题目（含答案）只落盘在会话快照的 quiz，前端只取脱敏后的题目。
 *  v3：按后台各题型题数生成；配置变化（signature）时自动重建。
 *  v4：normal 的 signature 保持原值不变（否则会重建用户进行中的练习卷）；
 *      其它 scope 加后缀，避免切换作用域后复用旧卷。 */
function ensureQuiz(t, round, ctx) {
  const words = (ctx && ctx.words) || state.words;
  const scope = (ctx && ctx.scope) || 'normal';
  const today = store.dateKey();
  const q = t.quiz;
  const counts = (state.config.quiz && state.config.quiz.typeCounts) || {};
  const baseSig = srs.QUIZ_TYPES.map((k) => Number(counts[k]) || 0).join(',');
  const signature = scope === 'normal' ? baseSig : baseSig + '|' + scope;
  if (q && q.date === today && q.round === round.round && q.signature === signature && Array.isArray(q.questions)) {
    if (ensureQids(q)) {
      t.quizTotal = q.questions.length;
      saveProgress();
    }
    return q;
  }
  const questions = srs.buildQuizPaper({
    words, roundWords: round.words, today, round: round.round, typeCounts: counts,
  });
  questions.forEach((qq) => {
    qq.attempt = 0; qq.retryOf = null; qq.drill = false;
    qq.qid = srs.questionQid(qq, 0);
  });
  t.quiz = { date: today, round: round.round, signature, questions, answers: {}, drillAdded: 0, retryAdded: 0 };
  t.quizTotal = questions.length;
  t.quizPos = 0;
  saveProgress();
  return t.quiz;
}

function markCardSeen(t, i) {
  if (!Array.isArray(t.cardSeen)) t.cardSeen = [];
  if (t.cardSeen.indexOf(i) < 0) t.cardSeen.push(i);
  saveProgress();
}

function quizStats(t) {
  const quiz = t.quiz || { questions: [], answers: {} };
  const answers = quiz.answers || {};
  const total = (quiz.questions || []).length;
  let answered = 0; let correct = 0;
  Object.keys(answers).forEach((k) => {
    const a = answers[k];
    if (!a) return;
    answered++;
    if (a.correct) correct++;
  });
  return { total, answered, correct, accuracy: answered ? Math.round(correct / answered * 100) : 0 };
}

function quizWrongWords(t) {
  const quiz = t.quiz || { questions: [], answers: {} };
  const map = new Map();
  Object.keys(quiz.answers || {}).forEach((k) => {
    const a = quiz.answers[k];
    if (!a || a.correct) return;
    const q = quiz.questions[Number(k)];
    if (!q || map.has(q.wordId)) return;
    map.set(q.wordId, {
      wordId: q.wordId, word: q.word, meaning: q.meaning, qType: q.qType,
      chosen: a.chosen || q.options[a.chosenIndex] || '', correct: q.correctText,
    });
  });
  return [...map.values()];
}

/** 首屏与刷新续接：卡片期只给正面（无词义/例句），练习期只给概况。
 *  v4：按 scope 取会话快照；normal 完全沿用 progress.today，零回归。 */
app.get('/api/learn/session', (req, res) => {
  const ctx = resolveScope(req);
  const t = ctx.t;
  store.ensureTodayV2(t);
  const today = store.dateKey();
  const round = ensureRound(t, ctx);
  const cards = round ? round.words.map((item, i) => {
    const w = ctx.byId.get(item.wordId);
    return w ? { index: i, wordId: w.id, word: w.word, phon: w.phon, phase: item.phase } : null;
  }).filter(Boolean) : [];
  // rest 仅作「本轮确实无词可背」的通用兜底；周末照常背词，不再强制休息
  const rest = cards.length === 0;
  const st = quizStats(t);
  const payload = {
    date: today, requestedDate: String(req.query.date || ''),
    scope: ctx.scope,
    rest, stage: rest ? 'rest' : (t.stage || 'card'),
    wordsPerRound: cards.length, total: cards.length,
    cardPos: Math.min(t.cardPos || 0, Math.max(0, cards.length - 1)),
    cardSeen: (t.cardSeen || []).slice(), cards,
    quiz: { pos: Math.min(t.quizPos || 0, st.total), total: st.total, answered: st.answered, correct: st.correct, accuracy: st.accuracy },
    completed: !!t.completed,
  };
  // 已完成时刷新仍可拿回结算数据，无需重复写 events
  if ((t.stage || 'card') === 'done') {
    const wrong = quizWrongWords(t);
    payload.summary = {
      stage: 'done', score: st.accuracy, accuracy: st.accuracy,
      answered: st.answered, correct: st.correct, total: st.total,
      wrongWords: wrong, drillAvailable: wrong.length > 0,
    };
  }
  ok(res, payload);
});

/** 卡片推进：翻面按需取背面；只推进卡片，不改记忆盒、不写 events。 */
app.post('/api/learn/card', (req, res) => {
  const b = req.body || {};
  const ctx = resolveScope(req);
  const t = ctx.t;
  store.ensureTodayV2(t);
  const round = ensureRound(t, ctx);
  const size = round.words.length;
  const action = String(b.action || '');
  const base = { stage: t.stage || 'card', cardPos: Math.min(t.cardPos || 0, Math.max(0, size - 1)), total: size };
  if ((t.stage || 'card') !== 'card') return ok(res, Object.assign(base, { ignored: true }));

  if (action === 'flip') {
    const cur = round.words[base.cardPos];
    const w = ctx.byId.get(b.wordId);
    if (!w || !cur || cur.wordId !== b.wordId) return fail(res, 400, '卡片编号不匹配');
    markCardSeen(t, base.cardPos);
    return ok(res, Object.assign(base, {
      back: { wordId: w.id, meaning: w.meaning, unit: w.unit, e1: w.e1, c1: w.c1, e2: w.e2, c2: w.c2 },
    }));
  }
  if (action === 'next') {
    // 已在最后一张时不再前进，也不把当前张标记为「已看过」
    if (base.cardPos < size - 1) {
      markCardSeen(t, base.cardPos);
      t.cardPos = base.cardPos + 1;
      saveProgress();
    }
    return ok(res, Object.assign(base, { cardPos: t.cardPos }));
  }
  if (action === 'prev') {
    t.cardPos = Math.max(0, base.cardPos - 1);
    saveProgress();
    return ok(res, Object.assign(base, { cardPos: t.cardPos }));
  }
  if (action === 'enterQuiz') {
    if (base.cardPos < size - 1) return fail(res, 400, '请先看完全部卡片');
    markCardSeen(t, size - 1);
    const quiz = ensureQuiz(t, round, ctx);
    t.stage = 'quiz';
    t.quizPos = 0;
    t.quizTotal = quiz.questions.length;
    saveProgress();
    return ok(res, Object.assign(base, { stage: 'quiz', quizTotal: quiz.questions.length }));
  }
  if (action === 'view' || action === 'heartbeat') return ok(res, base);
  return fail(res, 400, '未知的卡片操作');
});

/** 阶段 B 取题：题目列表脱敏，绝不含 correctIndex / correctText / 解析。
 *  v4：附带 qid / attempt / drill 与 answerDetails（供 R4 只读回看）。 */
app.get('/api/learn/quiz', (req, res) => {
  const ctx = resolveScope(req);
  const t = ctx.t;
  store.ensureTodayV2(t);
  if ((t.stage || 'card') !== 'quiz') return fail(res, 409, '当前不在练习阶段');
  const round = ensureRound(t, ctx);
  const quiz = ensureQuiz(t, round, ctx);
  const questions = quiz.questions.map((q, i) => srs.publicQuizQuestion(q, i, quiz.questions.length));
  const st = quizStats(t);
  const answeredMap = {};
  const answerDetails = {};
  Object.keys(quiz.answers || {}).forEach((k) => {
    const a = quiz.answers[k];
    answeredMap[k] = a.chosenIndex;
    answerDetails[k] = { chosenIndex: a.chosenIndex, chosen: a.chosen || '', correct: !!a.correct };
  });
  ok(res, {
    stage: 'quiz', scope: ctx.scope,
    pos: Math.min(t.quizPos || 0, questions.length), total: questions.length,
    questions, answeredMap, answerDetails,
    answered: st.answered, correct: st.correct, accuracy: st.accuracy,
  });
});

/** 判分：即时返回正误与解析；写 events、更新记忆盒与错词本；重复提交幂等。
 *  v4 R1：答错后间隔 retryGap 题插入一道「换题型」重出题，直到答对或达上限；
 *         重出题继承 drill=true / isFirst=false，错误次数累加但不污染当日正确率。
 *  v4 scope：custom / wrongbook 用独立会话与独立事件来源，统计口径零污染。 */
app.post('/api/learn/quiz/answer', (req, res) => {
  const b = req.body || {};
  const ctx = resolveScope(req);
  const t = ctx.t;
  store.ensureTodayV2(t);
  if ((t.stage || 'card') !== 'quiz') return fail(res, 409, '当前不在练习阶段');
  const round = ensureRound(t, ctx);
  const quiz = ensureQuiz(t, round, ctx);
  // 幂等：断网重试时同一题重复提交，不重复写 events、不重复推进题号。
  const matchIdx = quiz.questions.findIndex((x) =>
    x.wordId === b.wordId && x.qType === b.qType && Number(b.seed) === x.seed);
  if (matchIdx >= 0 && quiz.answers[matchIdx]) {
    const st0 = quizStats(t);
    const qq = quiz.questions[matchIdx];
    return ok(res, {
      correct: quiz.answers[matchIdx].correct,
      correctIndex: qq.correctIndex, correctText: qq.correctText, explain: qq.explain,
      qType: qq.qType, already: true,
      pos: t.quizPos || 0, total: quiz.questions.length,
      answered: st0.answered, correctCount: st0.correct, accuracy: st0.accuracy,
      done: (t.quizPos || 0) >= quiz.questions.length, stage: t.stage,
    });
  }
  const cur = Math.min(t.quizPos || 0, quiz.questions.length - 1);
  const q = quiz.questions[cur];
  if (!q) return fail(res, 409, '练习已全部完成，请结算');
  if (b.wordId && b.wordId !== q.wordId) return fail(res, 400, '题目编号不匹配');
  if (b.qType && b.qType !== q.qType) return fail(res, 400, '题型不匹配');
  if (b.seed && Number(b.seed) !== q.seed) return fail(res, 400, '题目种子不匹配');
  // v3 输入题（zh_to_en_write）：手动填写英文，忽略大小写与符号；无选项、不校验 chosenIndex。
  const isInput = q.qType === 'zh_to_en_write' || !!q.input;
  const typed = String(b.typed === undefined ? '' : b.typed).slice(0, 120);
  let chosenIndex = Number.isInteger(b.chosenIndex) ? b.chosenIndex : -1;
  if (!isInput && (chosenIndex < 0 || chosenIndex >= 4)) return fail(res, 400, '选项序号越界');
  if (isInput) chosenIndex = -1;
  const typedNorm = srs.normalizeEnglish(typed);
  let correct = isInput
    ? (!!typedNorm && typedNorm === srs.normalizeEnglish(q.correctText))
    : chosenIndex === q.correctIndex;
  if (quiz.answers[cur]) {
    correct = quiz.answers[cur].correct;
    const st0 = quizStats(t);
    return ok(res, {
      correct, correctIndex: q.correctIndex, correctText: q.correctText, explain: q.explain,
      qType: q.qType, already: true, isInput,
      pos: t.quizPos || 0, total: quiz.questions.length,
      answered: st0.answered, correctCount: st0.correct, accuracy: st0.accuracy,
      done: (t.quizPos || 0) >= quiz.questions.length, stage: t.stage,
    });
  }
  const today = store.dateKey();
  const isDrill = !!q.drill;
  const isScoped = ctx.scope !== 'normal';
  const isFirst = (isDrill || isScoped) ? false : !state.events.some((e) =>
    e.date === today && e.source === 'learn' && e.wordId === q.wordId && e.qType === q.qType);
  const chosen = isInput ? typed : (q.options[chosenIndex] || '');
  const ev = {
    ts: store.nowIso(), date: today, sessionId: String(b.sessionId || ''),
    stage: isDrill ? 'drill' : 'quiz',
    wordId: q.wordId, qType: q.qType,
    chosen, correct,
    ms: Number(b.ms) || 0,
    source: isScoped ? ('scope:' + ctx.scope) : 'learn',
    isFirst,
  };
  // normal 事件结构保持与 v3 完全一致（零回归）；仅 scope 会话附加标记。
  if (isScoped) ev.scope = ctx.scope;
  logEvent(ev);
  // custom 词库外词条使用独立记忆盒 / 错词容器，绝不污染 277 词掌握率与今日正确率。
  const progressForAnswer = ctx.scope === 'custom'
    ? { items: (ctx.session.items = ctx.session.items || {}) } : state.progress;
  const wrongbookForAnswer = ctx.scope === 'custom'
    ? { items: (ctx.session.wrongItems = ctx.session.wrongItems || {}) } : state.wrongbook;
  const st = srs.applyAnswer({
    progress: progressForAnswer, wrongbook: wrongbookForAnswer,
    wordId: q.wordId, correct, today, qType: q.qType,
  });
  quiz.answers[cur] = { chosenIndex, chosen, correct, at: store.nowIso() };
  t.quizPos = cur + 1;

  // ---------- R1：答错 → 间隔 retryGap 题重出（换题型）→ 直到答对 / 达上限 ----------
  let inserted = null;
  if (!correct) {
    const cfg = state.config.quiz || {};
    const gap = srs.clamp(cfg.retryGap, 2, 3, 2);
    const maxRetry = srs.clamp(cfg.maxRetry, 1, 10, 3);
    const maxTotal = srs.clamp(cfg.maxRetryTotal, 5, 60, 30);
    const retryOfWord = quiz.questions.filter((x) => x.wordId === q.wordId && Number(x.attempt) > 0).length;
    const totalAdded = Number(quiz.retryAdded) || 0;
    const target = ctx.byId.get(q.wordId);
    if (target && retryOfWord < maxRetry && totalAdded < maxTotal) {
      const rq = srs.buildRetryQuestion({
        target, words: ctx.words, prevType: q.qType, today,
        round: round.round, attempt: retryOfWord + 1, salt: '|' + cur,
      });
      if (rq) {
        rq.attempt = retryOfWord + 1;
        rq.retryOf = q.qid || srs.questionQid(q, 0);
        rq.drill = true;
        rq.qid = srs.questionQid(rq, rq.attempt);
        // 插入点恒在「下一待答题」之后，已答项下标不变；函数内仍做通用右移兜底。
        const insertAt = Math.min(t.quizPos + gap, quiz.questions.length);
        srs.insertRetryQuestion(quiz, insertAt, rq);
        quiz.retryAdded = totalAdded + 1;
        t.quizTotal = quiz.questions.length;
        inserted = srs.publicQuizQuestion(rq, insertAt, quiz.questions.length);
      }
    }
  }

  saveProgress();
  saveWrongbook();
  const qs = quizStats(t);
  ok(res, {
    correct, correctIndex: q.correctIndex, correctText: q.correctText,
    explain: q.explain, qType: q.qType, already: false, isInput,
    streak: st.streak, mastered: st.mastered, box: st.box,
    pos: t.quizPos, total: quiz.questions.length,
    answered: qs.answered, correctCount: qs.correct, accuracy: qs.accuracy,
    done: t.quizPos >= quiz.questions.length, stage: t.stage,
    inserted, scope: ctx.scope,
  });
});

/** 结算与「再练本轮错词」：结算写 events 与 completed；补题最多 10 题且不跨轮。
 *  v4：按 scope 结算；错词本独立背诵完成后给本轮词打标 memorizedAt（仅打标、不移除）。 */
app.post('/api/learn/quiz/finish', (req, res) => {
  const b = req.body || {};
  const ctx = resolveScope(req);
  const t = ctx.t;
  store.ensureTodayV2(t);
  const round = ensureRound(t, ctx);
  const quiz = ensureQuiz(t, round, ctx);
  const wrongWords = quizWrongWords(t);
  if (b.reDrill === true) {
    if (!wrongWords.length) return fail(res, 400, '本轮没有错词，无需再练');
    const extra = srs.appendDrillQuestions({
      words: ctx.words, wrongIds: wrongWords.map((x) => x.wordId),
      today: store.dateKey(), round: round.round, maxExtra: 10, offset: quiz.questions.length,
    });
    if (!extra.length) return fail(res, 400, '无法生成补题');
    extra.forEach((q) => {
      q.drill = true; q.attempt = 0; q.retryOf = null;
      q.qid = srs.questionQid(q, 0);
    });
    quiz.questions.push(...extra);
    quiz.drillAdded = (quiz.drillAdded || 0) + extra.length;
    t.quizTotal = quiz.questions.length;
    t.quizPos = quiz.questions.length - extra.length;
    t.stage = 'quiz';
    t.completed = false;
    saveProgress();
    store.logLine('INFO', `再练本轮错词：补 ${extra.length} 题`);
    return ok(res, { stage: 'quiz', pos: t.quizPos, total: quiz.questions.length, added: extra.length });
  }
  const qs = quizStats(t);
  t.stage = 'done';
  t.completed = true;
  t.pos = (t.queue || []).length;
  if (ctx.scope === 'wrongbook' && round) {
    (round.words || []).forEach((item) => {
      const wi = state.wrongbook.items[item.wordId];
      if (wi && !wi.memorizedAt) wi.memorizedAt = store.nowIso();
    });
    saveWrongbook();
  }
  saveProgress();
  logEvent({
    ts: store.nowIso(), date: store.dateKey(), sessionId: String(b.sessionId || ''),
    stage: 'done', source: ctx.scope === 'normal' ? 'learn_done' : ('scope:' + ctx.scope + '_done'),
    wordId: '', qType: '', chosen: '', correct: true,
    ms: 0, isFirst: false, round: round.round,
    answered: qs.answered, correct: qs.correct, accuracy: qs.accuracy, total: qs.total,
  });
  store.logLine('INFO', `背词结算[${ctx.scope}]：${qs.correct}/${qs.answered}，正确率 ${qs.accuracy}%`);
  ok(res, {
    stage: 'done', score: qs.accuracy, accuracy: qs.accuracy,
    answered: qs.answered, correct: qs.correct, total: qs.total,
    wrongWords, drillAvailable: wrongWords.length > 0,
  });
});

app.post('/api/session/open', (req, res) => {
  const sid = String((req.body && req.body.sessionId) || '').slice(0, 80);
  if (!sid) return fail(res, 400, '缺少 sessionId');
  const exists = state.sessions.some((s) => s.sessionId === sid && s.type === 'open');
  if (!exists) logSession({ type: 'open', sessionId: sid, enterAt: store.nowIso() });
  heartbeats.set(sid, Date.now());
  ok(res, { sessionId: sid, reopened: exists });
});

app.post('/api/session/heartbeat', (req, res) => {
  const sid = String((req.body && req.body.sessionId) || '').slice(0, 80);
  if (!sid) return fail(res, 400, '缺少 sessionId');
  heartbeats.set(sid, Date.now());
  logSession({ type: 'heartbeat', sessionId: sid, at: store.nowIso() });
  ok(res, { sessionId: sid });
});

app.post('/api/session/close', (req, res) => {
  const sid = String((req.body && req.body.sessionId) || '').slice(0, 80);
  if (!sid) return fail(res, 400, '缺少 sessionId');
  const open = state.sessions.find((s) => s.sessionId === sid && s.type === 'open');
  if (!open) return ok(res, { sessionId: sid, closed: false });
  if (state.sessions.some((s) => s.sessionId === sid && s.type === 'close')) {
    return ok(res, { sessionId: sid, closed: true, already: true });
  }
  const enter = Date.parse(open.enterAt);
  const durationSec = Math.max(0, Math.min(7200, Math.round((Date.now() - enter) / 1000)));
  logSession({ type: 'close', sessionId: sid, exitAt: store.nowIso(), durationSec });
  heartbeats.delete(sid);
  ok(res, { sessionId: sid, closed: true, durationSec });
});

app.post('/api/exam/start', (req, res) => {
  expireExamIfNeeded();
  if (!isExamOpen(state.config.exam.window)) {
    return fail(res, 403, `考试未在开放时段内（${state.config.exam.window}）`);
  }
  const active = state.activeExam && state.activeExam.exam;
  const exam = active || newExam();
  ok(res, publicExam(exam));
});

app.get('/api/exam/status', (req, res) => {
  const auto = expireExamIfNeeded();
  const active = state.activeExam && state.activeExam.exam;
  if (!active) return ok(res, { active: false, autoSubmitted: !!auto, examId: auto ? auto.examId : null });
  ok(res, Object.assign({ active: true }, publicExam(active)));
});

app.post('/api/exam/answer', (req, res) => {
  const auto = expireExamIfNeeded();
  if (auto) return ok(res, { active: false, autoSubmitted: true, examId: auto.examId });
  const exam = state.activeExam && state.activeExam.exam;
  if (!exam) return fail(res, 409, '没有进行中的考试');
  const b = req.body || {};
  if (String(b.examId) !== exam.examId) return fail(res, 400, '考试编号不匹配');
  const i = Number(b.index);
  if (!Number.isInteger(i) || i < 0 || i >= exam.questions.length) return fail(res, 400, '题号越界');
  const v = Number(b.chosenIndex);
  exam.answers[i] = Number.isInteger(v) && v >= 0 && v < 4 ? v : -1;
  saveActiveExam();
  ok(res, { saved: true });
});

app.post('/api/exam/submit', (req, res) => {
  const exam = state.activeExam && state.activeExam.exam;
  if (!exam) return fail(res, 409, '没有进行中的考试');
  const b = req.body || {};
  if (String(b.examId) !== exam.examId) return fail(res, 400, '考试编号不匹配');
  const answers = Object.assign({}, exam.answers, b.answers || {});
  const record = finalizeExam(answers, b.switchCount || 0, false);
  ok(res, { examId: record.examId, record });
});

app.get('/api/exam/result', (req, res) => {
  const id = String(req.query.examId || '');
  const record = id ? state.exams.find((e) => e.examId === id) : state.exams[state.exams.length - 1];
  if (!record) return fail(res, 404, '未找到考试记录');
  ok(res, { record });
});

// ---------- 管理端接口 ----------

app.post('/api/admin/auth', (req, res) => {
  if (Date.now() < authState.lockedUntil) {
    return fail(res, 429, `口令已锁定，请 ${Math.ceil((authState.lockedUntil - Date.now()) / 1000)} 秒后再试`);
  }
  const pass = String((req.body && req.body.passcode) || '');
  if (pass === String(state.config.admin.passcode)) {
    authState.fails = 0;
    const token = crypto.randomBytes(24).toString('hex');
    adminTokens.set(token, Date.now() + 2 * 3600 * 1000);
    store.logLine('INFO', '管理口令验证成功');
    return ok(res, { token });
  }
  authState.fails += 1;
  const left = 3 - authState.fails;
  if (left <= 0) {
    authState.lockedUntil = Date.now() + 60000;
    authState.fails = 0;
    store.logLine('WARN', '管理口令连续错误 3 次，锁定 60 秒');
    return fail(res, 429, '连续输错 3 次，已锁定 60 秒');
  }
  return fail(res, 401, `口令错误，还可尝试 ${left} 次`);
});

app.get('/api/admin/config', requireAdmin, (req, res) => ok(res, { config: state.config }));

app.get('/api/admin/stats', requireAdmin, (req, res) => ok(res, statsPayload()));

app.get('/api/admin/wrongwords', requireAdmin, (req, res) => {
  const threshold = srs.clamp(state.config.wrongbook && state.config.wrongbook.threshold, 1, 99, 2);
  const rows = Object.entries(state.wrongbook.items).map(([id, v]) => {
    const w = state.byId.get(id);
    return {
      wordId: id, word: w ? w.word : id, meaning: w ? w.meaning : '', unit: w ? w.unit : '',
      count: v.count || 0, lastWrongAt: v.lastWrongAt || '',
      memorizedAt: v.memorizedAt || '', qTypes: Array.isArray(v.qTypes) ? v.qTypes : [],
      inBook: (v.count || 0) >= threshold,
    };
  }).sort((a, b) => b.count - a.count);
  ok(res, { rows, total: rows.length, threshold });
});

app.get('/api/admin/exams', requireAdmin, (req, res) => {
  const date = String(req.query.date || '');
  const rows = state.exams.filter((e) => !date || String(e.startedAt).slice(0, 10) === date).slice().reverse();
  ok(res, { rows, total: rows.length });
});

app.post('/api/admin/config', requireAdmin, (req, res) => {
  const b = req.body || {};
  const c = store.clone(state.config);
  // v3：每日新词数 / 复习数均可从 0 开始
  c.dailyNew = srs.clamp(b.dailyNew, 0, 20, c.dailyNew);
  c.dailyReview = srs.clamp(b.dailyReview, 0, 30, c.dailyReview);
  c.exam.window = String(b.window || c.exam.window).slice(0, 60) || c.exam.window;
  c.exam.durationMin = srs.clamp(b.durationMin, 5, 40, c.exam.durationMin);
  c.exam.questionCount = srs.clamp(b.questionCount, 10, 60, c.exam.questionCount);
  c.exam.scope = b.scope === 'all' ? 'all' : 'week';
  const r = b.typeRatio || c.exam.typeRatio;
  const ratio = {
    en2zh: Math.max(0, Number(r.en2zh) || 0),
    zh2en: Math.max(0, Number(r.zh2en) || 0),
    cloze: Math.max(0, Number(r.cloze) || 0),
  };
  if (ratio.en2zh + ratio.zh2en + ratio.cloze <= 0) return fail(res, 400, '题型占比之和必须大于 0');
  c.exam.typeRatio = ratio;
  // v3：阶段 B 各题型题数；四项全 0 = 自动（每词 1 题、四型轮转）
  const srcCounts = (b.quiz && b.quiz.typeCounts) ? b.quiz.typeCounts : ((c.quiz && c.quiz.typeCounts) || {});
  const counts = {};
  let quizTotal = 0;
  for (const t of srs.QUIZ_TYPES) {
    const v = Number(srcCounts[t]);
    const prev = Number(((c.quiz && c.quiz.typeCounts) || {})[t]) || 0;
    counts[t] = Number.isFinite(v) ? Math.max(0, Math.min(60, Math.round(v))) : prev;
    quizTotal += counts[t];
  }
  if (quizTotal > 120) return fail(res, 400, '阶段 B 各题型题数之和不能超过 120');
  // v4：保留 quiz 下的 retryGap / maxRetry / maxRetryTotal，只覆盖 typeCounts
  c.quiz.typeCounts = counts;
  c.quiz.retryGap = srs.clamp(b.retryGap, 2, 3, c.quiz.retryGap);
  c.quiz.maxRetry = srs.clamp(b.maxRetry, 1, 10, c.quiz.maxRetry);
  c.quiz.maxRetryTotal = srs.clamp(b.maxRetryTotal, 5, 60, c.quiz.maxRetryTotal);
  c.wrongbook.batchSize = srs.clamp(b.batchSize, 0, 30, c.wrongbook.batchSize);
  c.wrongbook.threshold = srs.clamp(b.wrongbookThreshold, 1, 99, c.wrongbook.threshold);
  c.wordbook.useCustom = b.useCustom === undefined ? c.wordbook.useCustom : !!b.useCustom;
  if (b.networkEnabled !== undefined) c.network.enabled = !!b.networkEnabled;
  c.network.timeoutMs = srs.clamp(b.networkTimeoutMs, 1000, 30000, c.network.timeoutMs);
  if (b.plan && b.plan.startDate) c.plan.startDate = String(b.plan.startDate).slice(0, 10);
  c.plan.weeks = srs.clamp(b.weeks, 1, 52, c.plan.weeks);
  state.config = c;
  store.atomicWriteJSON(N.config, c);
  // 参数联动：任务量 / 阈值变化后重建队列与作用域会话，学生端刷新即变
  state.progress.today = null;
  state.progress.customSession = null;
  state.progress.wrongbookSession = null;
  saveProgress();
  store.logLine('INFO', `配置更新：新词 ${c.dailyNew}，复习 ${c.dailyReview}，阶段B题型 ${JSON.stringify(counts)}，重出间隔 ${c.quiz.retryGap}/上限 ${c.quiz.maxRetry}，错词批量 ${c.wrongbook.batchSize}，考试题量 ${c.exam.questionCount}`);
  ok(res, { config: c });
});

app.post('/api/admin/export', requireAdmin, (req, res) => {
  const stamp = store.timeKey();
  const files = [];
  const events = state.events.filter((e) => e.source === 'learn');
  const byDate = new Map();
  for (const e of events) {
    const d = e.date || String(e.ts).slice(0, 10);
    const row = byDate.get(d) || { answered: 0, correct: 0 };
    row.answered++; if (e.correct) row.correct++;
    byDate.set(d, row);
  }
  const learnedRows = [...byDate.entries()].sort().map(([d, v]) => [
    d, '', '', '', '', v.answered, v.correct,
    v.answered ? Math.round(v.correct / v.answered * 100) : 0,
    Object.values(state.progress.items).filter((x) => x.mastered).length,
  ]);
  files.push(path.basename(store.exportCSV(`学习记录_${stamp}.csv`,
    ['日期', '会话编号', '进入时间', '退出时间', '时长(秒)', '作答题数', '正确题数', '正确率(%)', '已掌握词数'], learnedRows)));

  const examRows = state.exams.map((e) => [
    e.examId, e.startedAt, e.endedAt, e.durationSec, e.questionCount,
    e.correctCount, e.score, e.accuracy, e.switchCount || 0,
  ]);
  files.push(path.basename(store.exportCSV(`考试记录_${stamp}.csv`,
    ['考试编号', '开始时间', '结束时间', '用时(秒)', '题量', '正确题数', '得分', '正确率(%)', '切屏次数'], examRows)));

  const wrongRows = Object.entries(state.wrongbook.items).map(([id, v]) => {
    const w = state.byId.get(id);
    return [w ? w.word : id, w ? w.meaning : '', w ? w.unit : '', v.count || 0, v.lastWrongAt || ''];
  }).sort((a, b) => b[3] - a[3]);
  files.push(path.basename(store.exportCSV(`错词明细_${stamp}.csv`,
    ['单词', '词义', '所属单元', '错误次数', '最近错误时间'], wrongRows)));
  ok(res, { files, dir: store.EXPORT_DIR });
});

app.post('/api/admin/reset', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.confirm !== true) return fail(res, 400, '需要二次确认');
  if (b.scope !== 'progress') {
    return fail(res, 400, '按数据规则，sessions/events/exams 原始日志只追加、不可清空；仅支持清空学习进度');
  }
  store.backupAll('before-reset');
  state.progress = store.clone(store.DEFAULT_PROGRESS);
  state.wrongbook = store.clone(store.DEFAULT_WRONGBOOK);
  saveProgress();
  saveWrongbook();
  store.logLine('WARN', '管理端清空了学习进度（已先备份，原始日志保留）');
  ok(res, { reset: 'progress' });
});

// ---------- v4 新增接口：单词本 / 自定义词 / 错词本 / Word 导出 / 发音复核 ----------

const QTYPE_NAMES = {
  en2zh: '英译中', zh2en: '中译英', cloze: '选词填空',
  word_to_zh: '看词选义', zh_to_word: '看义选词', sentence_fill: '句中选择',
  word_blank: '拼写补全', zh_to_en_write: '中译英填写',
};
function fmtIso(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function normalizeWordKey(w) {
  return dict.normalizeSpeechText(String(w || ''), 'word').toLowerCase().replace(/[^a-z0-9'\- ]/g, '').trim();
}
/** 与 277 内置词 + 已有自定义词比对，忽略大小写与多写法。 */
function findDuplicate(word) {
  const key = normalizeWordKey(word);
  if (!key) return null;
  for (const w of state.words) if (normalizeWordKey(w.word) === key) return '内置词库：' + w.word;
  for (const w of (state.customWords.items || [])) if (normalizeWordKey(w.word) === key) return '自定义词本：' + w.word;
  return null;
}
function nextCustomId() {
  let max = 0;
  for (const w of (state.customWords.items || [])) {
    const m = /^C(\d+)$/.exec(w.id || '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return 'C' + String(max + 1).padStart(4, '0');
}
function wrongbookRows() {
  const threshold = srs.clamp(state.config.wrongbook && state.config.wrongbook.threshold, 1, 99, 2);
  return Object.entries(state.wrongbook.items)
    .filter(([id, v]) => (v.count || 0) >= threshold && state.byId.has(id))
    .sort((a, b) => (b[1].count || 0) - (a[1].count || 0))
    .map(([id, v]) => ({ id, v, w: state.byId.get(id) }));
}

/** 单词本：① 已掌握（mastered === true）② 自定义词汇。 */
app.get('/api/wordbook', (req, res) => {
  const masteredIds = Object.keys(state.progress.items)
    .filter((id) => state.progress.items[id].mastered && state.byId.has(id))
    .sort((a, b) => state.byId.get(a).seq - state.byId.get(b).seq);
  const mastered = masteredIds.map((id) => {
    const w = state.byId.get(id);
    return { id, word: w.word, phon: w.phon, meaning: w.meaning, unit: w.unit, e1: w.e1, c1: w.c1, e2: w.e2, c2: w.c2 };
  });
  const custom = (state.customWords.items || []).slice();
  ok(res, {
    mastered, custom,
    counts: { mastered: mastered.length, custom: custom.length },
    networkEnabled: !!state.config.network.enabled,
  });
});

/** 查词预览：本地 ECDICT（离线）→ 联网补例句/英音 → 家长可编辑确认，绝不静默写库。 */
app.post('/api/wordbook/lookup', async (req, res) => {
  try {
    const b = req.body || {};
    const word = dict.normalizeSpeechText(String(b.word || '').trim(), 'word');
    if (!word || !/^[A-Za-z][A-Za-z'\- ]*$/.test(word)) return fail(res, 400, '请输入有效的英文单词');
    const dup = findDuplicate(word);
    if (dup) return ok(res, { duplicate: true, reason: dup, preview: null });
    const preview = await dict.lookup(word, state.config.network);
    ok(res, { duplicate: false, preview });
  } catch (err) {
    store.logLine('WARN', '查词失败：' + err.message);
    return fail(res, 500, '查词失败：' + err.message);
  }
});

/**
 * v5：查到即联网自动填充并入库（单词 / 短语均支持，零人工填写）。
 * 命中：中文释义、例句、例句中文、音标、英音缓存由服务端一次性填好后直接落库；
 * 未命中：返回 found=false +「未找到对应词汇」，不写库，由前端留空等待用户手填。
 * 旧 /api/wordbook/lookup（可编辑预览）与 /api/wordbook/add（手填入库）语义不变。
 */
app.post('/api/wordbook/auto-add', async (req, res) => {
  try {
    const b = req.body || {};
    const word = dict.cleanTerm(b.word);
    if (!word || !/^[A-Za-z][A-Za-z'\- ]*$/.test(word)) return fail(res, 400, '请输入有效的英文单词或短语');
    const dup = findDuplicate(word);
    if (dup) return ok(res, { duplicate: true, found: false, reason: dup });
    const filled = await dict.autoFill(word, state.config.network);
    if (!filled.found) {
      return ok(res, {
        duplicate: false, found: false, message: '未找到对应词汇',
        word, reason: filled.reason || '',
        blank: {
          word, phon: '', meaning: '', e1: '', c1: '', e2: '', c2: '',
          audioFile: '', audioSource: '', audioLicense: '', source: 'manual',
        },
        networkEnabled: !!state.config.network.enabled,
      });
    }
    const clean = (s) => dict.normalizeSpeechText(String(s || '').slice(0, 300), 'sentence');
    const audioFile = /^uk-[a-z0-9]+\.mp3$/.test(String(filled.audioFile || '')) ? String(filled.audioFile) : '';
    const item = {
      id: nextCustomId(),
      seq: (state.customWords.items || []).length + 1,
      word, phon: String(filled.phon || '').trim().slice(0, 120),
      meaning: String(filled.meaning || '').trim().slice(0, 200),
      e1: clean(filled.e1), c1: String(filled.c1 || '').trim().slice(0, 200),
      e2: clean(filled.e2), c2: String(filled.c2 || '').trim().slice(0, 200),
      unit: 'CUSTOM', audioFile,
      audioSource: String(filled.audioSource || '').slice(0, 300),
      audioLicense: String(filled.audioLicense || '').slice(0, 200),
      source: String(filled.source || 'auto').slice(0, 40),
      createdAt: store.nowIso(),
    };
    state.customWords.items.push(item);
    saveCustomWords();
    state.progress.customSession = null; // 让 custom 会话按新词表重建
    saveProgress();
    store.logLine('INFO', `自定义词本自动添加 ${item.id} ${word}（来源 ${item.source}，释义 ${item.meaning}）`);
    ok(res, {
      duplicate: false, found: true, item, total: state.customWords.items.length,
      warnings: filled.warnings || [], networkEnabled: !!state.config.network.enabled,
    });
  } catch (err) {
    store.logLine('WARN', '自动查词失败：' + err.message);
    return fail(res, 500, '自动查词失败：' + err.message);
  }
});

/** 确认后入库 custom_words.json；词条绝不写进 words.json（277 硬校验不动）。 */
app.post('/api/wordbook/add', (req, res) => {
  const b = req.body || {};
  const word = dict.normalizeSpeechText(String(b.word || '').trim(), 'word');
  const meaning = String(b.meaning || '').trim().slice(0, 200);
  if (!word || !meaning) return fail(res, 400, '单词与中文释义为必填');
  if (!/^[A-Za-z][A-Za-z'\- ]*$/.test(word)) return fail(res, 400, '单词格式不正确');
  const dup = findDuplicate(word);
  if (dup) return fail(res, 409, '该词已存在：' + dup);
  const clean = (s) => dict.normalizeSpeechText(String(s || '').slice(0, 300), 'sentence');
  const audioFile = /^uk-[a-z0-9]+\.mp3$/.test(String(b.audioFile || '')) ? String(b.audioFile) : '';
  const item = {
    id: nextCustomId(),
    seq: (state.customWords.items || []).length + 1,
    word, phon: String(b.phon || '').trim().slice(0, 120), meaning,
    e1: clean(b.e1), c1: String(b.c1 || '').trim().slice(0, 200),
    e2: clean(b.e2), c2: String(b.c2 || '').trim().slice(0, 200),
    unit: 'CUSTOM', audioFile,
    audioSource: String(b.audioSource || '').slice(0, 300),
    audioLicense: String(b.audioLicense || '').slice(0, 200),
    source: String(b.source || 'manual').slice(0, 40),
    createdAt: store.nowIso(),
  };
  state.customWords.items.push(item);
  saveCustomWords();
  state.progress.customSession = null; // 让 custom 会话按新词表重建
  saveProgress();
  store.logLine('INFO', `自定义词本新增 ${item.id} ${word}（来源 ${item.source}，音频 ${item.audioFile || '无'}）`);
  ok(res, { item, total: state.customWords.items.length });
});

app.post('/api/wordbook/remove', (req, res) => {
  const id = String((req.body || {}).id || '');
  const idx = (state.customWords.items || []).findIndex((w) => w.id === id);
  if (idx < 0) return fail(res, 404, '未找到该自定义词');
  const removed = state.customWords.items.splice(idx, 1)[0];
  saveCustomWords();
  state.progress.customSession = null;
  saveProgress();
  ok(res, { removed: removed.word, total: state.customWords.items.length });
});

/** 错词本：仅收录 count >= threshold（默认 2，严格 >1），含已记忆打标与曾错题型。 */
app.get('/api/wrongbook', (req, res) => {
  const threshold = srs.clamp(state.config.wrongbook && state.config.wrongbook.threshold, 1, 99, 2);
  const rows = wrongbookRows().map(({ id, v, w }) => ({
    wordId: id, word: w.word, phon: w.phon, meaning: w.meaning, unit: w.unit,
    e1: w.e1, c1: w.c1, e2: w.e2, c2: w.c2,
    count: v.count || 0, lastWrongAt: v.lastWrongAt || '',
    memorizedAt: v.memorizedAt || '', qTypes: Array.isArray(v.qTypes) ? v.qTypes : [],
  }));
  ok(res, {
    rows, total: rows.length, threshold,
    batchSize: srs.clamp(state.config.wrongbook && state.config.wrongbook.batchSize, 0, 30, 10),
    memorized: rows.filter((r) => r.memorizedAt).length,
  });
});

/** 错词本独立背诵会话：start 重建快照 / memorize 打标（不移除）/ unmemorize 取消。 */
app.post('/api/wrongbook/session', (req, res) => {
  const b = req.body || {};
  const action = String(b.action || 'start');
  if (action === 'memorize' || action === 'unmemorize') {
    const id = String(b.wordId || '');
    const wi = state.wrongbook.items[id];
    if (!wi) return fail(res, 404, '未找到该错词');
    wi.memorizedAt = action === 'memorize' ? store.nowIso() : '';
    saveWrongbook();
    return ok(res, { wordId: id, memorizedAt: wi.memorizedAt });
  }
  const s = resetScopeSession('wrongbook');
  ok(res, {
    scope: 'wrongbook', date: s.date, total: (s.queue || []).length,
    stage: s.stage, completed: !!s.completed,
    words: (s.queue || []).map((x) => x.wordId),
  });
});

/** D5：手写最小 OOXML 导出真正的 .docx（零 npm 依赖，Word / WPS 可直接打开）。 */
app.post('/api/admin/export/wrongbook-docx', requireAdmin, (req, res) => {
  const threshold = srs.clamp(state.config.wrongbook && state.config.wrongbook.threshold, 1, 99, 2);
  const rows = wrongbookRows();
  const memorized = rows.filter((x) => x.v.memorizedAt).length;
  const stamp = store.timeKey();
  const tableRows = rows.map(({ v, w }) => [
    w.word, w.phon || '', w.meaning || '',
    (w.e1 || '') + (w.c1 ? '\n' + w.c1 : ''),
    (w.e2 || '') + (w.c2 ? '\n' + w.c2 : ''),
    String(v.count || 0), fmtIso(v.lastWrongAt),
    (Array.isArray(v.qTypes) ? v.qTypes : []).map((t) => QTYPE_NAMES[t] || t).join('、') || '—',
    v.memorizedAt ? '是' : '否',
  ]);
  const target = docx.writeDocx(`错词本_${stamp}.docx`, {
    title: '错词本导出',
    subtitle: `错误次数 ≥ ${threshold} 的单词（严格 >1）`,
    metaLines: [
      `导出时间：${store.nowIso()}`,
      `共 ${rows.length} 词 · 已记忆 ${memorized} 词 · 独立背诵批量 ${srs.clamp(state.config.wrongbook && state.config.wrongbook.batchSize, 0, 30, 10)}`,
      '说明：例句发音走本地语音合成朗读，无在线真人音频；口音冲突以英式为准。',
    ],
    headers: ['单词', '音标', '词义', '例句 1（英/中）', '例句 2（英/中）', '错误次数', '最近错误', '曾错题型', '已记忆'],
    rows: tableRows,
    widths: [1300, 1500, 2100, 3300, 3300, 1000, 1900, 1900, 900],
    footer: '七年级上册英语单词背记网页 · 单机版导出',
  });
  ok(res, { file: path.basename(target), dir: store.EXPORT_DIR, count: rows.length });
});

/** D6/R5：联网复核全部词汇与例句发音。
 *  默认只做朗读文本标准化体检 + 生成可追溯报告（秒级完成）；
 *  可选 downloadAudio=true 时并发补下载缺失的英音缓存（内置 277 词不改 words.json）。 */
app.post('/api/admin/speech/verify', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const cfg = state.config.network;
    const wantAudio = b.downloadAudio === true && !!cfg.enabled;
    const now = store.nowIso();
    const reportRows = [];
    const results = {};
    let okCount = 0, failCount = 0, audioCached = 0;

    const all = [];
    for (const w of state.words) all.push({ w, scope: 'builtin' });
    for (const w of (state.customWords.items || [])) all.push({ w, scope: 'custom' });

    const addCheck = (wordId, label, kind, raw, audioSource) => {
      const a = dict.auditSpeechText(raw, kind);
      reportRows.push([
        wordId, label, String(raw || ''), a.normalized, audioSource,
        a.ok ? 'ok' : 'fail', a.reasons.join('/') + (a.notes.length ? ' | ' + a.notes.join('/') : ''), now,
      ]);
      if (a.ok) okCount++; else failCount++;
      if (!results[wordId]) results[wordId] = {};
      results[wordId][label] = { ok: a.ok, reasons: a.reasons, notes: a.notes, normalized: a.normalized };
    };

    for (const { w, scope } of all) {
      const localAudio = w.audioFile || '';
      const audioSource = localAudio ? ('本地缓存 ' + localAudio) : 'en-GB Web Speech (TTS)';
      addCheck(w.id, '单词', 'word', w.word, audioSource);
      // 例句层无真人音频可用：只做朗读文本标准化复核，报告明确标注走本地 TTS。
      if (w.e1) addCheck(w.id, '例句1', 'sentence', w.e1, '本地 TTS（无在线音频）');
      if (w.e2) addCheck(w.id, '例句2', 'sentence', w.e2, '本地 TTS（无在线音频）');
      if (!results[w.id]) results[w.id] = {};
      results[w.id].audioFile = localAudio;
      results[w.id].verifiedAt = now;
      results[w.id].scope = scope;
    }

    if (wantAudio) {
      const missing = all.filter((x) => !x.w.audioFile);
      const CONC = 6;
      for (let i = 0; i < missing.length; i += CONC) {
        const batch = missing.slice(i, i + CONC);
        await Promise.all(batch.map(async ({ w, scope }) => {
          const r = await dict.probeRemote(w.word, cfg);
          if (!r || !r.ukAudio) return;
          const f = await dict.downloadAudio(r.ukAudio, w.word, cfg);
          if (!f) return;
          audioCached++;
          if (scope === 'custom') {
            const item = (state.customWords.items || []).find((x) => x.id === w.id);
            if (item) {
              item.audioFile = f;
              item.audioSource = r.audioSource || '';
              item.audioLicense = r.audioLicense || '';
            }
          }
          if (results[w.id]) results[w.id].audioFile = f;
        }));
      }
      saveCustomWords();
    }

    const report = store.exportCSV(`发音复核报告_${store.timeKey()}.csv`,
      ['词条编号', '项目', '原文本', '标准化文本', '音频来源', '结果', '失败原因/备注', '复核时间'],
      reportRows);
    state.speechVerify.lastVerifiedAt = now;
    state.speechVerify.results = results;
    saveSpeechVerify();
    store.logLine('INFO', `发音复核：${reportRows.length} 项，ok ${okCount} / fail ${failCount}，补缓存音频 ${audioCached}`);
    ok(res, {
      total: reportRows.length, ok: okCount, fail: failCount,
      words: all.length, audioCached, networkUsed: wantAudio,
      report: path.basename(report), dir: store.EXPORT_DIR,
    });
  } catch (err) {
    store.logLine('ERROR', '发音复核失败：' + err.message);
    return fail(res, 500, '发音复核失败：' + err.message);
  }
});

// ---------- 静态页面 ----------
app.use(express.static(store.PUBLIC_DIR, { index: false, maxAge: 0 }));
const PAGES = {
  '/': 'index.html', '/index': 'index.html', '/index.html': 'index.html',
  '/learn': 'learn.html', '/learn.html': 'learn.html',
  '/exam': 'exam.html', '/exam.html': 'exam.html',
  '/result': 'result.html', '/result.html': 'result.html',
  '/admin': 'admin.html', '/admin.html': 'admin.html',
  // v4 新增页面
  '/wordbook': 'wordbook.html', '/wordbook.html': 'wordbook.html',
  '/wrongbook': 'wrongbook.html', '/wrongbook.html': 'wrongbook.html',
};
for (const [route, file] of Object.entries(PAGES)) {
  app.get(route, (req, res) => res.sendFile(path.join(store.PUBLIC_DIR, file)));
}
/** D2：本地英音缓存。文件名白名单，禁止路径穿越；断网也能播放。 */
app.get('/audio/:file', (req, res) => {
  const name = path.basename(String(req.params.file || ''));
  if (!/^uk-[a-z0-9]+\.mp3$/.test(name)) return fail(res, 400, '非法音频文件名');
  const f = path.join(store.AUDIO_DIR, name);
  if (!fs.existsSync(f)) return fail(res, 404, '该音频尚未缓存');
  res.type('audio/mpeg').sendFile(f);
});
app.use((req, res) => fail(res, 404, '接口或页面不存在'));

// ---------- 启动 ----------
function boot() {
  try {
    store.ensureDirs();
    if (!fs.existsSync(path.join(store.DATA_DIR, N.words))) {
      store.logLine('INFO', '首次启动，执行词库导入');
      require('./scripts/init').main();
    }
    const backupDir = store.backupAll('startup');
    const report = store.migrateAll();
    store.logLine('INFO', '迁移结果 ' + JSON.stringify(report));
    loadState();
    reconcileSessions();
    setInterval(() => { try { reconcileSessions(); } catch (_) { /* 忽略 */ } }, 60000).unref();
    const listenPorts = [PORT];
    const envPort = parseInt(process.env.PORT, 10);
    if (envPort && envPort !== PORT) listenPorts.push(envPort);
    listenPorts.forEach((p) => {
      app.listen(p, HOST, () => {
        store.logLine('INFO', `服务已启动 http://${HOST}:${p}`);
        console.log(`背单词网页已启动：http://${HOST}:${p}`);
      }).on('error', (e) => {
        console.error(`端口 ${p} 监听失败：${e.message}`);
      });
    });
    console.log(`本次备份：${backupDir}`);
    console.log(`迁移结果：${report.map((r) => r.file + '=' + r.action).join(', ')}`);
  } catch (err) {
    store.logLine('ERROR', '启动失败：' + err.message);
    const rb = store.rollbackLatestBackup();
    console.error('启动失败：' + err.message);
    if (rb) console.error(`已自动回滚到 ${path.basename(rb.dir)}（仅 JSON，jsonl 历史与 words.json 保留）`);
    console.error('请检查 data 后重新启动；如需人工回滚，可复制 data/backup 下最近一次快照。');
    process.exit(1);
  }
}

module.exports = { app, boot, state, isExamOpen };
if (require.main === module) boot();
