'use strict';
/**
 * 算法层：队列、记忆盒、干扰项、组卷、判分、统计口径。
 * 所有随机都由固定种子驱动，保证同一题重复生成结果一致（试卷锁定 / 断点续学）。
 */
const store = require('./store');

const BOX_DAYS = { 1: 0, 2: 1, 3: 3, 4: 7, 5: 15 };
const EXAM_TYPES = ['en2zh', 'zh2en', 'cloze'];

function clamp(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function hash32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rand) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
  }
  return a;
}

function addDays(dateStr, days) {
  const parts = String(dateStr).split('-').map(Number);
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  dt.setDate(dt.getDate() + days);
  return store.dateKey(dt);
}

function mondayOf(dateStr) {
  const parts = String(dateStr).split('-').map(Number);
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  const dow = dt.getDay();
  dt.setDate(dt.getDate() + (dow === 0 ? -6 : 1 - dow));
  return store.dateKey(dt);
}

/** 归一化词义，用于「四项不得同义」判定。 */
function meaningKey(m) {
  return String(m || '')
    .replace(/^[a-z]+\.\s*/i, '')
    .replace(/\([^)]*\)/g, '')
    .split(/[；;，,、/]/)[0]
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 同单元优先，其次全库；正确项与三个干扰项两两不得同义。 */
function pickDistractors(target, all, count, rand) {
  const key = meaningKey(target.meaning);
  const sameUnit = all.filter((w) => w.id !== target.id && w.unit === target.unit && meaningKey(w.meaning) !== key);
  const others = all.filter((w) => w.id !== target.id && w.unit !== target.unit && meaningKey(w.meaning) !== key);
  const pool = shuffle(sameUnit, rand).concat(shuffle(others, rand));
  const out = [];
  const used = new Set([key]);
  for (const w of pool) {
    const k = meaningKey(w.meaning);
    if (used.has(k)) continue;
    used.add(k);
    out.push(w);
    if (out.length === count) break;
  }
  return out;
}

