'use strict';
/**
 * 构建「本地打包的 ECDICT 子集」data/dict_ecdict.json（完全离线可查）。
 *
 * 用法：
 *   node scripts/build_dict.js
 *
 * 数据来源（按优先级合并，后者覆盖前者的同名条目）：
 *   1. data/words.json —— 教材 277 词，中文释义与音标来自项目词库，最准确；tag 标 zk（中考）。
 *   2. 内置 EXTRA_WORDS —— 一批教材之外的常见基础词，释义确切、音标留空（可联网补或手填）。
 *   3. data/ecdict.csv —— 若用户放置了完整 ECDICT CSV（skywind3000/ECDICT），
 *      解析其 word/phonetic/translation/pos/tag/exchange 列，扩展到全量 76 万词条级别。
 *      该文件不随项目分发，用户自行放置；解析后仍是本地离线数据，日常背诵不联网。
 *
 * 零第三方依赖，只用 Node 内置 fs。生成后可删除 ecdict.csv 以节省空间。
 */
const fs = require('fs');
const path = require('path');
const store = require('../lib/store');

// 教材之外的高频基础词：只给确切的中文释义，音标留空（联网时由词典 API 补，未联网可手填）。
const EXTRA_WORDS = [
  'apple|n. 苹果', 'banana|n. 香蕉', 'orange|n. 橙子；橘子', 'grape|n. 葡萄', 'pear|n. 梨',
  'peach|n. 桃子', 'watermelon|n. 西瓜', 'strawberry|n. 草莓', 'tomato|n. 西红柿', 'potato|n. 土豆',
  'carrot|n. 胡萝卜', 'rice|n. 米饭；大米', 'bread|n. 面包', 'milk|n. 牛奶', 'egg|n. 鸡蛋',
  'meat|n. 肉', 'cake|n. 蛋糕', 'water|n. 水', 'juice|n. 果汁', 'coffee|n. 咖啡', 'tea|n. 茶',
  'cat|n. 猫', 'dog|n. 狗', 'bird|n. 鸟', 'rabbit|n. 兔子', 'horse|n. 马', 'cow|n. 奶牛',
  'pig|n. 猪', 'sheep|n. 绵羊', 'monkey|n. 猴子', 'tiger|n. 老虎', 'lion|n. 狮子',
  'elephant|n. 大象', 'panda|n. 熊猫', 'bear|n. 熊', 'duck|n. 鸭子',
  'red|adj. 红色的', 'blue|adj. 蓝色的', 'green|adj. 绿色的', 'yellow|adj. 黄色的',
  'black|adj. 黑色的', 'white|adj. 白色的', 'pink|adj. 粉色的', 'purple|adj. 紫色的', 'brown|adj. 棕色的',
  'computer|n. 电脑；计算机', 'phone|n. 电话；手机', 'television|n. 电视', 'camera|n. 照相机',
  'bicycle|n. 自行车', 'bus|n. 公共汽车', 'car|n. 小汽车', 'train|n. 火车', 'plane|n. 飞机',
  'ship|n. 轮船', 'pen|n. 钢笔', 'pencil|n. 铅笔', 'bag|n. 书包；袋子', 'desk|n. 书桌',
  'chair|n. 椅子', 'door|n. 门', 'window|n. 窗户', 'table|n. 桌子', 'bed|n. 床', 'clock|n. 时钟',
  'happy|adj. 高兴的；快乐的', 'sad|adj. 伤心的', 'big|adj. 大的', 'small|adj. 小的',
  'tall|adj. 高的', 'short|adj. 短的；矮的', 'long|adj. 长的', 'new|adj. 新的',
  'old|adj. 旧的；年老的', 'hot|adj. 热的', 'cold|adj. 冷的', 'fast|adj. 快的', 'slow|adj. 慢的',
  'easy|adj. 容易的', 'hard|adj. 困难的；硬的', 'beautiful|adj. 美丽的', 'clever|adj. 聪明的',
  'kind|adj. 友善的；n. 种类',
  'run|v. 跑', 'jump|v. 跳', 'swim|v. 游泳', 'sing|v. 唱歌', 'dance|v. 跳舞',
  'draw|v. 画画', 'read|v. 读；阅读', 'write|v. 写', 'sleep|v. 睡觉', 'eat|v. 吃',
  'drink|v. 喝', 'walk|v. 走；散步', 'play|v. 玩；踢（球）', 'work|v. 工作', 'study|v. 学习',
  'help|v. 帮助', 'love|v. 爱；喜爱', 'like|v. 喜欢', 'listen|v. 听', 'speak|v. 说；讲',
].map((line) => {
  const i = line.indexOf('|');
  return { word: line.slice(0, i).toLowerCase(), meaning: line.slice(i + 1) };
});

