/* 公共脚本：接口封装、会话、SVG 图标、音效、正反馈、转义 */
(function () {
  'use strict';

  var PRAISE = [
    '太棒啦！', '答对啦，真厉害！', '漂亮，继续保持！', '好样的！',
    '记性真好！', '完全正确！', '单词小达人！', '这一题稳稳拿下！',
    '给你点个赞！', '又快又准！', '真不错！', '进步看得见！',
    '继续保持哦！', '很熟练啦！', '一次就对！', '脑子转得快！',
    '满分预备役！', '今天状态在线！', '记住它啦！', '稳稳的！'
  ];

  var ICONS = {
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v16H6.5A2.5 2.5 0 0 0 4 21.5z"/><path d="M4 5.5A2.5 2.5 0 0 0 6.5 8H19"/>',
    star: '<path d="m12 2.6 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5L2.6 9.4l6.5-.9z"/>',
    check: '<circle cx="12" cy="12" r="10"/><path d="m7.5 12.5 3 3 6-6.5"/>',
    speaker: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9.5a4 4 0 0 1 0 5"/><path d="M19.5 7a7.5 7.5 0 0 1 0 10"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
    lock: '<rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    home: '<path d="m3 11 9-8 9 8"/><path d="M5.5 9.5V21h13V9.5"/><path d="M10 21v-6h4v6"/>',
    arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
    back: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
    chart: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
    download: '<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/>',
    trophy: '<path d="M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M7 6H4v2a3 3 0 0 0 3 3"/><path d="M17 6h3v2a3 3 0 0 1-3 3"/><path d="M12 14v4"/><path d="M8 21h8"/>',
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
    pencil: '<path d="m4 20 4-1 11-11-3-3L5 16z"/><path d="m14 6 3 3"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 6"/><path d="M20 5v6h-6"/>',
    list: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
    flag: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',
    shield: '<path d="M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z"/><path d="m9 12 2 2 4-4"/>'
  };

  function icon(name, color, filled) {
    var body = ICONS[name] || ICONS.book;
    var c = color || 'currentColor';
    var fill = filled ? c : 'none';
    return '<svg viewBox="0 0 24 24" fill="' + fill + '" stroke="' + c + '" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function api(path, opts) {
    var init = Object.assign({ method: 'GET' }, opts || {});
    init.headers = Object.assign({ 'Content-Type': 'application/json' }, init.headers || {});
    if (init.body && typeof init.body === 'object') init.body = JSON.stringify(init.body);
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () {
        var e = new Error('响应解析失败（HTTP ' + res.status + '）');
        e.status = res.status;
        throw e;
      }).then(function (data) {
        if (!res.ok || data.ok === false) {
          var e = new Error(data.error || ('HTTP ' + res.status));
          e.status = res.status;
          throw e;
        }
        return data;
      });
    });
  }

  function adminHeaders() {
    return { 'X-Admin-Token': sessionStorage.getItem('wb_admin_token') || '' };
  }

  function sessionId() {
    var v = sessionStorage.getItem('wb_sid');
    if (!v) {
      v = 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      sessionStorage.setItem('wb_sid', v);
    }
    return v;
  }

  var sessionStarted = false;
  function startSession() {
    if (sessionStarted) return;
    sessionStarted = true;
    var sid = sessionId();
    api('/api/session/open', { method: 'POST', body: { sessionId: sid } }).catch(function () {});
    setInterval(function () {
      api('/api/session/heartbeat', { method: 'POST', body: { sessionId: sid } }).catch(function () {});
    }, 30000);
    window.addEventListener('pagehide', function () {
      try {
        fetch('/api/session/close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sid }),
          keepalive: true
        });
      } catch (e) { /* 页面卸载，忽略 */ }
    });
  }

  var audioCtx = null;
  function tone(freq, dur, type, gain) {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var o = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      o.type = type || 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(gain || 0.07, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + dur);
    } catch (e) { /* 无音频环境时静默 */ }
  }
  function soundCorrect() { tone(660, 0.12); setTimeout(function () { tone(880, 0.17); }, 95); }
  function soundWrong() { tone(210, 0.2, 'triangle', 0.05); }
  function soundStamp() { tone(523, 0.14); setTimeout(function () { tone(659, 0.14); }, 120); setTimeout(function () { tone(784, 0.24); }, 250); }

  function praise() { return PRAISE[Math.floor(Math.random() * PRAISE.length)]; }

  // ---------- 发音：英式口音为准、6 档语速、自动朗读、朗读文本标准化 ----------
  var SPEECH_RATES = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
  var LS_RATE = 'wb_speech_rate';
  var LS_AUTO = 'wb_speech_auto';

  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* 隐私模式忽略 */ } }

  function getRate() {
    var v = Number(lsGet(LS_RATE));
    return SPEECH_RATES.indexOf(v) >= 0 ? v : 1.0;
  }
  function setRate(v) { if (SPEECH_RATES.indexOf(Number(v)) >= 0) lsSet(LS_RATE, String(v)); }
  /** 总按钮：循环切换到下一档语速，返回新档位。 */
  function cycleRate() {
    var i = SPEECH_RATES.indexOf(getRate());
    var next = SPEECH_RATES[(i + 1) % SPEECH_RATES.length];
    setRate(next);
    return next;
  }
  function rateLabel() { var r = getRate(); return (r === 1 || r === 1.0) ? '1.0' : String(r); }
  function getAutoRead() { return lsGet(LS_AUTO) === '1'; }
  function setAutoRead(on) { lsSet(LS_AUTO, on ? '1' : '0'); }

  /** 朗读文本标准化：保证每个单词、每个例句都标准、完整、无怪符号。
   *  - 弯引号、长破折号、省略号、不换行空格统一为 ASCII
   *  - 挖空占位 ____ 去掉（不朗读符号，也不泄露答案）
   *  - 词条（kind=word）取「/」或「(」之前的首个写法，多写法词条只读一种标准读音
   *  - 例句（kind=sentence）保留完整句子与标点，TTS 按标点自然停顿
   */
  function normalizeSpeechText(text, kind) {
    var s = String(text === undefined || text === null ? '' : text);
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
        // 括号内为可选词（如 of）时保留；为缩写提示（如 'd）时丢弃
        return /^[A-Za-z ]+$/.test(inner) ? ' ' + inner : '';
      });
      s = s.replace(/[^A-Za-z0-9'\- ]/g, '').replace(/\s+/g, ' ').trim();
    }
    return s;
  }

  /** 优选英式语音；找不到 en-GB 语音时仍把 lang 声明为 en-GB（浏览器按英式读）。 */
  function pickBritishVoice() {
    try {
      if (!window.speechSynthesis) return null;
      var voices = window.speechSynthesis.getVoices() || [];
      var gb = voices.filter(function (v) { return /^en[-_]GB/i.test(String(v.lang || '')); });
      if (!gb.length) return null;
      return gb.filter(function (v) { return /UK English Female|Google UK English Female/i.test(v.name); })[0]
        || gb.filter(function (v) { return /UK|British/i.test(v.name); })[0]
        || gb[0];
    } catch (e) { return null; }
  }

  /** 朗读一段英文；opts: { kind:'word'|'sentence', rate, queue, onend }。 */
  function speak(text, opts) {
    try {
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
      var o = opts || {};
      var s = normalizeSpeechText(text, o.kind || 'sentence');
      if (!s) return;
      if (!o.queue) window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(s);
      u.lang = 'en-GB';
      var v = pickBritishVoice();
      if (v) { u.voice = v; u.lang = v.lang || 'en-GB'; }
      u.rate = Number(o.rate) || getRate();
      u.pitch = 1; u.volume = 1;
      if (typeof o.onend === 'function') u.onend = o.onend;
      window.speechSynthesis.speak(u);
    } catch (e) { /* 无音频环境时静默 */ }
  }
  function speakWord(word, opts) { return speak(word, Object.assign({ kind: 'word' }, opts || {})); }
  function speakSentence(sentence, opts) { return speak(sentence, Object.assign({ kind: 'sentence' }, opts || {})); }
  function stopSpeak() { try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) { /* 忽略 */ } }
  /** 顺序朗读多段（单词 → 例句1 → 例句2），第一句打断旧朗读，其余排队。 */
  function speakSequence(items) {
    try {
      stopSpeak();
      var list = (items || []).filter(function (x) { return normalizeSpeechText(x.text, x.kind || 'sentence'); });
      list.forEach(function (it, i) { speak(it.text, { kind: it.kind, queue: i > 0 }); });
    } catch (e) { /* 忽略 */ }
  }

  // ---------- v4 D2：本地英音缓存优先，失败回退 en-GB 语音合成 ----------
  var audioEl = null;
  function hasLocalAudio(file) { return !!file && /^uk-[a-z0-9]+\.mp3$/.test(String(file)); }
  /** 播放已缓存到本地的英音 mp3；playbackRate 映射 6 档语速。断网也可用。 */
  function playLocalAudio(file, rate, onFail) {
    try {
      stopSpeak();
      if (!audioEl) { audioEl = new Audio(); audioEl.preload = 'auto'; }
      audioEl.onerror = function () { if (typeof onFail === 'function') onFail(); };
      audioEl.src = '/audio/' + encodeURIComponent(file);
      audioEl.playbackRate = Number(rate) || getRate();
      try { audioEl.currentTime = 0; } catch (e) { /* 未加载时可忽略 */ }
      var p = audioEl.play();
      if (p && p.catch) p.catch(function () { if (typeof onFail === 'function') onFail(); });
      return true;
    } catch (e) { return false; }
  }

  /** 生成小发音按钮；统一事件委托在下方处理，页面只需插入 HTML。
   *  v4：第 4 个可选参数 audioFile 传入本地英音缓存文件名，点按优先播本地音频。
   *  不传该参数时输出与 v3 完全一致，所有既有页面零回归。 */
  function speakButtonHTML(text, kind, label, audioFile) {
    var t = normalizeSpeechText(text, kind);
    if (!t) return '';
    var k = kind === 'word' ? 'word' : 'sentence';
    var title = label || '播放读音';
    var audioAttr = hasLocalAudio(audioFile) ? ' data-audio="' + esc(audioFile) + '"' : '';
    return '<button class="speak-mini" type="button" data-speak="' + esc(t) + '" data-kind="' + k + audioAttr +
      '" title="' + esc(title) + '" aria-label="' + esc(title) + '">' + icon('speaker', '#3A6E96') + '</button>';
  }

  // 统一的发音按钮事件委托（所有页面通用）
  document.addEventListener('click', function (e) {
    var target = e.target;
    var btn = target && target.closest ? target.closest('.speak-mini') : null;
    if (!btn) return;
    e.preventDefault();
    var kind = btn.getAttribute('data-kind') || 'sentence';
    var text = btn.getAttribute('data-speak') || '';
    var audioFile = btn.getAttribute('data-audio') || '';
    if (hasLocalAudio(audioFile)) {
      var fallback = function () { if (kind === 'word') speakWord(text); else speakSentence(text); };
      if (playLocalAudio(audioFile, getRate(), fallback)) return;
    }
    if (kind === 'word') speakWord(text); else speakSentence(text);
  });

  function starRain(n) {
    var layer = document.createElement('div');
    layer.className = 'star-layer';
    for (var i = 0; i < (n || 14); i++) {
      var s = document.createElement('div');
      s.className = 'star';
      s.style.left = (Math.random() * 96) + '%';
      s.style.animationDelay = (Math.random() * 0.65) + 's';
      s.innerHTML = icon('star', '#FFB703', true);
      layer.appendChild(s);
    }
    document.body.appendChild(layer);
    setTimeout(function () { layer.remove(); }, 2600);
  }

  function toast(msg, ms) {
    var t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, ms || 2200);
  }

  function checkMarkHTML() {
    return '<div class="check-mark pop">' + icon('check', '#3BA55D') + '</div>';
  }
  function stampHTML(big, small, blue) {
    return '<div class="stamp' + (blue ? ' blue' : '') + '"><div><div class="big">' + esc(big) + '</div><div class="small">' + esc(small || '') + '</div></div></div>';
  }
  function medalHTML(text) {
    return '<span class="badge-medal">' + icon('trophy', '#F08C00') + esc(text) + '</span>';
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function fmtDuration(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    var m = Math.floor(s / 60);
    return m + ' 分 ' + String(s % 60).padStart(2, '0') + ' 秒';
  }
  function fmtClock(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  function qTypeName(t) {
    var map = {
      en2zh: '英译中', zh2en: '中译英', cloze: '选词填空',
      word_to_zh: '看词选义', zh_to_word: '看义选词',
      sentence_fill: '句中选择', word_blank: '拼写补全',
      zh_to_en_write: '中译英填写'
    };
    return map[t] || '选词填空';
  }

  window.WB = {
    icon: icon, esc: esc, api: api, adminHeaders: adminHeaders,
    sessionId: sessionId, startSession: startSession,
    soundCorrect: soundCorrect, soundWrong: soundWrong, soundStamp: soundStamp,
    praise: praise, speak: speak, starRain: starRain, toast: toast,
    SPEECH_RATES: SPEECH_RATES, getRate: getRate, setRate: setRate,
    cycleRate: cycleRate, rateLabel: rateLabel,
    getAutoRead: getAutoRead, setAutoRead: setAutoRead,
    normalizeSpeechText: normalizeSpeechText, pickBritishVoice: pickBritishVoice,
    speakWord: speakWord, speakSentence: speakSentence,
    speakSequence: speakSequence, stopSpeak: stopSpeak, speakButtonHTML: speakButtonHTML,
    playLocalAudio: playLocalAudio, hasLocalAudio: hasLocalAudio,
    checkMarkHTML: checkMarkHTML, stampHTML: stampHTML, medalHTML: medalHTML,
    fmtTime: fmtTime, fmtDuration: fmtDuration, fmtClock: fmtClock, qTypeName: qTypeName
  };
})();