/** 取例句 e1 挖去目标词；无法定位时返回 ok:false，由组卷降级题型。 */
function clozeSentence(w) {
  const norm = (s) => String(s || '').replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
  const sentence = norm(w.e1);
  const word = norm(w.word);
  const exact = sentence.toLowerCase().indexOf(word.toLowerCase());
  if (exact >= 0) {
    return { ok: true, sentence: sentence.slice(0, exact) + '_____' + sentence.slice(exact + word.length) };
  }
  const first = word.replace(/\([^)]*\)/g, '').trim().split(/\s+/)[0].replace(/[^A-Za-z']/g, '');
  if (first.length >= 3) {
    const stem = first.slice(0, Math.min(first.length, 5));
    const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(esc + '(?:s|es|ed|d|ing)?', 'i');
    const m = re.exec(sentence);
    if (m) {
      return { ok: true, sentence: sentence.slice(0, m.index) + '_____' + sentence.slice(m.index + m[0].length) };
    }
  }
  return { ok: false, sentence };
}

/**
 * 生成一道题。返回对象含 correctIndex（仅服务端保存，绝不下发前端）。
 * 选项文本去重失败时返回 null，由调用方换种子或换题型。
 */
function makeQuestion(target, all, qType, seed) {
  const rand = rng(hash32(`${target.id}|${qType}|${seed}`));
  const distractors = pickDistractors(target, all, 3, rand);
  if (distractors.length < 3) return null;

  let stem;
  let correctText;
  let texts;
  if (qType === 'en2zh') {
    stem = target.word;
    correctText = target.meaning;
    texts = [target.meaning, ...distractors.map((d) => d.meaning)];
  } else if (qType === 'zh2en') {
    stem = target.meaning;
    correctText = target.word;
    texts = [target.word, ...distractors.map((d) => d.word)];
  } else {
    const cloze = clozeSentence(target);
    if (!cloze.ok) return null;
    stem = cloze.sentence;
    correctText = target.word;
    texts = [target.word, ...distractors.map((d) => d.word)];
  }

  const mixed = shuffle(texts.map((t, i) => ({ text: t, right: i === 0 })), rand);
  const options = mixed.map((x) => x.text);
  if (new Set(options).size !== 4) return null;
  const correctIndex = mixed.findIndex((x) => x.right);
  return {
    wordId: target.id,
    seq: target.seq,
    word: target.word,
    phon: target.phon,
    meaning: target.meaning,
    e1: target.e1, c1: target.c1, e2: target.e2, c2: target.c2,
    unit: target.unit,
    qType, seed, stem, options, correctIndex, correctText,
  };
}

/** 下发给前端的题目：只有题号、题型、题干、四个选项，绝无答案与提示。 */
function publicQuestion(q, index, total) {
  return {
    index,
    total,
    qType: q.qType,
    stem: q.stem,
    options: q.options.slice(),
  };
}

/**
 * 今日队列：到期错词 → 新词（按序号）→ 混合复习；每天都排任务，周六不强制休息。
 * 口径（v3）：队列长度忠实等于「每日新词数 + 每日复习数」的设置值合计，
 * 复习配额由错词与混合复习共享（不再各自占满一份复习数导致任务翻倍）。
 * 两者均可从 0 开始；词库不足或去重后可能少于设置值，但绝不会超出。
 */
function buildLearnQueue({ words, progress, wrongbook, config, today, dayOfWeek }) {
  const items = (progress && progress.items) || {};
  const wb = (wrongbook && wrongbook.items) || {};
  const byId = new Map(words.map((w) => [w.id, w]));
  const newQuota = clamp(config.dailyNew, 0, 20, 10);
  const reviewQuota = clamp(config.dailyReview, 0, 30, 15);
  const seen = (id) => !!(items[id] && items[id].firstSeenAt);

  const queue = [];
  const used = new Set();
  const push = (id, phase) => {
    if (!byId.has(id) || used.has(id)) return false;
    used.add(id);
    const rand = rng(hash32(`${today}|${id}|${queue.length}`));
    queue.push({
      wordId: id,
      phase,
      qType: rand() < 0.5 ? 'en2zh' : 'zh2en',
      seed: hash32(`${today}|${id}|${phase}|${queue.length}`),
    });
    return true;
  };

  // 1. 到期错词（按序号升序），占用复习配额
  const dueWrong = Object.keys(wb)
    .filter((id) => byId.has(id) && (wb[id].count || 0) > 0)
    .sort((a, b) => byId.get(a).seq - byId.get(b).seq);
  let wrongCount = 0;
  for (const id of dueWrong.slice(0, reviewQuota)) if (push(id, 'wrong')) wrongCount++;

  // 2. 新词：未学过的按序号升序
  const fresh = words.filter((w) => !seen(w.id)).sort((a, b) => a.seq - b.seq);
  let newCount = 0;
  for (const w of fresh.slice(0, newQuota)) if (push(w.id, 'new')) newCount++;

  // 3. 混合复习：补足「复习配额 - 已入队错词数」
  const candidates = words.filter((w) => {
    if (used.has(w.id) || !seen(w.id)) return false;
    const st = items[w.id];
    return !st.nextReviewAt || st.nextReviewAt <= today || !st.mastered;
  });
  const remaining = Math.max(0, reviewQuota - wrongCount);
  const reviewRand = rng(hash32(`${today}|review`));
  let reviewCount = wrongCount;
  for (const w of shuffle(candidates, reviewRand).slice(0, remaining)) {
    if (push(w.id, 'review')) reviewCount++;
  }

  // 4. 补足：首次使用或错词本为空时没有已学词可复习，按序号取未入队词条补齐，
  //    保证「队列长度 = 新词数 + 复习数」的设置值合计真正决定卡片张数。
  const targetTotal = newQuota + reviewQuota;
  if (queue.length < targetTotal) {
    const fillers = words.filter((w) => !used.has(w.id)).sort((a, b) => a.seq - b.seq);
    for (const w of fillers) {
      if (queue.length >= targetTotal) break;
      if (push(w.id, 'review')) reviewCount++;
    }
  }

  return {
    date: today,
    queue,
    pos: 0,
    completed: queue.length === 0,
    newCount,
    reviewCount,
    wrongCount,
    reason: '',
    queueVersion: 3,
  };
}

/** 记忆盒推进：答对升盒、streak≥2 记掌握；答错归零回 1 盒并入错词本。
 *  v4：可选 qType 用于累积「曾错题型」；旧调用不传该参数完全兼容。 */
function applyAnswer({ progress, wrongbook, wordId, correct, today, qType }) {
  progress.items = progress.items || {};
  wrongbook.items = wrongbook.items || {};
  const st = Object.assign({}, store.DEFAULT_WORD_STATE, progress.items[wordId] || {});
  if (!st.firstSeenAt) st.firstSeenAt = today;
  st.lastSeenAt = today;
  if (correct) {
    st.streak = (st.streak || 0) + 1;
    st.box = Math.min(5, (st.box || 1) + 1);
    if (st.streak >= 2) st.mastered = true;
  } else {
    st.streak = 0;
    st.box = 1;
    st.wrongCount = (st.wrongCount || 0) + 1;
    const wi = Object.assign({}, store.DEFAULT_WRONG_ITEM, wrongbook.items[wordId] || {});
    wi.count = (wi.count || 0) + 1;
    wi.lastWrongAt = store.nowIso();
    if (qType) {
      wi.qTypes = Array.isArray(wi.qTypes) ? wi.qTypes : [];
      if (wi.qTypes.indexOf(qType) < 0) wi.qTypes.push(qType);
    }
    wrongbook.items[wordId] = wi;
  }
  st.nextReviewAt = addDays(today, BOX_DAYS[st.box] || 0);
  progress.items[wordId] = st;
  return st;
}

/** 按题型占比分配题量，取整后补齐到总题量。 */
function typeQuota(total, ratio) {
  const r = ratio || { en2zh: 40, zh2en: 33, cloze: 27 };
  const sum = (Number(r.en2zh) || 0) + (Number(r.zh2en) || 0) + (Number(r.cloze) || 0);
  if (sum <= 0) return { en2zh: total, zh2en: 0, cloze: 0 };
  const a = Math.round(total * (Number(r.en2zh) || 0) / sum);
  const b = Math.round(total * (Number(r.zh2en) || 0) / sum);
  let c = total - a - b;
  if (c < 0) c = 0;
  let aa = a; let bb = b;
  while (aa + bb + c < total) aa++;
  return { en2zh: aa, zh2en: bb, cloze: c };
}

/** 组卷：默认本周新词＋历史错词，不足则已学→全库补齐；题目与顺序固化。 */
function buildExamPaper({ words, progress, wrongbook, config, today, examId }) {
  const items = (progress && progress.items) || {};
  const wb = (wrongbook && wrongbook.items) || {};
  const examCfg = (config && config.exam) || store.DEFAULT_CONFIG.exam;
  const total = clamp(examCfg.questionCount, 10, 60, 30);
  const quota = typeQuota(total, examCfg.typeRatio);
  const byId = new Map(words.map((w) => [w.id, w]));
  const learned = words.filter((w) => items[w.id] && items[w.id].firstSeenAt);
  const weekStart = mondayOf(today);
  const thisWeek = learned.filter((w) => items[w.id].firstSeenAt >= weekStart && items[w.id].firstSeenAt <= today);
  const wrongIds = Object.keys(wb).filter((id) => (wb[id].count || 0) > 0 && byId.has(id));

  let poolIds;
  if (examCfg.scope === 'all') {
    poolIds = learned.map((w) => w.id);
  } else {
    poolIds = [...new Set([...thisWeek.map((w) => w.id), ...wrongIds])];
  }
  for (const id of learned.map((w) => w.id)) {
    if (poolIds.length >= total) break;
    if (!poolIds.includes(id)) poolIds.push(id);
  }
  for (const w of words) {
    if (poolIds.length >= total) break;
    if (!poolIds.includes(w.id)) poolIds.push(w.id);
  }

  const rand = rng(hash32(`${examId}|paper`));
  const picked = shuffle(poolIds, rand).slice(0, total);
  while (picked.length < total) picked.push(words[picked.length % words.length].id);

  const typeList = [];
  for (let i = 0; i < quota.en2zh; i++) typeList.push('en2zh');
  for (let i = 0; i < quota.zh2en; i++) typeList.push('zh2en');
  for (let i = 0; i < quota.cloze; i++) typeList.push('cloze');
  while (typeList.length < total) typeList.push('en2zh');
  const orderedTypes = shuffle(typeList, rng(hash32(`${examId}|order`)));

  const questions = [];
  let fallbackSeed = 0;
  picked.forEach((id, i) => {
    const target = byId.get(id);
    let qType = orderedTypes[i] || 'en2zh';
    let q = makeQuestion(target, words, qType, hash32(`${examId}|${i}|${qType}`));
    if (!q) {
      // 选词填空无法挖空时降级，保证题量不缺、答案不泄露
      qType = i % 2 === 0 ? 'en2zh' : 'zh2en';
      q = makeQuestion(target, words, qType, hash32(`${examId}|${i}|${qType}`));
    }
    if (!q) {
      // 极端情况：换种子重试
      for (let t = 0; t < 8 && !q; t++) {
        q = makeQuestion(target, words, 'en2zh', hash32(`${examId}|${i}|retry${fallbackSeed++}`));
      }
    }
    if (q) questions.push(q);
  });
  return questions;
}

/** 交卷后统一判分：每题 1 分，得分＝正确题数÷总题数×100，四舍五入。 */
function gradeExam(questions, submitted) {
  const total = questions.length;
  let correctCount = 0;
  const wrong = [];
  const detail = questions.map((q, i) => {
    const idx = Number.isInteger(submitted && submitted[i]) ? submitted[i] : -1;
    const chosen = idx >= 0 && idx < q.options.length ? q.options[idx] : '';
    const ok = idx === q.correctIndex;
    if (ok) correctCount++;
    else {
      wrong.push({
        wordId: q.wordId,
        word: q.word,
        chosen,
        correct: q.correctText,
        meaning: q.meaning,
        qType: q.qType,
        stem: q.stem,
      });
    }
    return { index: i, chosenIndex: idx, chosen, correct: ok };
  });
  const score = total ? Math.round(correctCount / total * 100) : 0;
  return { correctCount, total, score, accuracy: score, wrong, detail };
}

/** 统计口径：只计当日首次作答；重做不计。 */
function dailyAccuracy(events, today) {
  const firsts = events.filter((e) => e.date === today && e.source === 'learn' && e.isFirst);
  const answered = firsts.length;
  const correct = firsts.filter((e) => e.correct).length;
  return { answered, correct, accuracy: answered ? Math.round(correct / answered * 100) : 0 };
}

/** 会话归并：open/close 两类只追加记录按 sessionId 合并，同一会话刷新不重复计。 */
function mergeSessions(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!r || !r.sessionId) continue;
    let s = map.get(r.sessionId);
    if (!s) {
      s = { sessionId: r.sessionId, enterAt: '', exitAt: '', durationSec: 0, lastHeartbeatAt: '' };
      map.set(r.sessionId, s);
    }
    if (r.type === 'open' && !s.enterAt) s.enterAt = r.enterAt;
    if (r.type === 'close') { s.exitAt = r.exitAt; s.durationSec = r.durationSec || 0; }
    if (r.type === 'heartbeat') s.lastHeartbeatAt = r.at;
  }
  return [...map.values()].sort((a, b) => String(a.enterAt).localeCompare(String(b.enterAt)));
}

