/* 심방 사역보고서 시험판 v0.1
 * 모든 처리는 브라우저 메모리에서만. 서버 전송·localStorage/sessionStorage 저장 없음.
 */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var state = {
    step: 1,
    audio: null,            // {url, name, size, mime}
    stream: null,
    recorder: null,
    chunks: [],
    discard: false,
    recording: false,
    recog: null,
    sttOn: false,
    sttBlocked: false,
    sttSupported: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
    recStart: 0,
    timer: null,
    audioCtx: null,
    analyser: null,
    meterRAF: 0,
    wakeLock: null,
    lines: [],
    seq: 0,
    addSpeaker: 'minister',
    report: { name: '', date: '', form: '', minister: '', s1: '', s2: '', s3: '' },
    draft: { s1: '', s2: '', s3: '' },
    pins: { s1: [], s2: [], s3: [] },
    feedback: { input: '', speaker: '', fix: '' },
    copied: ''
  };

  /* ---------------------------------------------------------------- utils */

  function todayVal() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function weekdayOf(val) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(val || '');
    if (!m) return '';
    var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return ' (' + '일월화수목금토'.charAt(d.getDay()) + ')';
  }

  function fmtClock(ms) {
    var s = Math.floor(ms / 1000);
    return pad(Math.floor(s / 60)) + ':' + pad(s % 60);
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + 'KB';
    return (bytes / 1024 / 1024).toFixed(1) + 'MB';
  }

  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.hidden = true; }, 2400);
  }

  /* ---------------------------------------------------------------- modal */

  function openModal(opts) {
    var modal = $('#modal');
    $('#modalTitle').textContent = opts.title;
    $('#modalBody').textContent = opts.body;
    $('#modalOk').textContent = opts.ok || '확인';
    $('#modalOk').className = 'btn ' + (opts.danger === false ? 'primary' : 'danger');
    modal.hidden = false;
    modal._onOk = opts.onOk;
    $('#modalOk').focus();
  }
  function closeModal() {
    var modal = $('#modal');
    modal.hidden = true;
    modal._onOk = null;
  }

  /* ---------------------------------------------------------------- steps */

  function showStep(n) {
    state.step = n;
    ['#step1', '#step2', '#step3', '#step4'].forEach(function (sel, i) {
      $(sel).hidden = (i + 1) !== n;
    });
    $$('.steps li').forEach(function (li) {
      var s = Number(li.getAttribute('data-step'));
      li.classList.toggle('on', s === n);
      li.classList.toggle('done', s < n);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (n === 2) renderLines();
    if (n === 3) {
      syncReport();
      requestAnimationFrame(growReport);
    }
    if (n === 4) {
      $('#copiedText').textContent = state.copied;
      updateFb();
    }
  }

  /* ---------------------------------------------------------------- tabs */

  function selectTab(btn) {
    $$('.tab').forEach(function (t) {
      t.classList.toggle('on', t === btn);
      t.setAttribute('aria-selected', t === btn ? 'true' : 'false');
    });
    $$('.panel').forEach(function (p) {
      var on = p.id === btn.getAttribute('data-panel');
      p.classList.toggle('on', on);
      p.hidden = !on;
    });
  }

  /* ----------------------------------------------------------- recording */

  function sttProvider() {
    return window.SpeechRecognition || window.webkitSpeechRecognition;
  }

  function setSttNote(text, warn) {
    var el = $('#sttNote');
    el.textContent = text;
    el.className = 'note' + (warn ? ' warn' : '');
  }

  function initSttUi() {
    if (state.sttSupported) {
      state.sttOn = true;
      $('#sttSwitchWrap').hidden = false;
      $('#sttPrivacy').hidden = false;
      setSttNote('실시간 받아쓰기를 켰습니다. 지원되지 않거나 인식 서비스가 막히면 녹음만 계속됩니다.');
    } else {
      state.sttOn = false;
      $('#sttSwitchWrap').hidden = true;
      $('#sttPrivacy').hidden = true;
      setSttNote('이 브라우저는 실시간 받아쓰기를 지원하지 않습니다(iOS Safari 등). 녹음은 그대로 되고, 정지 후 전사문을 붙여넣거나 직접 입력할 수 있습니다.', false);
    }
  }

  function startStt() {
    if (!state.sttSupported || !state.sttOn || state.sttBlocked) return;
    var SR = sttProvider();
    var r;
    try { r = new SR(); } catch (e) { state.sttBlocked = true; return; }
    state.recog = r;
    r.lang = 'ko-KR';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;

    r.onresult = function (ev) {
      var interim = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var res = ev.results[i];
        var txt = (res[0] && res[0].transcript ? res[0].transcript : '').trim();
        if (!txt) continue;
        if (res.isFinal) addLine('minister', txt, true);
        else interim += txt + ' ';
      }
      $('#liveInterim').textContent = interim.trim();
    };
    r.onerror = function (ev) {
      if (ev.error === 'no-speech' || ev.error === 'aborted') return;
      state.sttBlocked = true;
      setSttNote('실시간 받아쓰기를 쓸 수 없습니다(' + ev.error + '). 녹음은 계속되고, 정지 후 전사문을 붙여넣거나 직접 입력할 수 있습니다.', true);
      $('#liveInterim').textContent = '';
    };
    r.onend = function () {
      if (state.recording && state.sttOn && !state.sttBlocked) {
        try { r.start(); } catch (e) { /* 이미 시작됨 */ }
      }
    };
    try { r.start(); } catch (e) { state.sttBlocked = true; }
  }

  function stopStt() {
    if (state.recog) {
      try { state.recog.onend = null; state.recog.stop(); } catch (e) {}
      state.recog = null;
    }
    var li = $('#liveInterim');
    if (li) li.textContent = '';
  }

  function startMeter(stream) {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      state.audioCtx = new Ctx();
      var src = state.audioCtx.createMediaStreamSource(stream);
      state.analyser = state.audioCtx.createAnalyser();
      state.analyser.fftSize = 256;
      src.connect(state.analyser);
      var data = new Uint8Array(state.analyser.frequencyBinCount);
      var bars = $$('#meter i');
      var loop = function () {
        state.analyser.getByteFrequencyData(data);
        var step = Math.floor(data.length / (bars.length * 2));
        for (var b = 0; b < bars.length; b++) {
          var sum = 0, n = 0;
          for (var k = b * step; k < (b + 1) * step && k < data.length; k++) { sum += data[k]; n++; }
          var v = n ? sum / n : 0;
          var h = Math.max(8, Math.min(100, Math.round((v / 140) * 100)));
          bars[b].style.height = h + '%';
          bars[b].style.opacity = v > 12 ? '1' : '.55';
        }
        state.meterRAF = requestAnimationFrame(loop);
      };
      $('#meter').classList.add('live');
      loop();
    } catch (e) { /* 미터는 없어도 녹음은 된다 */ }
  }

  function stopMeter() {
    cancelAnimationFrame(state.meterRAF);
    state.meterRAF = 0;
    $('#meter').classList.remove('live');
    $$('#meter i').forEach(function (b) { b.style.height = '14%'; b.style.opacity = ''; });
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (e) {}
      state.audioCtx = null;
    }
    state.analyser = null;
  }

  function lockScreen() {
    if (!('wakeLock' in navigator) || state.wakeLock) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      state.wakeLock = lock;
      lock.addEventListener('release', function () { state.wakeLock = null; });
    }).catch(function () {});
  }

  function releaseLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (e) {}
      state.wakeLock = null;
    }
  }

  function pickMime() {
    if (!window.MediaRecorder) return '';
    var cands = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/ogg'];
    for (var i = 0; i < cands.length; i++) {
      if (MediaRecorder.isTypeSupported(cands[i])) return cands[i];
    }
    return '';
  }

  function setRecUi(on) {
    var btn = $('#recBtn');
    btn.classList.toggle('live', on);
    $('#recBtnLabel').textContent = on ? '녹음 정지' : '녹음 시작';
    $('#recState').textContent = on ? '녹음 중' : (state.audio ? '녹음 완료' : '대기 중');
    $('#recNext').disabled = !(state.audio || state.lines.length);
  }

  function errText(e) {
    if (!e) return '알 수 없는 오류';
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') return '마이크 권한이 거부되었습니다. 주소창의 권한 설정에서 마이크를 허용하세요.';
    if (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError') return '마이크를 찾지 못했습니다.';
    if (e.name === 'NotReadableError') return '다른 앱이 마이크를 사용 중입니다.';
    return (e.name || '오류') + (e.message ? ' — ' + e.message : '');
  }

  function startRecording() {
    if (state.recording) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      setSttNote('이 브라우저는 녹음을 지원하지 않습니다. 아래 "파일 · 전사문"으로 올려 주세요.', true);
      return;
    }
    $('#recBtn').disabled = true;
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    }).then(function (stream) {
      state.stream = stream;
      state.discard = false;
      state.chunks = [];
      var mime = pickMime();
      try {
        state.recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      } catch (e) {
        state.recorder = new MediaRecorder(stream);
      }
      state.recorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size) state.chunks.push(ev.data);
      };
      state.recorder.onstop = finishRecording;
      state.recorder.start(1000);

      state.recording = true;
      state.recStart = Date.now();
      state.sttBlocked = false;
      setRecUi(true);
      $('#recBtn').disabled = false;
      $('#liveCount').textContent = state.lines.length + '줄';
      startMeter(stream);
      startStt();
      lockScreen();
      clearInterval(state.timer);
      state.timer = setInterval(function () {
        $('#recClock').textContent = fmtClock(Date.now() - state.recStart);
      }, 250);
      renderLive();
    }).catch(function (e) {
      $('#recBtn').disabled = false;
      setSttNote('녹음을 시작할 수 없습니다: ' + errText(e), true);
      setRecUi(false);
    });
  }

  function stopRecording(opts) {
    if (!state.recorder) return;
    if (opts && opts.discard) state.discard = true;
    state.recording = false;
    clearInterval(state.timer);
    state.timer = null;
    stopStt();
    stopMeter();
    releaseLock();
    if (state.stream) {
      state.stream.getTracks().forEach(function (t) { t.stop(); });
      state.stream = null;
    }
    try { state.recorder.stop(); } catch (e) {}
    setRecUi(false);
  }

  function finishRecording() {
    var mime = (state.recorder && state.recorder.mimeType) || 'audio/webm';
    var chunks = state.chunks.slice();
    state.chunks = [];
    state.recorder = null;
    if (state.discard) { state.discard = false; return; }
    if (!chunks.length) {
      setSttNote('녹음된 소리가 없습니다. 마이크를 확인하고 다시 시도하세요.', true);
      return;
    }
    var blob = new Blob(chunks, { type: mime });
    var url = URL.createObjectURL(blob);
    setAudio({ url: url, name: '녹음 ' + todayVal() + '.' + (mime.indexOf('mp4') >= 0 ? 'm4a' : 'webm'), size: blob.size, mime: mime });
    $('#recClock').textContent = fmtClock(Date.now() - state.recStart);
    setSttNote('녹음이 끝났습니다. 아래에서 재생해 검수하고, 화자 확인으로 넘어가세요.', false);
    renderLive();
  }

  function setAudio(audio) {
    if (state.audio && state.audio.url && state.audio.url !== audio.url) {
      URL.revokeObjectURL(state.audio.url);
    }
    state.audio = audio;
    var p1 = $('#audioPlayer');
    var p2 = $('#audioReviewPlayer');
    p1.src = audio.url;
    p2.src = audio.url;
    $('#audioPlayerWrap').hidden = false;
    $('#audioDrop').hidden = true;
    var meta = $('#audioMeta');
    meta.hidden = false;
    meta.textContent = audio.name + (audio.size ? ' · ' + fmtSize(audio.size) : '') + ' · 이 브라우저 메모리에만 있음';
    $('#audioReview').hidden = false;
    $('#audioReviewMeta').textContent = audio.name + (audio.size ? ' · ' + fmtSize(audio.size) : '');
    $('#fileNext').disabled = false;
    $('#fileNextHint').textContent = '녹음 파일을 들으며 비어 있는 발화를 직접 추가할 수 있습니다.';
    setRecUi(state.recording);
  }

  function clearAudio() {
    if (state.audio && state.audio.url) URL.revokeObjectURL(state.audio.url);
    state.audio = null;
    ['#audioPlayer', '#audioReviewPlayer'].forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      try { el.pause(); } catch (e) {}
      el.removeAttribute('src');
      try { el.load(); } catch (e) {}
    });
    $('#audioPlayerWrap').hidden = true;
    $('#audioDrop').hidden = false;
    $('#audioMeta').hidden = true;
    $('#audioReview').hidden = true;
    $('#audioInput').value = '';
  }

  /* ------------------------------------------------------- lines & render */

  function addLine(speaker, text, silent) {
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    state.lines.push({ id: ++state.seq, speaker: speaker, text: t });
    if (state.step === 1) renderLive();
    if (state.step === 2) renderLines();
    if (!silent && state.step === 1) {
      $('#recNext').disabled = false;
      $('#liveCount').textContent = state.lines.length + '줄';
    }
  }

  function renderLive() {
    var box = $('#liveLines');
    if (!state.lines.length) {
      box.innerHTML = '<p class="empty">아직 전사된 내용이 없습니다. 녹음을 시작하면 여기에 쌓입니다.</p>';
      return;
    }
    box.innerHTML = '';
    state.lines.slice(-40).forEach(function (l) {
      var row = document.createElement('div');
      row.className = 'live-line';
      var who = document.createElement('span');
      who.className = 'who' + (l.speaker === 'member' ? ' m' : '');
      who.textContent = l.speaker === 'member' ? '성도' : '교역자';
      var tx = document.createElement('span');
      tx.textContent = l.text;
      row.appendChild(who);
      row.appendChild(tx);
      box.appendChild(row);
    });
    box.scrollTop = box.scrollHeight;
    $('#liveCount').textContent = state.lines.length + '줄';
    $('#recNext').disabled = false;
  }

  function autoGrow(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(240, el.scrollHeight) + 'px';
  }

  function renderLines() {
    var list = $('#lineList');
    list.innerHTML = '';
    state.lines.forEach(function (l) {
      var li = document.createElement('li');
      li.className = 'line';
      li.setAttribute('data-id', l.id);

      var spk = document.createElement('button');
      spk.type = 'button';
      spk.className = 'spk ' + l.speaker;
      spk.textContent = l.speaker === 'member' ? '성도' : '교역자';
      spk.setAttribute('aria-pressed', l.speaker === 'member' ? 'true' : 'false');
      spk.setAttribute('aria-label', '화자 바꾸기: 현재 ' + (l.speaker === 'member' ? '성도' : '교역자'));
      spk.addEventListener('click', function () {
        l.speaker = l.speaker === 'member' ? 'minister' : 'member';
        spk.className = 'spk ' + l.speaker;
        spk.textContent = l.speaker === 'member' ? '성도' : '교역자';
        spk.setAttribute('aria-pressed', l.speaker === 'member' ? 'true' : 'false');
        updateCounts();
      });

      var ta = document.createElement('textarea');
      ta.value = l.text;
      ta.rows = 1;
      ta.spellcheck = false;
      ta.setAttribute('aria-label', '발화 내용');
      ta.addEventListener('input', function () {
        l.text = ta.value;
        autoGrow(ta);
        updateCounts();
      });
      ta.addEventListener('focus', function () {
        setTimeout(function () { autoGrow(ta); }, 0);
      });

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.textContent = '×';
      del.setAttribute('aria-label', '이 줄 삭제');
      del.addEventListener('click', function () {
        state.lines = state.lines.filter(function (x) { return x.id !== l.id; });
        renderLines();
      });

      var quick = document.createElement('div');
      quick.className = 'quick';
      [['s1', '+사역'], ['s2', '+핵심'], ['s3', '+할일']].forEach(function (pair) {
        var q = document.createElement('button');
        q.type = 'button';
        q.className = 'qbtn' + (isPinned(l.text, pair[0]) ? ' done' : '');
        q.textContent = isPinned(l.text, pair[0]) ? '✓ 담김' : pair[1];
        q.disabled = isPinned(l.text, pair[0]);
        q.title = pair[1] === '+사역' ? '이 발화를 1. 실제로 한 사역에 담기'
          : pair[1] === '+핵심' ? '이 발화를 2. 상대가 말한 핵심에 담기'
          : '이 발화를 3. 다음에 할 일에 담기';
        q.addEventListener('click', function () { addPin(l, pair[0], q); });
        quick.appendChild(q);
      });

      li.appendChild(spk);
      li.appendChild(ta);
      li.appendChild(del);
      li.appendChild(quick);
      list.appendChild(li);
      autoGrow(ta);
    });
    $('#lineEmpty').hidden = state.lines.length > 0;
    updateCounts();
  }

  function updateCounts() {
    var m = state.lines.filter(function (l) { return l.speaker === 'minister'; }).length;
    var s = state.lines.length - m;
    var chars = state.lines.reduce(function (a, l) { return a + l.text.length; }, 0);
    $('#speakerCounts').textContent = '교역자 ' + m + ' · 성도 ' + s;
    $('#kMin').textContent = m + '줄';
    $('#kMem').textContent = s + '줄';
    $('#kChars').textContent = chars + '자';
  }

  /* ---------------------------------------------------- transcript parsing */

  var MIN_LABEL_RE = /(목사|전도사|교역자|강도사|사모|선교사)/;
  var MEM_LABEL_RE = /(집사|권사|성도|형제|자매|장로)/;

  function labelRole(label) {
    var l = String(label || '').replace(/\s+/g, '');
    if (!l) return null;
    if (MIN_LABEL_RE.test(l)) return 'minister';
    if (MEM_LABEL_RE.test(l)) return 'member';
    return null;
  }

  var MIN_HINTS = [
    [/(기도하겠|기도드리|중보기도|말씀|성경|본문|축복|안수|권면|격려|심방|찾아뵙|방문|은혜|예배|설교|전도|초청|성찬|찬송)/g, 1],
    [/(목사입니다|전도사입니다)/g, 2]
  ];
  var MEM_HINTS = [
    [/(목사님|전도사님|사모님)/g, 2],
    [/(기도제목|기도\s?부탁|기도해\s?주세요|힘들|아프|걱정|감사합|우리 집|아들|딸|남편|아내|병원|수술|회사|취업|설비|잠이)/g, 1]
  ];

  function scoreText(text) {
    var t = String(text || '');
    var min = 0, mem = 0;
    MIN_HINTS.forEach(function (p) { var m = t.match(p[0]); min += (m ? m.length : 0) * p[1]; });
    MEM_HINTS.forEach(function (p) { var m = t.match(p[0]); mem += (m ? m.length : 0) * p[1]; });
    return { min: min, mem: mem };
  }

  function parseTranscript(raw) {
    var rows = String(raw || '').replace(/\r/g, '').split('\n');
    var entries = [], current = null;
    rows.forEach(function (line) {
      var t = line.trim();
      if (!t) return;
      var lone = t.match(/^\[?(화자\s*\d+|speaker\s*\d+)\]?$/i);
      if (lone) { current = lone[1]; return; }
      if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(t)) return;

      var clocked = t.replace(/^\d{1,2}:\d{2}(:\d{2})?\s+/, '');
      var m = clocked.match(/^\[?([^:：\[\]]{1,14})\]?\s*[:：]\s*(.+)$/);
      if (m && /^[가-힣A-Za-z0-9 ]+$/.test(m[1]) && !/^(입니다|합니다|해요)/.test(m[1])) {
        current = m[1].trim();
        entries.push({ label: current, text: m[2].trim() });
        return;
      }
      entries.push({ label: current, text: clocked.trim() });
    });
    return entries;
  }

  function splitSentences(text) {
    var t = String(text || '').trim();
    if (!t) return [];
    var out = [], buf = '';
    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i);
      buf += ch;
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
        if (i === t.length - 1 || /\s/.test(t.charAt(i + 1))) { out.push(buf.trim()); buf = ''; }
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out.length ? out : [t];
  }

  function buildLines(entries) {
    if (!entries.length) return [];
    var byLabel = {}, order = [];
    entries.forEach(function (e) {
      var k = e.label === null || e.label === undefined ? '__none' : e.label;
      if (!byLabel[k]) { byLabel[k] = []; order.push(k); }
      byLabel[k].push(e.text);
    });
    var roles = {};
    var unknown = order.filter(function (k) { return k !== '__none' && !labelRole(k); });
    Object.keys(byLabel).forEach(function (k) {
      if (k === '__none') return;
      var r = labelRole(k);
      if (r) roles[k] = r;
    });
    unknown.forEach(function (k) {
      var s = scoreText(byLabel[k].join(' '));
      roles[k] = s.min >= s.mem ? 'minister' : 'member';
    });

    var lines = [];
    if (order.length === 1 && order[0] === '__none') {
      // 이름표가 전혀 없으면 문장 단위로 추정한다.
      var sents = [];
      entries.forEach(function (e) { splitSentences(e.text).forEach(function (s) { sents.push(s); }); });
      var prev = null;
      sents.forEach(function (s) {
        var sc = scoreText(s), sp;
        if (sc.min > sc.mem) sp = 'minister';
        else if (sc.mem > sc.min) sp = 'member';
        else sp = prev === 'minister' ? 'member' : 'minister';
        lines.push({ speaker: sp, text: s });
        prev = sp;
      });
      return lines;
    }

    var lastRole = 'minister';
    entries.forEach(function (e) {
      var k = e.label === null || e.label === undefined ? '__none' : e.label;
      var sp;
      if (k === '__none') sp = lastRole;
      else sp = roles[k] || 'minister';
      lastRole = sp;
      lines.push({ speaker: sp, text: e.text });
    });
    return lines;
  }

  function loadTranscript(raw) {
    var entries = parseTranscript(raw);
    var built = buildLines(entries);
    if (!built.length) { toast('전사문에서 발화를 찾지 못했습니다.'); return false; }
    state.lines = built.map(function (l) { return { id: ++state.seq, speaker: l.speaker, text: l.text }; });
    return true;
  }

  /* ------------------------------------------------------------- engine */

  function tidy(s) {
    var t = String(s || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/^[\-•·]\s*/, '');
    var fillers = /^(아+|어+|음+|예+|네+|그|저기요|저기|약간|좀|자+|그러니까|그럼|그래서|그런데|근데|이제|막|뭐|역시|정말|진짜)[,!]?\s+/;
    for (var i = 0; i < 4; i++) {
      var n = t.replace(fillers, '');
      if (n === t) break;
      t = n;
    }
    t = t.replace(/^(목사님|전도사님|사모님|집사님|권사님)[,!]?\s+/, '');
    return t.trim();
  }

  var END_RULES = [
    [/(이|가)?\s*아닙니다$/, '아님'],
    [/(이|가)?\s*아니에요$/, '아님'],
    [/(입니다|이에요|예요)$/, '임'],
    [/(다고|라고)\s*(하더라고요|하더라|합니다|해요|했습니다|했어요|한다|해)$/, '다고 함'],
    [/(나누었습니다|나누었어요|나눴습니다|나눴어요)$/, '나눔'],
    [/(읽어 ?드릴게요|읽어 ?드리겠습니다|읽겠습니다|읽었습니다|읽었어요)$/, '읽음'],
    [/(전했습니다|전했어요|말씀드렸습니다|말씀드렸어요)$/, '전함'],
    [/(기도했습니다|기도했어요|기도드렸습니다|기도드렸어요)$/, '기도함'],
    [/(권면했습니다|권면했어요|격려했습니다|격려했어요|위로했습니다|위로했어요)$/, '권면함'],
    [/(축복했습니다|축복했어요|축복해 ?드렸습니다|축복해 ?드렸어요)$/, '축복함'],
    [/(방문했습니다|방문했어요|심방했습니다|심방했어요|찾아뵈었습니다|찾아뵀어요)$/, '방문함'],
    [/(있어요|있습니다)$/, '있음'],
    [/(립니다)$/, '림'],
    [/(됩니다)$/, '됨'],
    [/(합니다)$/, '함'],
    [/(습니다)$/, '음'],
    [/(입니다)$/, '임'],
    [/(했습니다|하였습니다|했어요|하였어요)$/, '함'],
    [/(았|었|였)(습니다|어요|다|네요|거든요|는데요)$/, '$1음'],
    [/(려고요|려고 해요|려고 합니다)$/, '려고 함'],
    [/(해요|합니다|한다)$/, '함']
  ];

  // 구어체 종결을 보고서 문체로 바꾼다. (내용은 그대로 두고 어미만)
  var SPEECH_RULES = [
    [/(\S+)\s*주세요[.!?…]*$/, '$1 주시기를 안내함'],
    [/(\S+)\s*주십시오[.!?…]*$/, '$1 주시기를 안내함'],
    [/(\S+)\s*세요[.!?…]*$/, '$1시기를 권면함'],
    [/(\S+)\s*십시오[.!?…]*$/, '$1시기를 권면함'],
    [/거예요[.!?…]*$/, '것입니다'],
    [/거에요[.!?…]*$/, '것입니다'],
    [/거든요[.!?…]*$/, '습니다'],
    [/네요[.!?…]*$/, '습니다'],
    [/군요[.!?…]*$/, '습니다'],
    [/지요[.!?…]*$/, '습니다'],
    [/죠[.!?…]*$/, '습니다'],
    [/겠어요[.!?…]*$/, '겠습니다'],
    [/해요[.!?…]*$/, '합니다'],
    [/여요[.!?…]*$/, '입니다'],
    [/려요[.!?…]*$/, '립니다'],
    [/녀요[.!?…]*$/, '닙니다'],
    [/셔요[.!?…]*$/, '십니다'],
    [/에요[.!?…]*$/, '입니다'],
    [/어요[.!?…]*$/, '습니다'],
    [/아요[.!?…]*$/, '습니다']
  ];

  function reportize(sentence) {
    var t = tidy(sentence).replace(/[.!?…]+$/, '').trim();
    for (var i = 0; i < SPEECH_RULES.length; i++) {
      if (SPEECH_RULES[i][0].test(t)) {
        t = t.replace(SPEECH_RULES[i][0], SPEECH_RULES[i][1]);
        break;
      }
    }
    return nominalize(t).replace(/\s+/g, ' ').trim();
  }

  function nominalize(t) {
    var s = t.replace(/[.!?…]+$/, '').trim();
    for (var i = 0; i < END_RULES.length; i++) {
      if (END_RULES[i][0].test(s)) return s.replace(END_RULES[i][0], END_RULES[i][1]).replace(/\s+/g, ' ').trim();
    }
    return s;
  }

  function clip(s, max) {
    if (s.length <= max) return s;
    var cut = s.slice(0, max);
    var idx = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf(','), cut.lastIndexOf('고 '));
    if (idx > max * 0.55) cut = cut.slice(0, idx);
    return cut.replace(/[,·\s]+$/, '') + '…';
  }

  function compress(sentence, max) {
    return clip(reportize(sentence), max || 62);
  }

  function compressLong(sentence, max) {
    return clip(reportize(sentence), max || 160);
  }

  function dedupeJoin(items) {
    var seen = {}, out = [];
    items.forEach(function (t) {
      var k = t.replace(/\s+/g, '').slice(0, 18);
      if (!k || seen[k]) return;
      seen[k] = 1;
      out.push(t);
    });
    return out.join(' · ');
  }

  function extractPrayerCore(sentence) {
    var t = tidy(sentence).replace(/[.!?…]+$/, '');
    t = t.replace(/\s*(기도해\s?주(세요|십시오|시면|시기)|기도\s?부탁(?:드립니다|드려요|해요)?)\s*[.!?…]*$/, '');
    t = t.replace(/^.*?기도제목(?:은|는|이|가)?\s*/, '');
    t = t.replace(/\s*(입니다|이에요|예요|임|라고요|라고)$/, '');
    t = t.replace(/^\s*(제|저희|우리)\s+/, '');
    t = t.replace(/\s*이랑\s*/g, ' · ');
    t = t.replace(/(^|\s)제\s+/g, '$1');
    t = t.replace(/[.!?…]+$/, '');
    return clip(t.replace(/\s{2,}/g, ' ').trim(), 90);
  }

  var VERSE_RE = /([가-힣]{2,4})\s*(\d{1,3})\s*장(?:\s*(\d{1,3})\s*절)?/;

  // 가족 소식이 일·경제 분류에 먹히지 않도록 '가족'을 먼저 본다.
  var HEARD_CATS = [
    { key: 'family', label: '가족·생활 소식', re: /(남편|아내|아들|딸|자녀|아이|어머니|아버지|아드님|따님|며느리|사위|손자|손녀|가족|형제|자매|며느리|사는 것|지내)/ },
    { key: 'health', label: '건강', re: /(아프|병원|수술|치료|통증|디스크|약|몸이|검사|입원|저리|아픈|다쳤)/ },
    { key: 'work', label: '일·경제', re: /(회사|직장|일자리|취업|구직|면접|사업|장사|월급|경제|빚|돈|자리|설비|알바|공부|학교|학원|진로|수능|입시|유치원)/ },
    { key: 'thanks', label: '감사·은혜', re: /(감사|은혜|응답|회복|다행|놓입|위로가|위로를|위로가 됨)/ },
    { key: 'church', label: '교회', re: /(예배|교회|기도회|봉사|구역|목장|수요|새벽|주일)/ },
    { key: 'relation', label: '관계', re: /(다툼|갈등|오해|화해|섭섭)/ },
    { key: 'edu', label: '교육', re: /(학교|공부|진로|수능|입시|학원|유치원)/ }
  ];

  // 마음의 어려움은 요약에서 빠지면 안 되는 항목이다. (제3자 '힘들어해요'는 가족 소식으로 둔다)
  var MOOD_RE = /(외로|불안|두렵|무섭|속상|서운|상처|눈물|힘들(?!어해|어함)|지치|지쳐|답답|막막|걱정|근심|무겁|허전|공허|우울|잠이\s?(안|잘\s?안)|잠을\s?못|마음이\s?(편치|아프|무거|복잡)|마음에\s?걸|마음이\s?잘\s?안\s?놓|놓이지\s?않|기도해도|믿음이|영적|원망)/;
  var PRAYER_RE = /(기도제목|기도\s?부탁|기도해\s?주(세요|십시오|시면|시기)|위해\s?기도|중보기도\s?(부탁|해))/;

  var NEXT_BY_CAT = {
    health: '치료·병원 경과를 다음 연락 때 확인',
    work: '구직·일자리 경과 확인',
    family: '가족 상황 후속 확인',
    faith: '마음 상태를 다음 만남에서 다시 확인',
    thanks: '감사 제목을 교회 나눔 시간에 함께 나누도록 안내',
    church: '예배·모임 참석 여부 확인',
    relation: '관계 회복을 위한 후속 대화',
    edu: '자녀 교육 상황 후속 확인'
  };

  function meaningful(s) {
    var t = tidy(s);
    if (t.length < 8) return false;
    if (/^(감사합니다|감사해요|고맙습니다|반갑습니다|다행입니다|괜찮아요|괜찮습니다)[.!]?$/.test(t)) return false;
    if (/^(그게|그건|그거|그것|제일|가장)\s/.test(t) && t.length < 18) return false;
    // 인사·방문 감사 같은 잡담은 보고서 항목이 아니다.
    if (/(찾아오셔서|찾아와\s?주셔서|와\s?주셔서|앉으세요|어떻게\s?해요?$)/.test(t)) return false;
    if (/^(네|예|아니요|그래요|맞아요)[,.]?$/.test(t)) return false;
    return true;
  }

  function hits(text, re) {
    var m = String(text || '').match(re);
    return m ? m.length : 0;
  }

  function analyze(lines) {
    var minLines = lines.filter(function (l) { return l.speaker === 'minister'; });
    var memLines = lines.filter(function (l) { return l.speaker === 'member'; });
    var minSents = [], memSents = [];
    minLines.forEach(function (l) { splitSentences(l.text).forEach(function (s) { minSents.push(s); }); });
    memLines.forEach(function (l) { splitSentences(l.text).forEach(function (s) { memSents.push(s); }); });
    var allMin = minSents.join(' ');
    var allMem = memSents.join(' ');

    /* --- 1. 실제로 한 사역 --- */
    var acts = [];
    if (/(찾아뵙|찾아\s?와|찾아왔|방문|심방)/.test(allMin)) {
      acts.push('• 심방 — ' + (/(집|가정|자택)/.test(allMin) ? '가정을 찾아뵙고 인사와 안부를 나눔' : '직접 찾아뵙고 인사와 안부를 나눔'));
    }
    var verse = allMin.match(VERSE_RE);
    if (verse) {
      // 말씀은 구절만 남기지 않고 실제로 읽은 본문까지 살린다.
      var vIdx = -1;
      for (var vi = 0; vi < minSents.length; vi++) {
        if (VERSE_RE.test(minSents[vi])) { vIdx = vi; break; }
      }
      var quote = '';
      if (vIdx >= 0) {
        var own = tidy(minSents[vIdx]).replace(verse[0], '').replace(/^[\s,.:·]+/, '');
        var nxt = minSents[vIdx + 1] ? tidy(minSents[vIdx + 1]) : '';
        quote = (nxt && nxt.length >= 12 && !/^(네|예|그래요)/.test(nxt)) ? nxt : own;
      }
      acts.push('• 말씀 — ' + verse[0] + (quote ? ': ' + clip(reportize(quote), 220) : ' 말씀을 읽고 나눔'));
    } else if (/(말씀|성경|본문|봉독|읽어|설교)/.test(allMin)) {
      var wIdx = -1;
      for (var wi = 0; wi < minSents.length; wi++) {
        if (/(말씀|성경|본문|봉독|읽어|설교)/.test(minSents[wi])) { wIdx = wi; break; }
      }
      acts.push('• 말씀 — ' + (wIdx >= 0 ? compressLong(minSents[wIdx], 200) : '성경 말씀을 읽고 나눔'));
    }
    if (/(축복|안수|축도)/.test(allMin)) acts.push('• 축복 — ' + (/안수/.test(allMin) ? '안수와 함께 축복 기도' : '축복 기도'));
    // 이미 한 기도만 적는다. "기도하겠습니다" 같은 약속은 3번 칸으로 보낸다.
    var pIdx = -1;
    for (var pi = 0; pi < minSents.length; pi++) {
      if (/(기도했습니다|기도했어요|기도드렸|통성기도|중보기도했습니다|함께 기도했습니다|함께 기도했어요)/.test(minSents[pi])) { pIdx = pi; break; }
    }
    if (pIdx >= 0) acts.push('• 기도 — ' + compressLong(minSents[pIdx], 200));
    var counsel = [];
    minSents.forEach(function (s) {
      if (counsel.length >= 2) return;
      if (!/(권면|격려|위로|당부|붙드|은혜)/.test(s)) return;
      if (/(하겠습니다|하겠어요|드릴게요)/.test(s)) return;
      if (verse && s.indexOf(verse[0]) >= 0) return;
      if (pIdx >= 0 && s === minSents[pIdx]) return;
      counsel.push(s);
    });
    counsel.forEach(function (s) { acts.push('• 권면 — ' + compressLong(s, 220)); });
    if (/(찬송|찬양|성찬)/.test(allMin)) acts.push('• 예배 — 찬송과 함께 예배');
    if (/(수요예배|주일예배|새벽기도|목장|구역|모임)/.test(allMin)) acts.push('• 안내 — 교회 예배·모임 일정 안내');
    if (!acts.length) acts.push('• 심방 — 성도와 대화를 나눔');
    acts = acts.slice(0, 7);

    /* --- 2. 상대가 말한 핵심: 기도제목·마음의 어려움은 먼저, 빠짐없이 --- */
    var heard = [];
    var usedIdx = {};
    var prayerItems = [];
    memSents.forEach(function (s, idx) {
      if (!PRAYER_RE.test(s)) return;
      usedIdx[idx] = 1;
      var core = extractPrayerCore(s);
      if (core && core.replace(/\s/g, '').length > 1) prayerItems.push(core);
    });
    if (prayerItems.length) heard.push('• [기도제목] ' + dedupeJoin(prayerItems));

    var moods = [];
    memSents.forEach(function (s, idx) {
      if (usedIdx[idx]) return;
      if (!MOOD_RE.test(s)) return;
      moods.push({ s: s, i: idx });
    });
    if (moods.length) {
      var moodPick = moods.sort(function (a, b) { return a.i - b.i; }).slice(0, 6);
      moodPick.forEach(function (x) { usedIdx[x.i] = 1; });
      var moodText = moodPick.map(function (x) { return compressLong(x.s, 160); })
        .filter(Boolean).join(' / ');
      if (moodText) heard.push('• [마음·상황] ' + moodText);
    }

    var buckets = {};
    memSents.forEach(function (s, idx) {
      if (usedIdx[idx] || !meaningful(s)) return;
      var best = null;
      for (var i = 0; i < HEARD_CATS.length; i++) {
        if (HEARD_CATS[i].re.test(s)) { best = HEARD_CATS[i]; break; }
      }
      if (!best) return;
      if (!buckets[best.key]) buckets[best.key] = [];
      buckets[best.key].push({ s: s, i: idx });
    });
    HEARD_CATS.forEach(function (c) {
      var arr = buckets[c.key];
      if (!arr || !arr.length) return;
      var parts = arr.sort(function (a, b) { return a.i - b.i; }).slice(0, 3)
        .map(function (x) { usedIdx[x.i] = 1; return compressLong(x.s, 160); }).filter(Boolean);
      if (!parts.length) return;
      heard.push('• [' + c.label + '] ' + parts.join(' / '));
    });

    // 분류가 애매한 성도 발화도 버리지 않는다.
    var leftovers = [];
    memSents.forEach(function (s, idx) {
      if (usedIdx[idx] || !meaningful(s)) return;
      leftovers.push({ s: s, i: idx });
    });
    if (leftovers.length) {
      heard.push('• [그 밖에 나눈 말] ' + leftovers.slice(0, 8)
        .map(function (x) { return compressLong(x.s, 160); }).join(' / '));
    }
    heard = heard.slice(0, 10);
    if (!heard.length) heard.push('• 대화에서 성도의 상황·기도제목을 확인함');

    /* --- 3. 다음에 할 일 --- */
    var next = [];

    if (prayerItems.length) {
      next.push('• 중보기도 — ' + dedupeJoin(prayerItems) + ' (계속 기도)');
    }
    if (moods.length) {
      next.push('• 마음 돌봄 — 다음 연락 때 마음 상태와 기도 응답을 다시 나누기');
    }

    var COMMIT = [
      { re: /연락/, out: '직접 연락드리기로 함' },
      { re: /(방문|심방|찾아뵙|오겠)/, out: '다음에 다시 방문하기로 함' },
      { re: /(여쭤|알아보|연결|소개)/, out: '지인·교회 연결을 확인하기로 함' },
      { re: /(수요|주일|새벽|예배|모임)/, out: '예배 때 만나기로 함' },
      { re: /기도/, out: '계속 중보기도하기로 함' }
    ];
    var FUTURE_RE = /(겠습니다|겠어요|ㄹ게요|할게요|드릴게요|보겠|볼게요|오겠|뵙)/;
    var added = {};
    minSents.forEach(function (s) {
      if (!FUTURE_RE.test(s)) return;
      COMMIT.forEach(function (c) {
        if (c.re.test(s) && !added[c.out]) { added[c.out] = 1; next.push('• ' + c.out); }
      });
    });

    HEARD_CATS.forEach(function (c) {
      if (buckets[c.key] && NEXT_BY_CAT[c.key]) next.push('• ' + NEXT_BY_CAT[c.key]);
    });

    // 중보기도 항목이 이미 있으면 "계속 기도" 약속 줄은 겹치므로 뺀다.
    if (next.some(function (l) { return l.indexOf('• 중보기도') === 0; })) {
      next = next.filter(function (l) { return l !== '• 계속 중보기도하기로 함'; });
    }

    // 비슷한 일이 겹치지 않게 (중보기도/계속 기도 등)
    var seen = {};
    next = next.filter(function (line) {
      var k = line.replace(/[^가-힣]/g, '').slice(-8);
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    }).slice(0, 7);
    if (!next.length) next.push('• 다음 심방 일정을 잡고 안부 확인');

    return {
      s1: acts.join('\n'),
      s2: heard.join('\n'),
      s3: next.join('\n'),
      meta: { verse: verse ? verse[0] : '', cats: Object.keys(buckets) }
    };
  }

  /* --------------------------------------------------------- AI engines */

  var AI = {
    onDevice: null,          // {kind:'prompt'|'summarizer', api}
    onDeviceState: 'unknown',// available | downloadable | unavailable | unknown
    last: 'local',
    token: 0
  };

  var AI_SYSTEM =
    '당신은 한국 교회 교역자를 돕는 심방 기록 정리 도우미입니다. '+
    '제공된 전사문에 있는 사실만 사용하고, 없는 내용을 만들지 마세요. '+
    '전사문에서 교역자 발화는 "교역자:", 성도 발화는 "성도:"로 표시됩니다. '+
    '가장 중요한 원칙: 성도가 나눈 마음의 어려움(외로움·불안·걱정·상처·눈물·영적 갈급함)과 구체적 기도제목, '+
    '가족·자녀·배우자·부모님 소식과 생활 근황(공부·진로·직장·건강 등)은 절대 줄이거나 생략하지 마세요. 감정과 근황도 사실의 일부입니다. '+
    '다음 JSON만 출력하세요: {"acts":["..."],"heard":["..."],"next":["..."]} '+
    'acts는 교역자가 실제로 한 사역(심방·기도·말씀·권면·축복·안내) 2~4개, '+
    'heard는 성도가 말한 내용을 3~7개로, 각 항목 앞에 [기도제목], [마음·상황], [가족·생활 소식], [건강], [일·경제], [감사·은혜], [교회] 중 하나를 붙이세요. 기도제목은 빠짐없이 그대로 살립니다. '+
    'next는 교역자가 약속한 후속 행동과 필요한 다음 단계 2~5개이며, 중보기도할 제목을 반드시 포함합니다. '+
    '각 항목은 90자 이내의 한국어 평서문으로, 불릿 기호 없이 문장만 쓰세요. '+
    '문체는 보고서 서술체(~하였음, ~권면함, ~안내함, ~요청함, ~하고 있음)로 쓰고, "~거예요/~주세요/~해요/~거든요" 같은 구어체 어미는 절대 쓰지 마세요.';

  function buildTranscript(limit) {
    var all = state.lines.map(function (l) {
      return (l.speaker === 'member' ? '성도' : '교역자') + ': ' + l.text;
    }).join('\n');
    if (all.length <= limit) return all;
    var head = Math.floor(limit * 0.6), tail = limit - head - 8;
    return all.slice(0, head) + '\n…(중간 생략)…\n' + all.slice(-tail);
  }

  function userPrompt(transcript) {
    return '전사문:\n' + transcript + '\n\n위 전사문으로 세 칸 보고서 초안을 JSON으로 만드세요.';
  }

  function extractJson(text) {
    var t = String(text || '').trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    var a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) t = t.slice(a, b + 1);
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  function toArr(v) {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string' && v.trim()) return [v];
    return [];
  }

  function cleanItem(s) {
    return String(s || '')
      .replace(/^\s*(?:[-*•·]|\d+[.)])\s*/, '')
      .replace(/^["“'‘]|["”'’]$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function toBullets(arr, max) {
    var seen = {};
    return toArr(arr).map(function (x) { return reportize(cleanItem(x)); }).filter(function (t) {
      if (!t || t.length < 2) return false;
      var k = t.slice(0, 16);
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    }).slice(0, max || 5).map(function (t) { return '• ' + t; }).join('\n');
  }

  function parseAiDraft(text) {
    var d = extractJson(text);
    if (!d) return null;
    var acts = d.acts || d.act || d['실제로 한 사역'] || d.ministry;
    var heard = d.heard || d.core || d['상대가 말한 핵심'] || d.member;
    var next = d.next || d.todo || d['다음에 할 일'] || d.followup;
    if (!toArr(acts).length && !toArr(heard).length && !toArr(next).length) return null;
    return { acts: toArr(acts), heard: toArr(heard), next: toArr(next) };
  }

  function mergeAiDraft(local, ai) {
    var s1 = toBullets(ai.acts, 4) || local.s1;
    var s2 = toBullets(ai.heard, 7) || local.s2;
    var s3 = toBullets(ai.next, 5) || local.s3;

    // AI가 기도제목·마음·가족 소식을 흘려도 로컬 초안의 해당 줄은 반드시 남긴다.
    var localLines = String(local.s2 || '').split('\n');
    function lineOf(prefix) {
      for (var i = 0; i < localLines.length; i++) {
        if (localLines[i].indexOf(prefix) === 0) return localLines[i];
      }
      return '';
    }
    var out = s2.split('\n').filter(Boolean);
    var joined = out.join(' ');
    [['• [기도제목]', '기도제목'], ['• [마음·상황]', '마음'], ['• [가족·생활 소식]', '가족']].forEach(function (pair) {
      var line = lineOf(pair[0]);
      if (line && joined.indexOf(pair[1]) < 0) {
        out.unshift(line);
        joined += ' ' + line;
      }
    });
    s2 = out.join('\n');

    if (String(local.s3 || '').indexOf('중보기도') >= 0 && s3.indexOf('중보기도') < 0) {
      var prayerLine = String(local.s3).split('\n').filter(function (l) {
        return l.indexOf('• 중보기도') === 0;
      })[0];
      if (prayerLine) s3 = prayerLine + '\n' + s3;
    }

    return { s1: s1, s2: s2, s3: s3 };
  }

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
      promise.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }

  async function availabilityOf(api) {
    try {
      if (typeof api.availability === 'function') return await api.availability();
      if (typeof api.capabilities === 'function') return await api.capabilities();
    } catch (e) { /* 아래에서 unavailable 처리 */ }
    return 'unavailable';
  }

  function normAvail(v) {
    var s = String(v || '').toLowerCase();
    if (s === 'available' || s === 'readily') return 'available';
    if (s === 'downloadable' || s === 'after-download' || s === 'downloading' || s === 'starting') return 'downloadable';
    return 'unavailable';
  }

  async function detectOnDevice() {
    var reports = [];
    if (window.LanguageModel) reports.push({ kind: 'prompt', api: window.LanguageModel });
    if (window.Summarizer) reports.push({ kind: 'summarizer', api: window.Summarizer });
    var best = 'unavailable';
    for (var i = 0; i < reports.length; i++) {
      var st = normAvail(await availabilityOf(reports[i].api));
      if (st === 'available') { AI.onDevice = reports[i]; AI.onDeviceState = 'available'; break; }
      if (st === 'downloadable') best = 'downloadable';
    }
    if (!AI.onDevice) AI.onDeviceState = best;
    renderAiStatus();
  }

  function renderAiStatus() {
    var chip = $('#aiChip'), txt = $('#aiDetect');
    if (!chip || !txt) return;
    if (AI.onDeviceState === 'available') {
      chip.className = 'ai-chip ok';
      chip.textContent = '사용 가능';
      txt.textContent = '이 브라우저의 내장 AI(온디바이스)를 먼저 씁니다. 전사문은 기기 밖으로 나가지 않습니다.';
    } else if (AI.onDeviceState === 'downloadable') {
      chip.className = 'ai-chip';
      chip.textContent = '모델 미설치';
      txt.textContent = '내장 AI 모델이 아직 설치되지 않았습니다. 로컬 한국어 엔진으로 정리합니다.';
    } else if (AI.onDeviceState === 'unavailable') {
      chip.className = 'ai-chip off';
      chip.textContent = '없음';
      txt.textContent = '이 브라우저에는 내장 AI가 없습니다(iOS Safari 등). 로컬 한국어 엔진으로 정리합니다.';
    } else {
      chip.className = 'ai-chip';
      chip.textContent = '확인 중';
      txt.textContent = '내장 AI를 확인하는 중…';
    }
    var sm = $('#aiSummaryState');
    if (sm) {
      sm.textContent = AI.onDeviceState === 'available' ? '온디바이스 AI 우선' : '기본: 로컬 한국어 엔진';
    }
  }

  async function runOnDevice(transcript) {
    var api = AI.onDevice;
    if (!api) throw new Error('no-ondevice');
    if (api.kind === 'prompt') {
      var session = await api.api.create({
        initialPrompts: [{ role: 'system', content: AI_SYSTEM }]
      });
      try {
        var out = await withTimeout(Promise.resolve(session.prompt(userPrompt(transcript))), 45000);
        var text = typeof out === 'string' ? out : (out && (out.response || out.text)) || '';
        var parsed = parseAiDraft(text);
        if (!parsed) throw new Error('ondevice-parse');
        return parsed;
      } finally {
        try { session.destroy(); } catch (e) {}
      }
    }
    // Summarizer 폴백: 요점을 뽑아 세 칸으로 나눈다.
    var sum;
    try {
      sum = await api.api.create({
        type: 'key-points', format: 'plain-text', length: 'short', outputLanguage: 'ko',
        sharedContext: '한국 교회 심방 대화. 교역자가 한 사역, 성도의 기도제목·상황, 다음에 할 일.'
      });
    } catch (e) {
      sum = await api.api.create({ type: 'key-points' });
    }
    try {
      var summary = await withTimeout(Promise.resolve(sum.summarize(transcript)), 45000);
      return mapSummaryToDraft(summary);
    } finally {
      try { sum.destroy(); } catch (e) {}
    }
  }

  function mapSummaryToDraft(text) {
    var rows = String(text || '').split('\n').map(function (l) { return cleanItem(l); }).filter(Boolean);
    if (!rows.length) throw new Error('summary-empty');
    var acts = [], heard = [], next = [];
    rows.forEach(function (l) {
      if (/(연락|방문|심방|다음\s?(주|에)|예정|약속|확인|기도하겠)/.test(l)) next.push(l);
      else if (PRAYER_RE.test(l)) heard.push('[기도제목] ' + l);
      else if (MOOD_RE.test(l)) heard.push('[마음·상황] ' + l);
      else if (/(아들|딸|자녀|남편|아내|어머니|아버지|가족|손자|손녀)/.test(l)) heard.push('[가족·생활 소식] ' + l);
      else if (/(아프|병원|수술|치료|통증)/.test(l)) heard.push('[건강] ' + l);
      else if (/(감사|은혜|위로|놓임)/.test(l)) heard.push('[감사·은혜] ' + l);
      else heard.push(l);
    });
    return { acts: acts.slice(0, 4), heard: heard.slice(0, 7), next: next.slice(0, 5) };
  }

  function pickEngine() {
    // 비용 0원 · 외부 전송 0: 브라우저 내장 AI가 준비된 경우에만 쓴다.
    if (AI.onDeviceState === 'available' && AI.onDevice) {
      return { key: 'ondevice', label: '온디바이스 AI', run: function () { return runOnDevice(buildTranscript(6000)); } };
    }
    return null;
  }

  function setEngine(kind, status) {
    var b = $('#engineBadge'), n = $('#engineNote');
    if (!b || !n) return;
    AI.last = kind;
    b.className = 'engine-badge' + (kind === 'local' ? '' : ' ai');
    b.textContent = kind === 'ondevice' ? '온디바이스 AI' : '로컬 한국어 엔진';
    if (status === 'busy') {
      n.textContent = 'AI로 다듬는 중입니다. 로컬 초안을 먼저 표시했습니다. 결과가 오면 초안을 바꿉니다.';
    } else if (status === 'failed') {
      n.textContent = 'AI 정리를 쓰지 못해 로컬 초안을 유지했습니다. 필요하면 아래에서 다시 만들 수 있습니다.';
    } else if (status === 'done-ai') {
      n.textContent = 'AI가 정리한 초안입니다. 사실과 다른 부분은 그 자리에서 고치세요.';
    } else {
      n.textContent = '자동 초안입니다. 사실과 다른 부분은 그 자리에서 고치세요. 고친 내용이 그대로 복사됩니다.';
    }
  }

  async function goDraft(keepMeta) {
    if (!state.lines.length) { toast('발화가 없습니다. 한 줄 이상 추가해 주세요.'); return; }
    var local = applyPins(analyze(state.lines));
    applyDraft(local, keepMeta);
    showStep(3);
    setEngine('local', '');

    var engine = pickEngine();
    if (!engine) return;
    var token = ++AI.token;
    setEngine('local', 'busy');
    try {
      var ai = await engine.run();
      if (token !== AI.token) return;
      var untouched = ['s1', 's2', 's3'].every(function (k) { return $('#' + k).value === state.draft[k]; });
      if (!untouched) {
        setEngine('local', '');
        toast('AI 초안이 준비됐지만, 직접 고친 내용이 있어 그대로 두었습니다.');
        return;
      }
      var merged = applyPins(mergeAiDraft(local, ai));
      applyDraft(merged, true);
      setEngine(engine.key, 'done-ai');
      toast(engine.label + '로 초안을 정리했습니다.');
    } catch (e) {
      if (token !== AI.token) return;
      setEngine('local', 'failed');

    }
  }

  /* ------------------------------------------------------------ report ui */

  function syncReport() {
    state.report.name = $('#fName').value.trim();
    state.report.date = $('#fDate').value;
    state.report.form = $('#fForm').value;
    state.report.minister = $('#fMinister').value.trim();
    state.report.s1 = $('#s1').value;
    state.report.s2 = $('#s2').value;
    state.report.s3 = $('#s3').value;
    $('#c1').textContent = state.report.s1.length + '자';
    $('#c2').textContent = state.report.s2.length + '자';
    $('#c3').textContent = state.report.s3.length + '자';
    renderPreview();
    growReport();
    var hasAny = !!(state.report.s1.trim() || state.report.s2.trim() || state.report.s3.trim());
    $('#copyBtn').disabled = !(hasAny && $('#reviewed').checked);
  }

  function growReport() {
    ['#s1', '#s2', '#s3'].forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = (el.scrollHeight + 4) + 'px';
    });
  }

  function buildReport() {
    var r = state.report;
    var meta = [];
    if (r.date) meta.push('심방 일시: ' + r.date + weekdayOf(r.date));
    if (r.name) meta.push('대상: ' + r.name);
    if (r.form) meta.push('심방 형태: ' + r.form);
    if (r.minister) meta.push('심방자: ' + r.minister);
    var body =
      '1. 실제로 한 사역\n' + (r.s1.trim() || '(없음)') + '\n\n' +
      '2. 상대가 말한 핵심\n' + (r.s2.trim() || '(없음)') + '\n\n' +
      '3. 다음에 할 일\n' + (r.s3.trim() || '(없음)');
    return '심방 사역보고서\n\n' + (meta.length ? meta.join('\n') + '\n\n' : '') + body;
  }

  function putBody(el, text) {
    el.innerHTML = '';
    var lines = String(text || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    if (!lines.length) {
      var p0 = document.createElement('p');
      p0.className = 'rc-empty';
      p0.textContent = '아직 내용이 없습니다.';
      el.appendChild(p0);
      return;
    }
    lines.forEach(function (l) {
      var p = document.createElement('p');
      if (/^[•·\-]/.test(l)) {
        p.className = 'rc-bullet';
        p.textContent = l.replace(/^[•·\-]\s*/, '');
      } else {
        p.className = 'rc-text';
        p.textContent = l;
      }
      el.appendChild(p);
    });
  }

  function renderPreview() {
    var r = state.report;
    var d = $('#rcDate'), n = $('#rcName'), f = $('#rcForm'), m = $('#rcMinister');
    if (!d) return;
    d.textContent = r.date ? r.date + weekdayOf(r.date) : '—';
    n.textContent = r.name || '—';
    f.textContent = r.form || '—';
    m.textContent = r.minister || '—';
    putBody($('#rcS1'), r.s1);
    putBody($('#rcS2'), r.s2);
    putBody($('#rcS3'), r.s3);
  }

  function applyDraft(draft, keepMeta) {
    state.draft = { s1: draft.s1, s2: draft.s2, s3: draft.s3 };
    if (!keepMeta) {
      state.report.name = $('#fName').value.trim();
      state.report.form = $('#fForm').value;
      state.report.minister = $('#fMinister').value.trim();
      if (!$('#fDate').value) $('#fDate').value = todayVal();
      state.report.date = $('#fDate').value;
    }
    $('#s1').value = draft.s1;
    $('#s2').value = draft.s2;
    $('#s3').value = draft.s3;
    state.report.s1 = draft.s1;
    state.report.s2 = draft.s2;
    state.report.s3 = draft.s3;
    $('#reviewed').checked = false;
    syncReport();
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        ok ? resolve() : reject(new Error('copy failed'));
      } catch (e) { reject(e); }
    });
  }

  /* ------------------------------------------------------------ feedback */

  function updateFb() {
    var f = state.feedback;
    $$('[data-fb]').forEach(function (b) {
      var key = b.getAttribute('data-fb');
      b.classList.toggle('on', f[key] === b.getAttribute('data-v'));
    });
    $('#fbCopy').disabled = !(f.input && f.speaker && f.fix);
  }

  function fbText() {
    var f = state.feedback;
    return '[심방 사역보고서 시험판 사용감]\n' +
      '· 녹음·입력: ' + f.input + '\n' +
      '· 화자 구분: ' + f.speaker + '\n' +
      '· 초안 수정: ' + f.fix + '\n' +
      '(심방 내용은 담기지 않았습니다)';
  }

  /* --------------------------------------------------------------- wipe */

  function destroyAll() {
    stopRecording({ discard: true });
    stopStt();
    stopMeter();
    clearAudio();
    AI.token++;
    setEngine('local', '');
    renderAiStatus();
    state.chunks = [];
    state.lines = [];
    state.seq = 0;
    state.recStart = 0;
    state.copied = '';
    state.draft = { s1: '', s2: '', s3: '' };
    state.report = { name: '', date: '', form: '', minister: '', s1: '', s2: '', s3: '' };
    state.pins = { s1: [], s2: [], s3: [] };
    state.feedback = { input: '', speaker: '', fix: '' };

    $('#lineList').innerHTML = '';
    $('#liveLines').innerHTML = '<p class="empty">아직 전사된 내용이 없습니다. 녹음을 시작하면 여기에 쌓입니다.</p>';
    $('#liveCount').textContent = '0줄';
    $('#recClock').textContent = '00:00';
    $('#recState').textContent = '대기 중';
    $('#liveInterim').textContent = '';
    $('#transcriptInput').value = '';
    $('#txtInput').value = '';
    $('#audioInput').value = '';

    ['#fName', '#fMinister', '#s1', '#s2', '#s3'].forEach(function (sel) { $(sel).value = ''; });
    $('#fForm').value = '';
    $('#fDate').value = todayVal();
    $('#reviewed').checked = false;
    if ($('#pinSummary')) $('#pinSummary').textContent = '';
    state.report.date = todayVal();
    syncReport();
    $('#copiedText').textContent = '';
    $('#c1').textContent = '0자';
    $('#c2').textContent = '0자';
    $('#c3').textContent = '0자';
    $('#fbCopy').disabled = true;
    updateFb();
    setRecUi(false);
    $('#recNext').disabled = true;
    $('#fileNext').disabled = false;
    $('#fileNextHint').textContent = '전사문이나 녹음 파일 중 하나는 있어야 합니다.';
    showStep(1);
  }

  /* ---------------------------------------------------------------- pwa */

  var installPrompt = null;

  function supportsServiceWorker() {
    if (!('serviceWorker' in navigator)) return false;
    // localhost · 127.0.0.1 은 보안 컨텍스트로 취급된다.
    return location.protocol === 'https:' ||
      location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  }

  function registerShell() {
    if (!supportsServiceWorker()) return;
    var go = function () {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(function () {
        /* 오프라인 캐시가 없어도 앱은 그대로 동작한다. 사용자 데이터와는 무관. */
      });
    };
    if (document.readyState === 'complete') go();
    else window.addEventListener('load', go, { once: true });
  }

  function wireInstall() {
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      installPrompt = e;
      $('#installBtn').hidden = false;
    });
    $('#installBtn').addEventListener('click', function () {
      if (!installPrompt) return;
      installPrompt.prompt();
      installPrompt.userChoice.then(function () {
        installPrompt = null;
        $('#installBtn').hidden = true;
      }).catch(function () {
        installPrompt = null;
        $('#installBtn').hidden = true;
      });
    });
    window.addEventListener('appinstalled', function () {
      installPrompt = null;
      $('#installBtn').hidden = true;
    });
  }

  /* --------------------------------------------------------------- wire */

  function wire() {
    $$('.tab').forEach(function (t) {
      t.addEventListener('click', function () { selectTab(t); });
    });

    // 녹음
    $('#recBtn').addEventListener('click', function () {
      if (state.recording) stopRecording(); else startRecording();
    });
    $('#recNext').addEventListener('click', function () {
      if (state.recording) stopRecording();
      showStep(2);
    });
    $('#sttToggle').addEventListener('change', function () {
      state.sttOn = this.checked;
      $('#sttPrivacy').hidden = !this.checked;
      if (!this.checked) {
        stopStt();
        setSttNote('실시간 받아쓰기를 껐습니다. 녹음만 되고, 정지 후 전사문을 붙여넣거나 직접 입력할 수 있습니다.', false);
      } else if (state.sttBlocked) {
        setSttNote('받아쓰기가 이 브라우저에서 막혔습니다. 녹음은 계속됩니다.', true);
      } else {
        setSttNote('실시간 받아쓰기를 켰습니다. 인식 결과는 화자 구분 없이 쌓입니다.');
        if (state.recording) startStt();
      }
    });

    // 파일
    $('#audioInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      if (!/^audio\//.test(f.type) && !/\.(m4a|mp3|wav|aac|ogg|webm)$/i.test(f.name)) {
        toast('오디오 파일이 아닙니다.'); this.value = ''; return;
      }
      setAudio({ url: URL.createObjectURL(f), name: f.name, size: f.size, mime: f.type || '' });
      toast('오디오를 메모리에 올렸습니다. 이 화면을 닫으면 사라집니다.');
    });
    $('#audioDrop').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#audioInput').click(); }
    });
    $('#txtInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () {
        $('#transcriptInput').value = String(reader.result || '');
        $('#fileNext').disabled = false;
        $('#fileNextHint').textContent = '전사문을 넣었습니다. 필요하면 위에서 고친 뒤 넘어가세요.';
        toast('.txt를 불러왔습니다 (메모리에만).');
      };
      reader.readAsText(f, 'utf-8');
    });
    $('#fileNext').addEventListener('click', function () {
      var raw = $('#transcriptInput').value.trim();
      if (!raw && !state.audio) { toast('전사문을 붙여넣거나 녹음 파일을 올려 주세요.'); return; }
      if (raw) {
        if (!loadTranscript(raw)) return;
      }
      showStep(2);
    });

    // 데모
    $('#demoLoad').addEventListener('click', function () {
      if (!loadTranscript(DEMO)) { toast('가상 대화를 불러오지 못했습니다.'); return; }
      showStep(2);
      toast('가상 대화 ' + state.lines.length + '줄을 불러왔습니다. 화자를 확인하세요.');
    });

    // step 2
    $('#back1').addEventListener('click', function () { showStep(1); });
    $('#addText').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addFromInput(); }
    });
    $('#addBtn').addEventListener('click', addFromInput);
    $$('[data-add-speaker]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.addSpeaker = b.getAttribute('data-add-speaker');
        $$('[data-add-speaker]').forEach(function (x) { x.classList.toggle('on', x === b); });
        $('#addText').focus();
      });
    });
    $('#draftBtn').addEventListener('click', function () {
      if (!state.lines.length) { toast('발화가 없습니다. 한 줄 이상 추가해 주세요.'); return; }
      goDraft(false);
    });

    // step 3
    ['#fName', '#fDate', '#fForm', '#fMinister', '#s1', '#s2', '#s3'].forEach(function (sel) {
      $(sel).addEventListener('input', syncReport);
      $(sel).addEventListener('change', syncReport);
    });
    $('#reviewed').addEventListener('change', syncReport);
    $('#back2').addEventListener('click', function () { showStep(2); });
    $('#printBtn').addEventListener('click', function () {
      syncReport();
      try { window.print(); } catch (e) { toast('이 브라우저에서는 인쇄를 열 수 없습니다.'); }
    });
    $('#redraftBtn').addEventListener('click', function () {
      var edited = ['s1', 's2', 's3'].some(function (k) {
        return $('#' + k).value !== state.draft[k];
      });
      if (edited) {
        openModal({
          title: '초안을 다시 만들까요?',
          body: '직접 고친 세 칸 내용이 화자 기준 초안으로 바뀝니다. 필요한 문장은 먼저 복사해 두세요.',
          ok: '다시 만들기',
          onOk: function () { closeModal(); goDraft(true); }
        });
      } else {
        goDraft(true);
      }
    });
    $('#copyBtn').addEventListener('click', function () {
      syncReport();
      var text = buildReport();
      copyText(text).then(function () {
        state.copied = text;
        showStep(4);
        toast('보고서를 복사했습니다.');
      }).catch(function () {
        toast('복사가 막혔습니다. 미리보기에서 직접 선택해 복사하세요.');
      });
    });
    $('#copyAgain').addEventListener('click', function () {
      copyText(state.copied).then(function () { toast('다시 복사했습니다.'); })
        .catch(function () { toast('복사가 막혔습니다.'); });
    });
    $('#back3').addEventListener('click', function () { showStep(3); });

    // step 4 feedback
    $$('[data-fb]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.feedback[b.getAttribute('data-fb')] = b.getAttribute('data-v');
        updateFb();
      });
    });
    $('#fbCopy').addEventListener('click', function () {
      copyText(fbText()).then(function () { toast('사용감 문구를 복사했습니다. 내용은 담기지 않았습니다.'); })
        .catch(function () { toast('복사가 막혔습니다.'); });
    });

    // wipe
    $('#wipeBtn').addEventListener('click', function () {
      openModal({
        title: '원자료를 모두 삭제할까요?',
        body: '녹음 파일·오디오 버퍼·전사문·세 칸 초안·복사본이 이 화면과 브라우저 메모리에서 즉시 사라집니다. 복사하지 않은 보고서는 되돌릴 수 없고, 저장된 사본은 없습니다.',
        ok: '모두 삭제',
        onOk: function () {
          closeModal();
          destroyAll();
          toast('원자료를 모두 삭제했습니다. 저장된 사본은 없습니다.');
        }
      });
    });
    $('#modalCancel').addEventListener('click', closeModal);
    $('#modalOk').addEventListener('click', function () {
      var fn = $('#modal')._onOk;
      if (typeof fn === 'function') fn();
    });
    $('#modal').addEventListener('click', function (e) {
      if (e.target === this) closeModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !$('#modal').hidden) closeModal();
    });

    window.addEventListener('beforeunload', function (e) {
      if (state.recording) {
        e.preventDefault();
        e.returnValue = '녹음 중입니다. 창을 닫으면 녹음이 사라집니다.';
        return e.returnValue;
      }
      if (state.lines.length || state.report.s1 || state.report.s2 || state.report.s3) {
        e.preventDefault();
        e.returnValue = '저장되지 않은 심방 자료가 있습니다. 창을 닫으면 사라집니다.';
        return e.returnValue;
      }
    });

    window.addEventListener('resize', function () { if (state.step === 3) growReport(); });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.recording) lockScreen();
    });
  }

  function pinLabel(key) {
    return key === 's1' ? '1. 실제로 한 사역' : key === 's2' ? '2. 상대가 말한 핵심' : '3. 다음에 할 일';
  }

  function isPinned(text, key) {
    var t = reportize(text);
    return state.pins[key].some(function (x) { return x === t; });
  }

  function updatePinsUi() {
    var n = state.pins.s1.length + state.pins.s2.length + state.pins.s3.length;
    var el = $('#pinSummary');
    if (el) el.textContent = n ? '담은 발화 ' + n + '개' : '';
  }

  function addPin(line, key, btn) {
    var text = reportize(line.text);
    if (!text) return;
    if (isPinned(text, key)) return;
    state.pins[key].push(text);
    var field = $('#' + key);
    var cur = field.value.replace(/\s+$/, '');
    if (cur.indexOf(text.slice(0, 12)) < 0) {
      field.value = (cur ? cur + '\n' : '') + '• ' + text;
    }
    state.report[key] = field.value;
    btn.classList.add('done');
    btn.textContent = '✓ 담김';
    btn.disabled = true;
    updatePinsUi();
    syncReport();
    toast(pinLabel(key) + ' 칸에 담았습니다.');
  }

  function applyPins(draft) {
    ['s1', 's2', 's3'].forEach(function (k) {
      var list = state.pins[k] || [];
      if (!list.length) return;
      var base = String(draft[k] || '');
      list.forEach(function (t) {
        if (base.indexOf(t.slice(0, 12)) >= 0) return;
        base = base ? base + '\n• ' + t : '• ' + t;
      });
      draft[k] = base;
    });
    return draft;
  }

  function addFromInput() {
    var el = $('#addText');
    var t = el.value.trim();
    if (!t) return;
    addLine(state.addSpeaker, t, true);
    el.value = '';
    renderLines();
    el.focus();
  }

  /* ---------------------------------------------------------------- demo */

  var DEMO = [
    '화자 1: 이렇게 집까지 찾아뵙게 되어서 반갑습니다. 요즘 몸은 좀 어떠세요?',
    '화자 2: 목사님, 이렇게 찾아오셔서 어떻게 해요. 앉으세요.',
    '화자 1: 지난번에 허리가 안 좋다고 하셨잖아요. 병원에는 다녀오셨어요?',
    '화자 2: 지난주에 병원에 갔는데 허리 디스크가 조금 있다고 하더라고요. 물리치료를 다니고 있어요.',
    '화자 1: 많이 불편하시겠어요. 통증은 좀 덜하세요?',
    '화자 2: 앉아 있을 때는 괜찮은데 오래 서 있으면 다리가 저려요. 약을 먹으니까 조금 나아졌어요.',
    '화자 1: 다행입니다. 혼자 계시니까 걱정이 많으실 것 같아요. 아드님 소식은 어떠세요?',
    '화자 2: 아들이 올해 초에 회사를 그만두고 계속 준비한다고 하는데 아직 자리를 못 잡았어요. 그게 제일 마음에 걸립니다.',
    '화자 2: 요즘은 아들 일 때문에 마음이 무겁고, 기도해도 마음이 잘 안 놓여요.',
    '화자 1: 마음이 많이 무거우시겠습니다. 아드님이 어떤 일을 하고 싶어 하시는지 여쭤봐도 될까요?',
    '화자 2: 전에 하던 설비 쪽 일을 다시 하고 싶은데 나이가 있으니까 쉽지 않다고 하더라고요.',
    '화자 1: 가족들은 다들 지내시나요?',
    '화자 2: 딸네 아이가 중학생인데 게임만 하고 공부를 안 해서 딸이 힘들어해요. 그것도 걱정입니다.',
    '화자 1: 제가 아는 분 중에 그쪽 일 하시는 집사님이 계셔서 한번 여쭤볼게요. 그리고 기도제목으로 올려서 함께 기도하겠습니다.',
    '화자 2: 정말 감사합니다. 목사님, 제 기도제목은 아들 취업이랑 제 허리 치료입니다.',
    '화자 1: 네, 꼭 기도하겠습니다. 지금까지 살아오신 것도 하나님 은혜였고, 앞으로도 그 은혜가 있으실 거예요.',
    '화자 1: 마태복음 11장 28절 말씀을 읽어 드릴게요. 수고하고 무거운 짐 진 자들아 다 내게로 오라 내가 너희를 쉬게 하리라.',
    '화자 2: 이 말씀이 참 위로가 됩니다. 요즘 밤에 잠이 잘 안 와서 혼자 걱정을 많이 했거든요.',
    '화자 1: 마음이 무거우실 때마다 이 말씀 붙드시고, 저한테도 편하게 연락 주세요. 제가 기도하고 또 오겠습니다.',
    '화자 2: 네, 목사님 덕분에 마음이 많이 놓입니다. 교회 수요예배도 다시 나가 보려고요.',
    '화자 1: 좋습니다. 제가 수요일 저녁에 교회에서 뵙고, 다음 주에는 다시 방문드리겠습니다. 함께 기도하겠습니다.',
    '화자 2: 감사합니다. 바쁘신데 와 주셔서 정말 감사해요.'
  ].join('\n');

  /* ---------------------------------------------------------------- init */

  function init() {
    $('#fDate').value = todayVal();
    state.report.date = $('#fDate').value;
    initSttUi();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { if (state.step === 3) growReport(); });
    }
    wire();
    wireInstall();
    registerShell();
    detectOnDevice();
    showStep(1);
    setRecUi(false);
    syncReport();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