function posOf(meaning) {
  const m = /^([a-z]+\.)\s*/i.exec(String(meaning || ''));
  return m ? m[1] : '';
}

/** 从教材词库生成子集条目。 */
function fromWords() {
  const doc = store.readJSON(store.NAMES.words, null);
  const entries = {};
  if (!doc || !Array.isArray(doc.words)) return { entries, count: 0, source: 'missing-words.json' };
  for (const w of doc.words) {
    const key = String(w.word || '').trim().toLowerCase().split('/')[0].replace(/\(.*\)$/, '').trim();
    if (!key) continue;
    entries[key] = {
      phon: String(w.phon || '').replace(/^\[|\]$/g, ''),
      meaning: String(w.meaning || ''),
      pos: posOf(w.meaning),
      tag: 'zk',
      exchange: '',
    };
  }
  return { entries, count: Object.keys(entries).length, source: 'words.json(教材277词)' };
}

/** 合并常见扩展词（不覆盖教材词）。 */
function addExtra(entries) {
  let added = 0;
  for (const x of EXTRA_WORDS) {
    if (entries[x.word]) continue;
    entries[x.word] = { phon: '', meaning: x.meaning, pos: posOf(x.meaning), tag: 'common', exchange: '' };
    added++;
  }
  return added;
}

/** 简易 CSV 解析：支持双引号包裹字段、字段内逗号与换行、"" 转义。 */
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** 若用户放置了完整 ECDICT CSV，解析并合并（覆盖同名条目）。 */
function fromEcdictCsv(entries) {
  const csvPath = path.join(store.DATA_DIR, 'ecdict.csv');
  if (!fs.existsSync(csvPath)) return { added: 0, updated: 0, found: false };
  const text = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
  const rows = parseCSV(text);
  if (rows.length < 2) return { added: 0, updated: 0, found: true };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (name) => head.indexOf(name);
  const iWord = idx('word');
  if (iWord < 0) throw new Error('ecdict.csv 缺少 word 列');
  const iPhone = idx('phonetic'), iTrans = idx('translation'), iPos = idx('pos'),
    iTag = idx('tag'), iExch = idx('exchange');
  let added = 0, updated = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const key = String(row[iWord] || '').trim().toLowerCase();
    if (!key || !/^[a-z]/.test(key)) continue;
    const translation = String(iTrans >= 0 ? (row[iTrans] || '') : '').replace(/\r?\n/g, '；').trim();
    if (!translation) continue;
    const item = {
      phon: String(iPhone >= 0 ? (row[iPhone] || '') : '').trim(),
      meaning: translation,
      pos: String(iPos >= 0 ? (row[iPos] || '') : '').trim(),
      tag: String(iTag >= 0 ? (row[iTag] || '') : '').trim(),
      exchange: String(iExch >= 0 ? (row[iExch] || '') : '').trim(),
    };
    if (entries[key]) updated++; else added++;
    entries[key] = item;
  }
  return { added, updated, found: true };
}

function main() {
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  const base = fromWords();
  const entries = base.entries;
  const extraAdded = addExtra(entries);
  let csv = { added: 0, updated: 0, found: false };
  try { csv = fromEcdictCsv(entries); }
  catch (err) { console.warn('ECDICT CSV 解析跳过：' + err.message); }

  const sources = [base.source, `内置常见扩展词 ${extraAdded} 条`];
  if (csv.found) sources.push(`完整 ECDICT CSV（新增 ${csv.added} / 覆盖 ${csv.updated}）`);
  const doc = {
    schemaVersion: 1,
    source: sources.join(' + '),
    count: Object.keys(entries).length,
    builtAt: store.nowIso(),
    note: '随项目分发的离线词典子集；未收录的词由家长手填中文释义。可放置 data/ecdict.csv 后重跑本脚本扩展到全量。',
    entries,
  };
  const target = path.join(store.DATA_DIR, store.NAMES.dictEcdict);
  fs.writeFileSync(target, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log('已生成 ' + target);
  console.log('词条总数：' + doc.count + '（教材 ' + base.count + ' + 扩展 ' + extraAdded +
    (csv.found ? ' + ECDICT CSV 新增 ' + csv.added + '/覆盖 ' + csv.updated : '') + '）');
  console.log('来源：' + doc.source);
  console.log('示例：' + JSON.stringify(entries.apple || entries.unit || {}));
  return doc;
}

if (require.main === module) main();
module.exports = { main, parseCSV, EXTRA_WORDS };