// ---------- v2 背词页：本轮词表与四种练习题型 ----------

/** v3：删去「拼写补全 word_blank」，新增「根据中文填写英文 zh_to_en_write」输入题。 */
const QUIZ_TYPES = ['word_to_zh', 'zh_to_word', 'sentence_fill', 'zh_to_en_write'];

/** 中译英填写判分：忽略大小写、标点、空格等一切非字母数字字符。 */
function normalizeEnglish(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 输入题可用性：多写法词条（含括号/斜杠）答案不唯一，改配其它题型。 */
function typingAvailable(word) {
  const w = String(word || '');
  return /[A-Za-z]/.test(w) && !/[()/]/.test(w);
}

/** 从任意例句中挖去目标词；支持词形变化（s/es/ed/ing）。考试用的 clozeSentence 保持原样。 */
function clozeOne(sentenceRaw, wordRaw, blank) {
  const norm = (s) => String(s || '').replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
  const sentence = norm(sentenceRaw);
  const word = norm(wordRaw);
  const exact = sentence.toLowerCase().indexOf(word.toLowerCase());
  if (exact >= 0) {
    return { ok: true, sentence: sentence.slice(0, exact) + blank + sentence.slice(exact + word.length) };
  }
  const first = word.replace(/\([^)]*\)/g, '').trim().split(/\s+/)[0].replace(/[^A-Za-z']/g, '');
  if (first.length >= 3) {
    const stem = first.slice(0, Math.min(first.length, 5));
    const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(esc + '(?:s|es|ed|d|ing)?', 'i');
    const m = re.exec(sentence);
    if (m) {
      return { ok: true, sentence: sentence.slice(0, m.index) + blank + sentence.slice(m.index + m[0].length) };
    }
  }
  return { ok: false, sentence };
}

/** 句中选择：例句 1 优先，失败换例句 2；仍失败由配题降级，绝不空题。 */
function clozeQuiz(w) {
  const a = clozeOne(w.e1, w.word, '____');
  if (a.ok) return { ok: true, sentence: a.sentence, translation: w.c1 || '', exampleIndex: 1, fullSentence: String(w.e1 || '').replace(/[’‘]/g, "'") };
  const b = clozeOne(w.e2, w.word, '____');
  if (b.ok) return { ok: true, sentence: b.sentence, translation: w.c2 || '', exampleIndex: 2, fullSentence: String(w.e2 || '').replace(/[’‘]/g, "'") };
  return { ok: false };
}

/** 拼写补全：保留首尾字母，挖 2–4 个内部字母；长词只挖 2–3 个，短词降级。 */
function blankWord(word, rand) {
  const chars = String(word || '').split('');
  const letters = chars.filter((c) => /[A-Za-z]/.test(c)).length;
  if (letters < 4) return { ok: false };
  const inner = [];
  for (let i = 1; i < chars.length - 1; i++) if (/[A-Za-z]/.test(chars[i])) inner.push(i);
  if (inner.length < 2) return { ok: false };
  const maxBlank = letters > 8 ? 3 : 4;
  const n = Math.max(2, Math.min(maxBlank, inner.length, 2 + Math.floor(rand() * 3)));
  const picked = shuffle(inner, rand).slice(0, n);
  const masked = chars.map((c, i) => (picked.indexOf(i) >= 0 ? '_' : c)).join('');
  return masked === word ? { ok: false } : { ok: true, masked, blankCount: n };
}

/** 近形打分：长度相同、首尾相同、共同前缀越长越像。 */
function nearScore(target, w) {
  const a = String(target.word || '');
  const b = String(w.word || '');
  let s = 0;
  if (a.length === b.length) s += 6;
  else if (Math.abs(a.length - b.length) <= 2) s += 2;
  if (a[0] && b[0] && a[0].toLowerCase() === b[0].toLowerCase()) s += 3;
  if (a[a.length - 1] && b[b.length - 1] && a[a.length - 1].toLowerCase() === b[b.length - 1].toLowerCase()) s += 3;
  let p = 0;
  while (p < Math.min(a.length, b.length) && a[p].toLowerCase() === b[p].toLowerCase()) p++;
  return s + Math.min(p, 4);
}

/** 干扰项：同单元优先、其次全库；四项不得重复、不得同义；word_blank 额外按近形优先。 */
function pickQuizDistractors(target, all, count, rand, mode) {
  const key = meaningKey(target.meaning);
  const excludeText = mode === 'meaning' ? target.meaning : target.word;
  const candidates = all.filter((w) => {
    if (w.id === target.id || meaningKey(w.meaning) === key) return false;
    const t = mode === 'meaning' ? w.meaning : w.word;
    return !!t && t !== excludeText;
  });
  const decorated = candidates.map((w) => ({
    w,
    unit: w.unit === target.unit ? 0 : 1,
    near: mode === 'near' ? nearScore(target, w) : 0,
    r: rand(),
  })).sort((a, b) => a.unit - b.unit || b.near - a.near || a.r - b.r);
  const out = [];
  const usedText = new Set([excludeText]);
  const usedKey = new Set([key]);
  for (const d of decorated) {
    const t = mode === 'meaning' ? d.w.meaning : d.w.word;
    const k = meaningKey(d.w.meaning);
    if (usedText.has(t) || usedKey.has(k)) continue;
    usedText.add(t); usedKey.add(k);
    out.push(d.w);
    if (out.length === count) break;
  }
  return out;
}

/**
 * 生成一道练习四选一题（含 correctIndex，仅服务端保存，绝不下发前端）。
 * 种子 = hash(日期|单词|题型|轮次)，由调用方传入，保证同一轮刷新题目不变。
 */
function makeQuizQuestion(target, all, qType, seed) {
  const rand = rng(hash32(`${target.id}|${qType}|${seed}`));
  let stem; let hint = ''; let phon = ''; let correctText; let texts = null;
  let clozeInfo = null;
  if (qType === 'word_to_zh') {
    stem = target.word; phon = target.phon; correctText = target.meaning;
    const distractors = pickQuizDistractors(target, all, 3, rand, 'meaning');
    if (distractors.length < 3) return null;
    texts = [target.meaning, ...distractors.map((d) => d.meaning)];
  } else if (qType === 'zh_to_word') {
    stem = target.meaning; correctText = target.word;
    const distractors = pickQuizDistractors(target, all, 3, rand, 'word');
    if (distractors.length < 3) return null;
    texts = [target.word, ...distractors.map((d) => d.word)];
  } else if (qType === 'sentence_fill') {
    clozeInfo = clozeQuiz(target);
    if (!clozeInfo.ok) return null;
    stem = clozeInfo.sentence; hint = clozeInfo.translation; correctText = target.word;
    const distractors = pickQuizDistractors(target, all, 3, rand, 'word');
    if (distractors.length < 3) return null;
    texts = [target.word, ...distractors.map((d) => d.word)];
  } else if (qType === 'zh_to_en_write') {
    // 输入题：给中文释义，学生手动填写英文；不提供选项，判分走 normalizeEnglish
    if (!typingAvailable(target.word)) return null;
    stem = target.meaning; correctText = target.word;
  } else {
    return null;
  }
  let options = []; let correctIndex = -1;
  if (texts) {
    if (new Set(texts).size !== 4) return null;
    const mixed = shuffle(texts.map((t, i) => ({ text: t, right: i === 0 })), rand);
    options = mixed.map((x) => x.text);
    correctIndex = mixed.findIndex((x) => x.right);
    if (correctIndex < 0 || new Set(options).size !== 4) return null;
  }
  return {
    wordId: target.id, seq: target.seq, qType, seed,
    word: target.word, phon: target.phon, meaning: target.meaning,
    e1: target.e1, c1: target.c1, e2: target.e2, c2: target.c2, unit: target.unit,
    stem, hint, options, correctIndex, correctText,
    input: qType === 'zh_to_en_write',
    explain: {
      word: target.word, phon: target.phon, meaning: target.meaning,
      e1: target.e1, c1: target.c1, e2: target.e2, c2: target.c2,
      fullSentence: clozeInfo ? clozeInfo.fullSentence : (target.e1 || ''),
      translation: clozeInfo ? clozeInfo.translation : (target.c1 || ''),
      exampleIndex: clozeInfo ? clozeInfo.exampleIndex : 1,
    },
  };
}

/** 下发前端的练习题：只有题面、选项与 input 标记，绝无 correctIndex / correctText / 解析。
 *  v4：附带 qid（唯一标识）、attempt（重出次数）、drill（是否补题），供前端回看与整卷同步。 */
function publicQuizQuestion(q, index, total) {
  return {
    index, total,
    qid: q.qid || questionQid(q, q.attempt || 0),
    attempt: Number(q.attempt) || 0,
    drill: !!q.drill,
    wordId: q.wordId, qType: q.qType, seed: q.seed,
    stem: q.stem,
    phon: q.qType === 'word_to_zh' ? q.phon : '',
    hint: q.hint || '',
    options: q.options.slice(),
    input: !!q.input,
  };
}

/**
 * 本轮词表（v3）：严格等于今日队列，不再补足到固定 20。
 * 后台调整「每日新词数／复习数」后，卡片张数与练习词表同步变化。
 */
function buildRoundWords({ words, queue, progress, today, size, round = 1 }) {
  const byId = new Map(words.map((w) => [w.id, w]));
  const used = new Set();
  const out = [];
  const push = (id, phase) => {
    if (!byId.has(id) || used.has(id) || out.length >= size) return;
    used.add(id);
    out.push({ wordId: id, phase, seed: hash32(`${today}|${id}|round|${round}|${out.length}`) });
  };
  for (const item of (queue || [])) push(item.wordId, item.phase || 'new');
  return { date: today, size, round, words: out };
}

/** 按某词各题型的可用性生成一道题；不可用时按 T1→T4 顺序降级。 */
function quizQuestionFor(target, words, qType, today, round, salt) {
  const seed = hash32(`${today}|${target.id}|${qType}|${round}${salt || ''}`);
  const q = makeQuizQuestion(target, words, qType, seed);
  if (q) return q;
  for (const t of QUIZ_TYPES) {
    if (t === qType) continue;
    const s = hash32(`${today}|${target.id}|${t}|${round}${salt || ''}`);
    const alt = makeQuizQuestion(target, words, t, s);
    if (alt) return alt;
  }
  return null;
}

/** 题型题数方案：后台显式配置优先；四项全 0 时自动按「每词 1 题、四型轮转」。 */
function planQuizCounts(wordCount, typeCounts) {
  const counts = {};
  let total = 0;
  for (const t of QUIZ_TYPES) {
    const v = Number(typeCounts && typeCounts[t]);
    counts[t] = Number.isFinite(v) ? Math.max(0, Math.min(60, Math.round(v))) : 0;
    total += counts[t];
  }
  if (total > 0) return Object.assign(counts, { total, explicit: true, wordCount });
  const base = Math.floor(wordCount / QUIZ_TYPES.length);
  const rest = wordCount - base * QUIZ_TYPES.length;
  let autoTotal = 0;
  QUIZ_TYPES.forEach((t, i) => { counts[t] = base + (i < rest ? 1 : 0); autoTotal += counts[t]; });
  return Object.assign(counts, { total: autoTotal, explicit: false, wordCount });
}

/**
 * v3 配题：
 * - 自动模式（后台四项全 0）：每词 1 题，四型轮转，覆盖本轮全部词。
 * - 显式模式（后台填各型题数）：练习总题量 = 各型之和，题型顺序按固定种子打散，
 *   从本轮词表循环取词（每词最多 4 题），题目固化、刷新不变。
 * 输入题（zh_to_en_write）无选项，判分走 normalizeEnglish；题目绝不下发答案。
 */
function buildQuizPaper({ words, roundWords, today, round = 1, typeCounts = null }) {
  const byId = new Map(words.map((w) => [w.id, w]));
  const list = (roundWords || []).filter((x) => byId.has(x.wordId));
  if (!list.length) return [];
  const plan = planQuizCounts(list.length, typeCounts);
  if (!plan.total) return [];
  const makeQ = (id, t, salt) => {
    const w = byId.get(id);
    return w ? makeQuizQuestion(w, words, t, hash32(`${today}|${id}|${t}|${round}${salt || ''}`)) : null;
  };

  if (!plan.explicit) {
    const questions = [];
    list.forEach((item, i) => {
      for (let k = 0; k < QUIZ_TYPES.length; k++) {
        const t = QUIZ_TYPES[(i + k) % QUIZ_TYPES.length];
        const q = makeQ(item.wordId, t, '');
        if (q) { questions.push(q); return; }
      }
      const q = makeQ(item.wordId, 'zh_to_en_write', '|retry');
      if (q) questions.push(q);
    });
    return questions;
  }

  const typeSeq = [];
  for (const t of QUIZ_TYPES) for (let i = 0; i < plan[t]; i++) typeSeq.push(t);
  const ordered = shuffle(typeSeq, rng(hash32(`${today}|typeseq|${round}|${plan.total}`)));
  const wordOrder = shuffle(list.map((x) => x.wordId), rng(hash32(`${today}|wordorder|${round}|${plan.total}`)));
  const questions = [];
  const perWord = {};
  let cursor = 0;
  ordered.forEach((t, i) => {
    let chosen = null;
    for (let k = 0; k < wordOrder.length * 2; k++) {
      const id = wordOrder[(cursor + k) % wordOrder.length];
      if ((perWord[id] || 0) >= 4 && wordOrder.length >= 4) continue;
      const q = makeQ(id, t, '|q' + i);
      if (q) { chosen = { q, id }; cursor = (cursor + k + 1) % wordOrder.length; break; }
    }
    if (!chosen) {
      // 该型对当前词表无可用词：降级到第一个可用型，保证题量不缺
      for (const t2 of QUIZ_TYPES) {
        for (let k = 0; k < wordOrder.length; k++) {
          const id = wordOrder[(cursor + k) % wordOrder.length];
          const q = makeQ(id, t2, '|q' + i + '|fb');
          if (q) { chosen = { q, id }; cursor = (cursor + k + 1) % wordOrder.length; break; }
        }
        if (chosen) break;
      }
    }
    if (chosen) {
      questions.push(chosen.q);
      perWord[chosen.id] = (perWord[chosen.id] || 0) + 1;
    }
  });
  return questions;
}

/** 再练本轮错词：每个错词最多 4 题（四型各一次），总补题不超过 maxExtra。 */
function appendDrillQuestions({ words, wrongIds, today, round = 1, maxExtra = 10, offset = 0 }) {
  const byId = new Map(words.map((w) => [w.id, w]));
  const ids = [...new Set(wrongIds)].filter((id) => byId.has(id));
  const perWord = {};
  const out = [];
  let i = 0; let guard = 0;
  while (out.length < maxExtra && ids.length && guard++ < 120) {
    const id = ids[i++ % ids.length];
    if ((perWord[id] || 0) >= 4) continue;
    const t = QUIZ_TYPES[(offset + out.length) % QUIZ_TYPES.length];
    const q = quizQuestionFor(byId.get(id), words, t, today, round, '|drill' + guard);
    if (q) { out.push(q); perWord[id] = (perWord[id] || 0) + 1; }
  }
  return out;
}

// ---------- v4 R1：答错间隔重出（换题型 · 直到答对 · 错误次数） ----------

/** 题目唯一标识。旧卷缺 qid 时按 wordId|qType|seed|0 补，保证已有快照可续答。 */
function questionQid(q, attempt) {
  return `${q.wordId}|${q.qType}|${q.seed}|${Number(attempt) || 0}`;
}

/**
 * 为答错的词生成一道「换题型」重出题：
 * - 从 QUIZ_TYPES 排除上一题题型，按固定种子轮选其余型（同轮刷新结果一致）；
 * - 每个候选都走 makeQuizQuestion 保证可用；全不可用时放宽到任意可用型，绝不空题。
 * 调用方负责补 attempt / retryOf / drill / qid 标记并插入卷中。
 */
function buildRetryQuestion({ target, words, prevType, today, round = 1, attempt = 1, salt = '' }) {
  if (!target) return null;
  const others = QUIZ_TYPES.filter((t) => t !== prevType);
  const start = hash32(`${today}|${target.id}|retry|${attempt}|${round}`) % Math.max(1, others.length);
  for (let k = 0; k < others.length; k++) {
    const t = others[(start + k) % others.length];
    const seed = hash32(`${today}|${target.id}|${t}|${round}|retry${attempt}${salt}`);
    const q = makeQuizQuestion(target, words, t, seed);
    if (q) return q;
  }
  // 极端兜底：其余型都不可用（词形/例句受限）时放宽到任一可用型，仍优先与上一题不同。
  const all = QUIZ_TYPES.slice().sort((a, b) => (a === prevType ? 1 : 0) - (b === prevType ? 1 : 0));
  for (let k = 0; k < 8; k++) {
    const t = all[k % all.length];
    const seed = hash32(`${today}|${target.id}|${t}|${round}|fb${attempt}${k}${salt}`);
    const q = makeQuizQuestion(target, words, t, seed);
    if (q) return q;
  }
  return null;
}

/**
 * 把重出题插入 questions 的 insertAt 位置，并同步右移 answers 键。
 * 不变量：answers[String(i)] 始终对应 questions[i]。
 * 正常单调推进时插入点位于未答区（insertAt > quizPos），右移循环为空操作；
 * 这里仍做通用实现，防御「结算后再练 / 断点续答」等非顺序场景。
 */
function insertRetryQuestion(quiz, insertAt, question) {
  const qs = Array.isArray(quiz.questions) ? quiz.questions : (quiz.questions = []);
  const at = Math.max(0, Math.min(Number(insertAt) || 0, qs.length));
  const old = quiz.answers || {};
  const next = {};
  for (const key of Object.keys(old)) {
    const idx = Number(key);
    next[String(Number.isFinite(idx) && idx >= at ? idx + 1 : idx)] = old[key];
  }
  quiz.answers = next;
  qs.splice(at, 0, question);
  return at;
}

module.exports = {
  BOX_DAYS, EXAM_TYPES, QUIZ_TYPES, clamp, hash32, rng, shuffle, addDays, mondayOf,
  meaningKey, pickDistractors, clozeSentence, makeQuestion, publicQuestion,
  buildLearnQueue, applyAnswer, typeQuota, buildExamPaper, gradeExam,
  dailyAccuracy, mergeSessions,
  clozeOne, clozeQuiz, blankWord, nearScore, pickQuizDistractors,
  normalizeEnglish, typingAvailable, planQuizCounts,
  makeQuizQuestion, publicQuizQuestion, buildRoundWords, quizQuestionFor,
  buildQuizPaper, appendDrillQuestions,
  questionQid, buildRetryQuestion, insertRetryQuestion,
};
