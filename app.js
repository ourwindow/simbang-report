/* 심방 사역보고서 시험판 v0.6
 * 모든 처리는 브라우저 메모리에서만. 서버 전송·localStorage/sessionStorage 저장 없음.
 * 오디오는 이 기기 안에서 무료 음성인식(Whisper)으로 글자로 옮긴다. 음성은 전송되지 않는다.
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
    loadedRaw: '',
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

  var UA = navigator.userAgent || '';
  var IS_IOS = /iPad|iPhone|iPod/.test(UA) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var IS_MOBILE = IS_IOS || /Android|Mobile/i.test(UA);

  var AUDIO_EXT = /\.(m4a|m4b|m4r|mp4|mp3|wav|wave|aac|ogg|oga|opus|flac|webm|weba|3gp|amr|caf|aif|aiff)$/i;

  /* 폰에서 올리는 파일은 종류 표시(MIME)가 비어 있거나 틀린 경우가 많다.
     확실히 오디오가 아닌 것(사진·PDF 등)만 막고, 나머지는 그대로 시도한다. */
  function clearlyNotAudio(f) {
    var t = String((f && f.type) || '').toLowerCase();
    if (/^image\//.test(t)) return true;
    if (/^text\//.test(t)) return true;
    if (/^application\/(pdf|zip|x-zip|msword|vnd\.|epub)/.test(t)) return true;
    if (/^video\//.test(t) && !/^video\/(mp4|3gpp|quicktime)/.test(t)) return true;
    if (!t && /\.(jpg|jpeg|png|gif|heic|pdf|txt|docx?|xlsx?|pptx?)$/i.test(String(f.name || ''))) return true;
    return false;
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
      var el = $(sel);
      if (el) el.hidden = (i + 1) !== n;
    });
    // 화면 단계는 4개, 위쪽 진행 표시는 3칸이다. (처리 중과 보고서를 한 칸으로 묶는다)
    var nav = n === 1 ? 1 : (n === 2 || n === 3) ? 2 : 3;
    $$('.steps li').forEach(function (li) {
      var s = Number(li.getAttribute('data-step'));
      li.classList.toggle('on', s === nav);
      li.classList.toggle('done', s < nav);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (n === 3) {
      syncReport();
      requestAnimationFrame(growReport);
    }
    if (n === 4) {
      var c = $('#copiedText');
      if (c) c.textContent = state.copied;
    }
  }

  /* ----------------------------------------------------------- recording */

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
    var m = $('#meter');
    if (m) m.classList.remove('live');
    $$('#meter i').forEach(function (b) { b.style.height = '14%'; b.style.opacity = ''; });
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (e) { }
      state.audioCtx = null;
    }
    state.analyser = null;
  }

  function lockScreen() {
    if (!('wakeLock' in navigator) || state.wakeLock) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      state.wakeLock = lock;
      lock.addEventListener('release', function () { state.wakeLock = null; });
    }).catch(function () { });
  }

  function releaseLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (e) { }
      state.wakeLock = null;
    }
  }

  function pickMime() {
    if (!window.MediaRecorder) return '';
    // 아이폰 사파리는 mp4(aac)로만 녹음한다. 되는 형식을 먼저 고른다.
    var cands = IS_IOS
      ? ['audio/mp4', 'audio/mp4;codecs=mp4a.40.2', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm']
      : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/ogg'];
    for (var i = 0; i < cands.length; i++) {
      try { if (MediaRecorder.isTypeSupported(cands[i])) return cands[i]; } catch (e) { }
    }
    return '';
  }

  function stopStream() {
    if (!state.stream) return;
    try { state.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) { }
    state.stream = null;
  }

  function setRecUi(on) {
    var start = $('#startActions'), live = $('#recLive'), hint = $('#pasteHint'), paste = $('#pastePanel');
    if (start) start.hidden = on;
    if (live) live.hidden = !on;
    if (hint) hint.hidden = on;
    if (paste && on) paste.hidden = true;
    var b = $('#recBtn');
    if (b) b.disabled = false;
    var st = $('#recState');
    if (st) st.textContent = on ? '녹음 중입니다' : (state.audio ? '녹음 완료' : '녹음 대기');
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
      toast('이 브라우저에서는 녹음이 안 됩니다. [휴대폰 녹음 파일 올리기]를 눌러 주세요.');
      return;
    }
    var btn = $('#recBtn');
    if (btn) btn.disabled = true;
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
      state.recorder.onerror = function () {
        toast('녹음 중 문제가 생겼습니다. 다시 시도해 주세요.');
      };
      try { state.recorder.start(1000); } catch (e) { state.recorder.start(); }

      state.recording = true;
      state.recStart = Date.now();
      if (btn) btn.disabled = false;
      setRecUi(true);
      startMeter(stream);
      lockScreen();
      var clock = $('#recClock');
      if (clock) clock.textContent = '00:00';
      clearInterval(state.timer);
      state.timer = setInterval(function () {
        var c = $('#recClock');
        if (c) c.textContent = fmtClock(Date.now() - state.recStart);
      }, 250);
    }).catch(function (e) {
      if (btn) btn.disabled = false;
      setRecUi(false);
      showRecFailure('녹음을 시작할 수 없습니다.', errText(e) + ' 아이폰은 설정 > Safari > 마이크에서 허용해야 합니다. 휴대폰 기본 녹음기로 녹음해 올려도 됩니다.');
    });
  }

  function stopRecording(opts) {
    if (!state.recorder) return;
    if (opts && opts.discard) state.discard = true;
    state.recording = false;
    clearInterval(state.timer);
    state.timer = null;
    stopMeter();
    releaseLock();
    var rec = state.recorder;
    // 사파리에서는 마이크(트랙)를 먼저 끊으면 빈 녹음 파일이 만들어진다.
    // 반드시 녹음기를 먼저 멈추고, 마이크는 조금 뒤에 정리한다.
    try { if (rec.state === 'recording' && rec.requestData) rec.requestData(); } catch (e) { }
    try { rec.stop(); } catch (e) { }
    setRecUi(false);
    if (!(opts && opts.discard)) showRecPending();
    // 녹음이 끝나지 않고 멈춰 버리는 경우(아이폰) 대비: 4초 뒤에도 결과가 없으면 알린다.
    clearTimeout(stopRecording._guard);
    stopRecording._guard = setTimeout(function () {
      if (state.recorder) {
        state.recorder = null;
        showRecFailure('녹음 파일을 만들지 못했습니다.',
          '마이크를 다른 앱이 쓰고 있었거나 잠시 끊겼을 수 있습니다. 다시 녹음하거나, 휴대폰 기본 녹음기로 녹음해 올려 주세요.');
      }
    }, 4000);
  }

  function finishRecording() {
    clearTimeout(stopRecording._guard);
    var mime = (state.recorder && state.recorder.mimeType) || 'audio/webm';
    var chunks = state.chunks.slice();
    state.chunks = [];
    state.recorder = null;
    stopStream();                       // 녹음이 끝난 뒤에 마이크를 정리한다
    if (state.discard) { state.discard = false; return; }
    if (!chunks.length) {
      showRecFailure('녹음된 소리가 없습니다.',
        '마이크가 다른 앱에 잡혀 있었거나 권한이 막혔을 수 있습니다. 다시 녹음하거나, 휴대폰 기본 녹음기로 녹음해 올려 주세요.');
      return;
    }
    var blob = new Blob(chunks, { type: mime });
    var url = URL.createObjectURL(blob);
    var ext = (mime.indexOf('mp4') >= 0 || mime.indexOf('aac') >= 0) ? 'm4a' : 'webm';
    if (!mime) ext = 'm4a';
    setAudio({ url: url, blob: blob, name: '녹음 ' + todayVal() + '.' + ext, size: blob.size, mime: mime });
    autoTranscribe(blob, { from: 'record' });
  }

  /* 녹음이나 파일이 준비되면 바로 처리 화면으로 넘어간다. */
  function showRecPending() {
    showStep(2);
    asrShow(true);
    asrSet('load', '녹음을 정리하고 있습니다.', null, '이 화면을 닫지 말고 잠시만 기다려 주세요.');
    try { $('#asrBox').scrollIntoView({ block: 'center' }); } catch (e) { }
    if ($('#asrRetry')) $('#asrRetry').hidden = true;
    if ($('#asrPlayback')) $('#asrPlayback').hidden = true;
    if ($('#asrManual')) $('#asrManual').hidden = true;
    if ($('#asrCancel')) $('#asrCancel').hidden = true;
  }

  function showRecFailure(title, body) {
    showStep(2);
    asrShow(true);
    asrSet('fail', title, 0, body);
    if ($('#asrRetryBox')) $('#asrRetryBox').hidden = false;
    if ($('#asrRetry')) $('#asrRetry').hidden = false;
    if ($('#asrManual')) $('#asrManual').hidden = false;
    try { $('#asrBox').scrollIntoView({ block: 'center' }); } catch (e) { }
  }

  function setAudio(audio) {
    if (state.audio && state.audio.url && state.audio.url !== audio.url) {
      URL.revokeObjectURL(state.audio.url);
    }
    state.audio = audio;
    if (audio.blob) ASR.blob = audio.blob;
  }

  function clearAudio() {
    if (state.audio && state.audio.url) URL.revokeObjectURL(state.audio.url);
    state.audio = null;
    ASR.blob = null;
  }

  /* ------------------------------------- 자동 글자 변환 (기기 안에서 실행) */

  var ASR_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
  var ASR_MODELS = {
    base: 'onnx-community/whisper-base',
    tiny: 'onnx-community/whisper-tiny'
  };
  var ASR = {
    lib: null,
    libPromise: null,
    pipe: null,
    pipeKey: '',
    modelId: 'base',
    blob: null,
    busy: false,
    cancel: false,
    stage: '',
    beat: 0,
    clock: 0,
    watch: 0,
    t0: 0,
    token: 0,
    audio: null,
    duration: 0,
    dl: {},
    chunkDone: 0,
    chunkTotal: 1,
    batchTotal: 1,
    batchIndex: 0
  };

  function asrShow(on) {
    var box = $('#asrBox');
    if (box) box.hidden = !on;
  }

  /* 진행 박스는 파일을 올린 자리 바로 밑에 붙는다. 녹음으로 옮길 때는 녹음 카드 밑으로 옮긴다. */
  function asrMount(where) {
    var box = $('#asrBox');
    var slot = $(where);
    if (!box || !slot) return;
    if (box.parentNode !== slot) slot.appendChild(box);
  }

  function startElapsed() {
    stopElapsed();
    ASR.t0 = Date.now();
    ASR.clock = setInterval(function () {
      var el = $('#asrElapsed');
      if (!el) return;
      var s = Math.floor((Date.now() - ASR.t0) / 1000);
      if (s < 3) { el.textContent = ''; return; }
      var m = Math.floor(s / 60), r = s % 60;
      el.textContent = '걸린 시간 ' + (m ? m + '분 ' : '') + r + '초' +
        (s >= 30 ? ' · 휴대폰에서는 시간이 걸릴 수 있습니다. 화면을 닫지 마세요.' : '');
    }, 1000);
  }

  function stopElapsed() {
    if (ASR.clock) { clearInterval(ASR.clock); ASR.clock = 0; }
  }

  /* 진행이 오래 멈춰 있으면(내려받기 정지 등) 조용히 끝나지 않게 알린다. */
  function startStallWatch(token) {
    stopStallWatch();
    ASR.beat = Date.now();
    ASR.watch = setInterval(function () {
      if (!ASR.busy || ASR.cancel || token !== ASR.token) { stopStallWatch(); return; }
      var idle = Date.now() - (ASR.beat || Date.now());
      if (idle < 120000) return;
      ASR.beat = Date.now();
      var nt = $('#asrNote');
      if (!nt) return;
      var hint = '진행이 멈춘 것 같으면 [멈추기]를 누른 뒤 [다시 글자로 옮기기]를 눌러 주세요.';
      if (ASR.stage === 'load') {
        hint = '글자 변환 도구를 내려받는 중입니다. 와이파이를 확인하고, 계속 안 되면 [멈추기] 뒤 다시 시도해 주세요.';
      }
      nt.textContent = hint;
      $('#asrRetry').hidden = false;
      $('#asrManual').hidden = false;
      if ($('#asrRetryBox')) $('#asrRetryBox').hidden = false;
    }, 5000);
  }
  function stopStallWatch() {
    if (ASR.watch) { clearInterval(ASR.watch); ASR.watch = 0; }
  }

  function asrSet(mode, msg, pct, note) {
    var chip = $('#asrChip'), st = $('#asrStatus'), bar = $('#asrBar'), fill = $('#asrFill'), nt = $('#asrNote'), box = $('#asrBox');
    var title = $('#procTitle');
    if (title) {
      title.textContent = mode === 'fail' ? '잠시 문제가 생겼어요'
        : mode === 'done' ? '거의 다 됐어요'
          : (mode === 'idle' ? '녹음만 하면 보고서가 만들어집니다' : '대화 내용을 보고서로 정리하고 있어요...');
    }
    if (box) box.classList.toggle('fail', mode === 'fail');
    if (!st) return;
    ASR.stage = mode;
    ASR.beat = Date.now();
    st.textContent = msg;
    if (nt) nt.textContent = note || '';
    var indet = pct === null || pct === undefined;
    if (bar) {
      bar.classList.toggle('indet', indet);
      if (indet) {
        bar.removeAttribute('aria-valuenow');
      } else {
        bar.setAttribute('aria-valuenow', String(Math.round(pct)));
        if (fill) fill.style.width = Math.max(1, Math.min(100, pct)) + '%';
      }
    }
  }

  function resampleTo16k(input, sr) {
    if (sr === 16000) return input;
    var ratio = sr / 16000;
    var n = Math.max(1, Math.floor(input.length / ratio));
    var out = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var x = i * ratio, i0 = Math.floor(x), i1 = Math.min(i0 + 1, input.length - 1), f = x - i0;
      out[i] = input[i0] * (1 - f) + input[i1] * f;
    }
    return out;
  }

  function decodeCtx(sr) {
    var C = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!C) return null;
    try { return new C(1, sr, sr); } catch (e) { }
    try { return new C(1, 1, 44100); } catch (e) { }
    return null;
  }

  /* 아이폰 사파리의 알려진 문제: .m4a 파일의 브랜드가 'mp4'가 아니면
     decodeAudioData가 오류를 내고 소리를 읽지 못한다(iOS 27.2에서 수정됨).
     아이폰 음성메모는 이 경우에 해당하므로, 브랜드만 mp42로 바꿔 한 번 더 시도한다. */
  function patchMp4Brand(buf) {
    try {
      var b = new Uint8Array(buf);
      if (b.length < 16) return null;
      if (String.fromCharCode(b[4], b[5], b[6], b[7]) !== 'ftyp') return null;
      var major = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (major === 'mp42' || major === 'isom') return null;
      var copy = new Uint8Array(b);      // 원본은 건드리지 않는다
      copy[8] = 0x6d; copy[9] = 0x70; copy[10] = 0x34; copy[11] = 0x32; // 'mp42'
      return copy.buffer;
    } catch (e) { return null; }
  }

  function tryDecode(ctx, buf) {
    return new Promise(function (resolve) {
      var done = false;
      var ok = function (ab) {
        if (done || !ab || !ab.numberOfChannels) return;
        done = true; resolve(ab);
      };
      var fail = function () { if (!done) { done = true; resolve(null); } };
      var ret;
      try { ret = ctx.decodeAudioData(buf.slice(0), ok, fail); } catch (e) { fail(); return; }
      if (ret && typeof ret.then === 'function') ret.then(ok, fail);
      setTimeout(fail, 90000);           // 아이폰에서 응답 없이 멈추는 경우 대비
    });
  }

  async function decodeAudioBlob(blob) {
    var buf = await blob.arrayBuffer();
    var variants = [buf];
    var patched = patchMp4Brand(buf);
    if (patched) variants.push(patched);
    // 16kHz로 바로 풀면 메모리를 적게 쓴다. 안 되면 원래 음질(44.1kHz)로 다시 시도.
    var rates = [16000, 44100];
    for (var vi = 0; vi < variants.length; vi++) {
      for (var ri = 0; ri < rates.length; ri++) {
        var ctx = decodeCtx(rates[ri]);
        if (!ctx) continue;
        var ab = await tryDecode(ctx, variants[vi]);
        if (!ab) continue;
        var data = ab.getChannelData(0);
        if (ab.numberOfChannels > 1) {
          // 새 배열을 만들지 않고 그 자리에서 섞는다(휴대폰 메모리 절약).
          var ch1 = ab.getChannelData(1);
          for (var i = 0; i < data.length; i++) data[i] = (data[i] + ch1[i]) / 2;
        }
        data = resampleTo16k(data, ab.sampleRate);
        return { data: data, duration: ab.duration || (data.length / 16000) };
      }
    }
    var err = new Error('오디오를 읽지 못했습니다');
    err.decodeFailed = true;
    throw err;
  }

  /* 마지막 수단: 이 기기에서 파일을 실제로 재생하면서 소리를 하나하나 받아 적는다.
     decodeAudioData가 실패하는 파일도 <audio>로는 재생되므로 아이폰에서 길을 열어 준다.
     (녹음 길이만큼 시간이 걸린다. 소리는 스피커로 나가지 않는다.) */
  function capturePcmFromPlayback(blob, token, onTick) {
    return new Promise(function (resolve, reject) {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) { reject(new Error('오디오를 읽지 못했습니다')); return; }
      var el = document.createElement('audio');
      var url = URL.createObjectURL(blob);
      var ctx = null;
      try { ctx = new Ctx({ sampleRate: 16000 }); } catch (e) { }
      if (!ctx) { try { ctx = new Ctx(); } catch (e) { URL.revokeObjectURL(url); reject(new Error('오디오를 읽지 못했습니다')); return; } }
      el.preload = 'auto';
      el.src = url;

      var parts = [], frames = 0, finished = false, srcNode = null, proc = null, sink = null;

      function cleanup() {
        try { el.pause(); } catch (e) {}
        el.removeAttribute('src');
        try { el.load(); } catch (e) {}
        try { if (proc && proc.onaudioprocess) proc.onaudioprocess = null; } catch (e) {}
        try { if (srcNode) srcNode.disconnect(); } catch (e) {}
        try { if (proc) proc.disconnect(); } catch (e) {}
        try { if (sink) sink.disconnect(); } catch (e) {}
        try { ctx.close(); } catch (e) {}
        URL.revokeObjectURL(url);
      }

      function stop(err) {
        if (finished) return;
        finished = true;
        var rate = ctx.sampleRate || 16000;
        var data = null;
        if (!err && frames) {
          data = new Float32Array(frames);
          var o = 0;
          for (var i = 0; i < parts.length; i++) { data.set(parts[i], o); o += parts[i].length; }
          data = resampleTo16k(data, rate);
        }
        cleanup();
        if (err || !data) { reject(err || new Error('말소리를 찾지 못했습니다')); return; }
        resolve({ data: data, duration: data.length / 16000 });
      }

      try {
        srcNode = ctx.createMediaElementSource(el);
        proc = ctx.createScriptProcessor(4096, 1, 1);
        sink = ctx.createGain();
        sink.gain.value = 0;            // 스피커로는 들리지 않게
        srcNode.connect(proc);
        proc.connect(sink);
        sink.connect(ctx.destination);
      } catch (e) {
        stop(new Error('오디오를 읽지 못했습니다'));
        return;
      }

      proc.onaudioprocess = function (ev) {
        if (ASR.cancel || token !== ASR.token) { stop(new Error('멈췄습니다')); return; }
        if (finished) return;
        var d = ev.inputBuffer.getChannelData(0);
        parts.push(new Float32Array(d));
        frames += d.length;
        if (onTick) onTick(frames / (ctx.sampleRate || 16000), el.duration || 0);
      };
      el.addEventListener('ended', function () { stop(null); });
      el.addEventListener('error', function () { stop(new Error('오디오를 읽지 못했습니다')); });
      if (ctx.state === 'suspended' && ctx.resume) { try { ctx.resume().catch(function () {}); } catch (e) {} }
      var p = el.play();
      if (p && p.catch) p.catch(function () { stop(new Error('이 파일은 이 브라우저에서 재생되지 않습니다')); });
    });
  }

  function loadAsrLib() {
    if (ASR.lib) return Promise.resolve(ASR.lib);
    if (!ASR.libPromise) {
      ASR.libPromise = import(ASR_CDN + '/dist/transformers.min.js').then(function (mod) {
        mod.env.allowLocalModels = false;
        mod.env.useBrowserCache = true;
        try {
          var w = mod.env.backends.onnx.wasm;
          w.wasmPaths = ASR_CDN + '/dist/';
          // 여러 스레드로 돌리는 계산은 아이폰 사파리에서 소리 없이 멈추는 일이 있다.
          // 어느 기기에서든 한 줄로 고정해 두면 느리지만 반드시 끝난다.
          w.numThreads = 1;
        } catch (e) {}
        ASR.lib = mod;
        return mod;
      }, function () {
        ASR.libPromise = null;
        throw new Error('글자 변환 도구를 불러오지 못했습니다(인터넷 연결 확인)');
      });
    }
    return ASR.libPromise;
  }

  function asrDownloadProgress(p) {
    if (!p || ASR.cancel) return;
    if (p.status === 'progress' && p.total) {
      ASR.dl[p.file] = [p.loaded, p.total];
      var loaded = 0, total = 0;
      Object.keys(ASR.dl).forEach(function (k) { loaded += ASR.dl[k][0]; total += ASR.dl[k][1]; });
      var pct = total ? Math.round((loaded / total) * 100) : null;
      asrSet('load', '처음 한 번만 글자 변환 도구를 준비하고 있습니다 — ' + (pct || 0) + '%', pct === null ? null : 4 + pct * 0.26,
        '이 준비는 기기에 한 번만 하면 됩니다(약 41~77MB). 다음부터는 바로 시작합니다. 기다리는 동안 화면을 닫지 마세요.');
    }
  }

  function asrHookChunks(pipe) {
    try {
      var model = pipe && pipe.model;
      if (!model || typeof model.generate !== 'function' || model.__simbangHook) return;
      var orig = model.generate.bind(model);
      model.generate = function () {
        var args = arguments;
        return Promise.resolve().then(function () { return orig.apply(null, args); }).then(function (r) {
          ASR.chunkDone++;
          asrRunProgress();
          return r;
        });
      };
      model.__simbangHook = true;
    } catch (e) { /* 진행률만 못 보여줌 */ }
  }

  function asrRunProgress() {
    if (!ASR.busy || ASR.cancel) return;
    var bt = Math.max(1, ASR.batchTotal || 1);
    var within = Math.min(1, (ASR.chunkDone || 0) / Math.max(1, ASR.chunkTotal || 1));
    var frac = Math.min(1, ((ASR.batchIndex || 0) + within) / bt);
    var msg = '음성을 듣고 글자로 옮기고 있습니다 — ' + Math.round(frac * 100) + '%';
    if (bt > 1) msg += ' (' + Math.min(bt, (ASR.batchIndex || 0) + 1) + '/' + bt + '구간)';
    asrSet('run', msg, 30 + frac * 66,
      ASR.duration > 600 ? '녹음이 길어 시간이 걸립니다. 이 화면을 닫지 말고 기다려 주세요.' : '잠시만 기다리면 세 칸 보고서까지 만들어 집니다.');
  }

  /* 긴 녹음은 60초씩 나눠 옮긴다. 한 번에 다 넣으면 휴대폰 메모리가 버티지 못해
     중간에 계산이 끊긴다(19분 파일에서 실제로 실패). 나눠 넣으면 진행률도 정확하다. */
  function transcribeInBatches(pipe, token) {
    var SR = 16000, WIN = 60 * SR, HOP = 59 * SR;
    var audio = localAudio();
    var total = Math.max(1, Math.ceil(Math.max(1, audio.length) / HOP));
    ASR.batchTotal = total;
    ASR.batchIndex = 0;
    var parts = [];
    var i = 0;
    function step() {
      if (token !== ASR.token || ASR.cancel) return Promise.reject(new Error('멈췄습니다'));
      if (i >= total) return Promise.resolve(parts.join(' ').trim());
      ASR.batchIndex = i;
      ASR.chunkDone = 0;
      ASR.chunkTotal = 2;
      var start = i * HOP;
      var seg = audio.subarray(start, Math.min(audio.length, start + WIN));
      var piece = new Float32Array(seg.length);
      piece.set(seg);
      asrRunProgress();
      return pipe(piece, {
        language: 'korean',
        task: 'transcribe',
        chunk_length_s: 30,
        stride_length_s: 5,
        no_repeat_ngram_size: 4
      }).then(function (out) {
        var t = String((out && out.text) || '').trim();
        if (t) parts.push(t);
        i++;
        ASR.batchIndex = i;
        asrRunProgress();
        return step();
      });
    }
    return step();
  }

  function chunkTotalFor(len, sr) {
    var win = sr * 30, stride = sr * 5, jump = win - 2 * stride;
    if (!jump || len <= win) return 1;
    return 1 + Math.ceil((len - win) / jump);
  }

  async function gpuReady() {
    if (!navigator.gpu) return false;
    if (location.search.indexOf('asrwasm') >= 0) return false;
    try {
      var adapter = await withTimeout(Promise.resolve(navigator.gpu.requestAdapter()), 2000);
      return !!adapter;
    } catch (e) {
      return false;
    }
  }

  async function asrPipe() {
    var id = ASR_MODELS[ASR.modelId] || ASR_MODELS.base;
    if (ASR.pipe && ASR.pipeKey === id) return ASR.pipe;
    var mod = await loadAsrLib();
    var devices = [];
    if (await gpuReady()) devices.push('webgpu');
    devices.push('wasm');
    var lastErr = null;
    for (var i = 0; i < devices.length; i++) {
      if (ASR.cancel) throw new Error('멈췄습니다');
      ASR.dl = {};
      asrSet('load', '처음 한 번만 글자 변환 도구를 준비하고 있습니다 — 0%', 4, '이 준비는 기기에 한 번만 하면 됩니다(약 41~77MB). 데이터 요금이 걱정되면 와이파이에서 처음 한 번만 실행하세요.');
      try {
        var pipe = await mod.pipeline('automatic-speech-recognition', id, {
          device: devices[i],
          dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
          progress_callback: asrDownloadProgress
        });
        if (ASR.pipe && ASR.pipe !== pipe) {
          try { ASR.pipe.dispose(); } catch (e) {}
        }
        ASR.pipe = pipe;
        ASR.pipeKey = id;
        // asrHookChunks(pipe);  // 진행률은 구간 단위로 보여 준다
        return pipe;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('글자 변환 도구를 준비하지 못했습니다');
  }

  /* 음성 대신 잡음만 들어 있을 때 경량 모델이 지어내는 짧은 말들. */
  var ASR_NOISE = [
    /^[\s()[\]{}·.,!?~\-]*(끝|끝입니다|음악|박수|웃음|침묵|무음|잡음|소리)[\s()[\]{}·.,!?~\-]*$/,
    /시청해\s?주셔서\s?감사합니다/,
    /구독과\s?좋아요|좋아요와\s?구독/,
    /자막\s?(제공|by|:)/i,
    /다음\s?영상에서\s?만나요/,
    /thank\s?you\s?for\s?watching/i,
    /subtitles?\s?by/i
  ];

  function asrNoiseOnly(text) {
    var t = String(text || '').trim();
    if (!t) return true;
    var plain = t.replace(/[\s.,!?~·…"'“”‘’()\[\]]/g, '');
    if (!plain) return true;
    // 긴 전사문은 일부 구간에 '시청해 주셔서 감사합니다' 같은 문구가 섞여도
    // 통째로 잡음이라 버리지 않는다. (짧은 잡음 녹음만 걸러 낸다)
    var sents = t.split(/[.!?…]+|\n+/).map(function (x) { return x.trim(); }).filter(Boolean);
    if (!sents.length) sents = [t];
    var noisy = sents.filter(function (one) {
      return ASR_NOISE.some(function (re) { return re.test(one); });
    }).length;
    if (sents.length >= 3) return noisy / sents.length > 0.7;
    return noisy === sents.length && plain.length < 60;
  }

  /* 교회·심방 단어 바로잡기: 경량 음성인식이 자주 틀리는 말만 손본다. */
  var ASR_FIXES = [
    [/신\s?방/g, '심방'],
    [/건\s?면/g, '권면'],
    [/중복\s?기도/g, '중보기도'],
    [/집싸\s?님|집사\s?남|집싸/g, '집사님'],
    [/성도\s?남|성도\s?님/g, '성도님'],
    [/목\s?사\s?님/g, '목사님'],
    [/전도\s?사\s?님/g, '전도사님'],
    [/권\s?사\s?님/g, '권사님'],
    [/장\s?로\s?님/g, '장로님'],
    [/사\s?모\s?님/g, '사모님'],
    [/하나\s?님/g, '하나님'],
    [/예\s?배/g, '예배'],
    [/묵\s?상/g, '묵상'],
    [/안\s?수\s?기\s?도/g, '안수기도'],
    [/부\s?흥\s?회/g, '부흥회'],
    [/새벽\s?기도\s?회?/g, '새벽기도회'],
    [/수요\s?예배/g, '수요예배'],
    [/주일\s?예배/g, '주일예배'],
    [/금요\s?기도\s?회/g, '금요기도회'],
    [/십\s?일조/g, '십일조'],
    [/성\s?찬/g, '성찬'],
    [/사역\s?보고서?/g, '사역 보고'],
    [/기도\s?제목/g, '기도제목'],
    [/중보\s?기도/g, '중보기도'],
    [/성경\s?말씀/g, '성경 말씀'],
    [/말씀\s?하/g, '말씀하'],
    [/기도\s?하/g, '기도하'],
    [/감사\s?하/g, '감사하'],
    [/사랑\s?하/g, '사랑하']
  ];

  function correctTranscript(raw) {
    var t = String(raw || '');
    var hits = 0;
    ASR_FIXES.forEach(function (pair) {
      var before = t;
      t = t.replace(pair[0], pair[1]);
      if (t !== before) hits++;
    });
    t = t.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').replace(/\s+\n/g, '\n').trim();
    return { text: t, hits: hits };
  }

  /* 같은 구절이 계속 반복되는 실패를 잡아낸다. */
  function asrRepeats(text) {
    return /(.{2,25}?)(?:\s*\1){3,}/.test(String(text || '').replace(/\s+/g, ' '));
  }

  function asrCollapse(text) {
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    var prev = '';
    for (var i = 0; i < 6 && prev !== t; i++) {
      prev = t;
      t = t.replace(/(.{2,25}?)(?:\s*\1){3,}/g, '$1');
    }
    return t.trim();
  }

  var REFINE_SYSTEM =
    '당신은 한국 교회 교역자의 심방 대화 전사문을 다듬는 도우미입니다. ' +
    '들은 내용을 요약하거나 지우거나 새로 만들지 말고, 잘못 적힌 단어·맞춤법·띄어쓰기만 고치세요. ' +
    '각 발화 앞에 누가 한 말인지 붙이세요. 심방 온 목사·전도사의 말은 "교역자:", 성도의 말은 "성도:". ' +
    '한 줄에 한 발화만 쓰고, 설명·머리말·목록 없이 다듬은 줄만 출력하세요.';

  function refineTranscript(text, token) {
    if (AI.onDeviceState !== 'available' || !AI.onDevice || AI.onDevice.kind !== 'prompt') return Promise.resolve(null);
    var session = null;
    return Promise.resolve()
      .then(function () {
        return AI.onDevice.api.create({ initialPrompts: [{ role: 'system', content: REFINE_SYSTEM }] });
      })
      .then(function (s) {
        session = s;
        return withTimeout(Promise.resolve(s.prompt('전사문:\n' + text + '\n\n위 전사문을 규칙대로 다듬어 줄만 출력하세요.')), 60000);
      })
      .then(function (out) {
        var t = typeof out === 'string' ? out : (out && (out.response || out.text)) || '';
        t = String(t).trim();
        if (token !== ASR.token) return null;
        if (!t || t.length < text.length * 0.4) return null;
        if (t.length > text.length * 3 + 300) return null;
        if (!/(교역자|성도)\s*:/.test(t)) return null;
        return t;
      })
      .catch(function () { return null; })
      .then(function (v) {
        try { if (session) session.destroy(); } catch (e) {}
        return v;
      });
  }

  function errCodeLabel(e) {
    if (!e) return '';
    if (e.code) return String(e.code);
    if (e.status) return 'http_' + e.status;
    return '';
  }

  function asrErrText(msg) {
    var s = String(msg || '');
    if (/멈췄|취소/.test(s)) return '자동 글자 변환을 멈췄습니다.';
    if (/재생되지 않/.test(s)) return '이 기기에서는 이 파일을 재생하지 못합니다. 폰 음성메모(m4a)·mp3·wav 파일인지 확인해 주세요.';
    if (/읽지 못했/.test(s)) return '이 파일의 소리를 읽지 못했습니다. 폰 음성메모(m4a)·mp3·wav 파일인지 확인해 주세요.';
    if (/메모리|memory|allocation|out of/i.test(s)) return '기기 메모리가 부족해 글자 변환을 마치지 못했습니다. 녹음을 나눠 올리거나 2번 칸에 직접 적어 주세요.';
    if (/불러오지 못했|network|fetch|internet|import|Failed to fetch/i.test(s)) return '글자 변환 도구를 내려받지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.';
    if (/너무 짧/.test(s)) return '녹음이 너무 짧아 옮길 말이 없습니다.';
    if (/너무 길/.test(s)) return '녹음이 90분을 넘어 한 번에 처리하기 어렵습니다. 파일을 나눠 올려 주세요.';
    if (/too_large|http_413|1102|resource limit/i.test(s)) return '파일이 너무 커서 처리를 마치지 못했습니다. 녹음을 10분 정도로 나눠 올려 주세요.';
    if (/quota/i.test(s)) return '오늘 무료 AI 사용량이 다 찼습니다.';
    if (/capacity/i.test(s)) return '무료 AI가 잠시 붐빕니다. 조금 뒤 다시 시도해 주세요.';
    if (/network|timeout|http_5/i.test(s)) return '인터넷 연결이 불안정했습니다. 다시 시도해 주세요.';
    if (/말소리를 찾지 못/.test(s)) return '녹음에서 말소리를 찾지 못했습니다. 소리가 너무 작았다면 다시 녹음해 주세요.';
    return '자동 글자 변환을 마치지 못했습니다. 다시 시도하거나 2번 칸에 직접 적어 주세요.';
  }

  /* ---------------------------------- 무료 AI 서버 (Cloudflare Workers AI)
   * /api/process (functions/api/process.js) 가 있으면 그쪽에서 전사·요약을 맡는다.
   * 없으면(GitHub Pages 같은 정적 호스팅) 조용히 이 기기 안 엔진으로 넘어간다.
   * 정적 호스팅 404/405 → 'off', 405 + service 표시 → 'on'.
   */

  var CLOUD_URL = './api/process';
  var CLOUD_CHUNK_SEC = 60;                 // 60초 → 16kHz mono WAV 약 1.9MB, base64 약 2.6MB (요청 크기·CPU 한도 안전)
  var CLOUD_MAX_SEC = 5400;                 // 90분까지 허용
  var CLOUD = {
    state: 'unknown',   // unknown | on | off
    probe: null,
    xhr: null,
    last: ''            // 마지막 실패 이유(quota_exceeded / capacity / network ...)
  };

  function setAsrTag(text) {
    var el = $('#asrTag');
    if (el) el.textContent = text;
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function cloudProbe() {
    if (CLOUD.state !== 'unknown') return Promise.resolve(CLOUD.state);
    if (CLOUD.probe) return CLOUD.probe;
    if (/\.github\.io$/.test(location.hostname) || location.protocol === 'file:') {
      CLOUD.state = 'off';
      return Promise.resolve('off');
    }
    CLOUD.probe = new Promise(function (resolve) {
      var done = false;
      function finish(v) { if (done) return; done = true; CLOUD.state = v; resolve(v); }
      try {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', CLOUD_URL, true);
        xhr.timeout = 7000;
        xhr.onload = function () {
          var ct = xhr.getResponseHeader('content-type') || '';
          if (xhr.status === 405 || xhr.status === 204) return finish('on');
          if (xhr.status === 200 && ct.indexOf('json') >= 0) {
            try {
              var d = JSON.parse(xhr.responseText || '{}');
              if (d && d.service === 'simbang-ai') return finish('on');
            } catch (e) { }
          }
          finish('off');
        };
        xhr.onerror = xhr.ontimeout = xhr.onabort = function () { finish('off'); };
        xhr.send();
      } catch (e) { finish('off'); }
    });
    return CLOUD.probe;
  }

  function cloudFailure(status, data) {
    var code = (data && data.error) || ('http_' + status);
    var err = new Error(code);
    err.code = code;
    err.status = status;
    err.data = data || null;
    return err;
  }

  /* multipart 로 보낸다. 응답 본문은 항상 JSON. 업로드 진행률·취소를 지원한다. */
  function cloudPost(fd, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var done = false;
      CLOUD.xhr = xhr;
      function end(fn, v) {
        if (done) return;
        done = true;
        if (CLOUD.xhr === xhr) CLOUD.xhr = null;
        fn(v);
      }
      try { xhr.open('POST', CLOUD_URL, true); } catch (e) { end(reject, cloudFailure(0, null)); return; }
      xhr.timeout = opts.timeout || 180000;
      if (xhr.upload && opts.onUpload) {
        xhr.upload.onprogress = function (e) {
          if (e && e.lengthComputable) opts.onUpload(e.loaded / e.total);
        };
      }
      xhr.onload = function () {
        var data = null;
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = null; }
        if (xhr.status >= 200 && xhr.status < 300 && data && data.ok !== false) return end(resolve, data);
        end(reject, cloudFailure(xhr.status, data));
      };
      xhr.onerror = function () { var e = cloudFailure(0, null); e.code = 'network'; end(reject, e); };
      xhr.ontimeout = function () { var e = cloudFailure(0, null); e.code = 'timeout'; end(reject, e); };
      xhr.onabort = function () { var e = cloudFailure(0, null); e.code = 'cancelled'; end(reject, e); };
      try { xhr.send(fd); } catch (e) { end(reject, cloudFailure(0, null)); }
    });
  }

  function cloudQuota(e) {
    return !!e && (e.code === 'quota_exceeded' || /quota/i.test(String(e.message || '')));
  }

  var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  /* Uint8Array → base64. btoa 는 3~4MB 를 한 번에 넘기면 느리거나 실패해서 직접 만든다. */
  function bytesToBase64(u8) {
    var out = [];
    var chunk = [];
    var i = 0;
    var len = u8.length;
    for (; i + 2 < len; i += 3) {
      var n = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
      chunk.push(B64_CHARS.charAt((n >> 18) & 63) + B64_CHARS.charAt((n >> 12) & 63) +
        B64_CHARS.charAt((n >> 6) & 63) + B64_CHARS.charAt(n & 63));
      if (chunk.length >= 8192) { out.push(chunk.join('')); chunk.length = 0; }
    }
    var rest = len - i;
    if (rest === 1) {
      var a = u8[i] << 16;
      chunk.push(B64_CHARS.charAt((a >> 18) & 63) + B64_CHARS.charAt((a >> 12) & 63) + '==');
    } else if (rest === 2) {
      var b = (u8[i] << 16) | (u8[i + 1] << 8);
      chunk.push(B64_CHARS.charAt((b >> 18) & 63) + B64_CHARS.charAt((b >> 12) & 63) +
        B64_CHARS.charAt((b >> 6) & 63) + '=');
    }
    out.push(chunk.join(''));
    return out.join('');
  }

  function wavBytes(pcm16, sampleRate) {
    var dataLen = pcm16.length * 2;
    var buf = new ArrayBuffer(44 + dataLen);
    var v = new DataView(buf);
    function str(off, s) { for (var i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); }
    str(0, 'RIFF');
    v.setUint32(4, 36 + dataLen, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);              // PCM
    v.setUint16(22, 1, true);              // mono
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true); // byte rate
    v.setUint16(32, 2, true);              // block align
    v.setUint16(34, 16, true);             // bits
    str(36, 'data');
    v.setUint32(40, dataLen, true);
    new Int16Array(buf, 44).set(pcm16);
    return new Uint8Array(buf);
  }

  function toPcm16(f32) {
    var out = new Int16Array(f32.length);
    for (var i = 0; i < f32.length; i++) {
      var s = f32[i];
      if (s > 1) s = 1; else if (s < -1) s = -1;
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  /* 기기 안 엔진은 Float32 를 쓴다. 무료 AI 경로에서는 Int16 만 들고 있다가 필요할 때 되살린다. */
  function localAudio() {
    if (ASR.audio && ASR.audio.length) return ASR.audio;
    if (!ASR.pcm16 || !ASR.pcm16.length) return new Float32Array(0);
    var f = new Float32Array(ASR.pcm16.length);
    for (var i = 0; i < f.length; i++) f[i] = ASR.pcm16[i] / 32768;
    ASR.audio = f;
    return f;
  }

  function cloudForm(fields) {
    var fd = new FormData();
    Object.keys(fields).forEach(function (k) { fd.append(k, fields[k]); });
    return fd;
  }

  function chunkRange(i, total, len) {
    var per = CLOUD_CHUNK_SEC * 16000;
    var start = i * per;
    return { start: start, end: Math.min(len, start + per) };
  }

  async function cloudTranscribeOne(pcm16, i, total, token) {
    var bytes = wavBytes(pcm16, 16000);
    var b64 = bytesToBase64(bytes);
    var fd = cloudForm({ action: 'transcribe', part: String(i + 1), total: String(total), audio_b64: b64 });
    return cloudPost(fd, { timeout: 120000 });
  }

  /* 60초씩 나눠 전사한다. 한 구간이 실패하면 1회 다시 시도하고, 그래도 실패하면 그 구간만 표시하고 계속한다. */
  async function cloudTranscribeAll(token) {
    var pcm = ASR.pcm16 || new Int16Array(0);
    if (!pcm.length) throw new Error('녹음이 너무 짧습니다');
    var per = CLOUD_CHUNK_SEC * 16000;
    var total = Math.max(1, Math.ceil(pcm.length / per));
    var parts = [];
    var gaps = [];
    var stopAt = total;
    var lastFail = null;

    for (var i = 0; i < total; i++) {
      if (token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
      var pct = 6 + Math.round((i / total) * 84);
      asrSet('run', '대화를 글자로 옮기고 있어요...', pct,
        '(' + (i + 1) + '/' + total + ') 잠시만 기다려 주세요. 이 화면을 닫지 마세요.');

      var range = chunkRange(i, total, pcm.length);
      var piece = pcm.subarray(range.start, range.end);
      var out = null;
      var lastErr = null;
      for (var attempt = 1; attempt <= 2 && !out; attempt++) {
        if (token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
        try {
          out = await cloudTranscribeOne(piece, i, total, token);
        } catch (e) {
          lastErr = e;
          if (e.code === 'cancelled' || token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
          if (cloudQuota(e)) {
            CLOUD.last = 'quota_exceeded';
            var qerr = new Error('quota_exceeded');
            qerr.code = 'quota_exceeded';
            qerr.partial = parts.join('\n');
            qerr.done = i;
            qerr.total = total;
            throw qerr;
          }
          if (attempt === 1) await sleep(900);
        }
      }
      if (!out) {
        gaps.push(i + 1);
        lastFail = lastErr || null;
        CLOUD.last = (lastErr && lastErr.code) || 'chunk_failed';
        continue;
      }
      if (out.text) parts.push(out.text);
    }

    if (!parts.length) {
      var err = new Error('음성을 옮기지 못했습니다');
      err.code = (lastFail && (lastFail.code || ('http_' + lastFail.status))) || 'chunk_failed';
      err.status = (lastFail && lastFail.status) || 0;
      throw err;
    }
    return { text: parts.join('\n').trim(), gaps: gaps, total: total, stopAt: stopAt };
  }

  async function cloudSummarize(text) {
    var fd = cloudForm({ action: 'summarize', transcript: text });
    return cloudPost(fd, { timeout: 240000 });
  }

  function dialogueFromLines(lines) {
    return lines.map(function (l) {
      return (l.speaker === 'member' ? '성도' : '교역자') + ': ' + l.text;
    }).join('\n');
  }

  function applyLines(lines, raw) {
    if (lines && lines.length) {
      state.lines = lines.map(function (l) {
        return { id: ++state.seq, speaker: l.speaker === 'member' ? 'member' : 'minister', text: l.text };
      });
      state.loadedRaw = dialogueFromLines(state.lines);
      $('#transcriptInput').value = state.loadedRaw;
    } else if (!loadTranscript(raw)) {
      return false;
    } else {
      $('#transcriptInput').value = raw;
    }
    $('#fileNext').disabled = false;
    return true;
  }

  /* 무료 AI 한 건 처리. 성공하면 {applied:true}, 요약만 실패하면 {text} 를 돌려준다. */
  async function cloudRun(token, fromRecord) {
    var tr;
    try {
      tr = await cloudTranscribeAll(token);
    } catch (e) {
      if (e.code === 'quota_exceeded') {
        // 지금까지 옮긴 구간은 그대로 살린다.
        var partial = String(e.partial || '').trim();
        var err = new Error('quota_exceeded');
        err.code = 'quota_exceeded';
        err.partial = partial;
        err.done = e.done || 0;
        err.total = e.total || 0;
        throw err;
      }
      if (e.code === 'cancelled' || /멈췄/.test(String(e.message || ''))) throw new Error('멈췄습니다');
      if (e.code === 'capacity' || e.code === 'timeout' || e.code === 'network' || e.code === 'http_503' || e.code === 'http_504') {
        var fe = new Error('cloud_unavailable');
        fe.code = e.code;
        fe.fallbackLocal = true;
        fe.note = (e.code === 'timeout' || e.code === 'network')
          ? '무료 AI 서버에 연결하지 못해 이 기기 안 엔진으로 옮깁니다. (처음 한 번은 모델을 내려받느라 시간이 걸립니다.)'
          : '무료 AI가 잠시 붐벼서 이 기기 안 엔진으로 이어서 옮깁니다.';
        throw fe;
      }
      throw e;
    }

    var text = String(tr.text || '').trim();
    if (!text) {
      var noSpeech = new Error('말소리를 찾지 못했습니다');
      noSpeech.gaps = tr.gaps;
      throw noSpeech;
    }
    if (!applyLines(null, text)) throw new Error('옮긴 글에서 말을 찾지 못했습니다');

    var note = [];
    if (tr.gaps && tr.gaps.length) note.push(tr.gaps.length + '개 구간(' + tr.gaps.slice(0, 6).join(', ') + ')은 음성을 옮기지 못했습니다.');
    if (fromRecord) { var rs = $('#recState'); if (rs) rs.textContent = '보고서 만드는 중'; }

    asrSet('fix', '옮긴 글을 정식 보고서로 정리하고 있어요...', 93,
      '성도님의 마음·기도제목·가족 소식을 빠뜨리지 않고 있습니다.');

    var res = null;
    try {
      res = await cloudSummarize(text);
    } catch (e) {
      if (cloudQuota(e)) {
        asrSet('run', '옮긴 글은 살렸습니다. 보고서는 기기 안 정리 도구로 만듭니다.', 95,
          '오늘 무료 AI 사용량이 다 찼습니다. 아래 [전사문 직접 입력]으로 고쳐도 됩니다.');
        return { text: text, note: note.join(' '), quotaSummary: true, gaps: tr.gaps };
      }
      var ec = errCodeLabel(e);
      note.push('무료 AI 정리에 실패해 기기 안 정리 도구로 초안을 만듭니다.' + (ec ? ' (' + ec + ')' : ''));
      return { text: text, note: note.join(' '), gaps: tr.gaps };
    }

    var rep = res && res.report;
    if (!rep || !String(rep.s1 || '').trim()) {
      note.push('무료 AI 정리 결과가 비어 기기 안 정리 도구로 초안을 만듭니다.');
      return { text: text, note: note.join(' '), gaps: tr.gaps, lines: res && res.lines };
    }

    if (res.lines && res.lines.length) applyLines(res.lines, text);
    applyDraft({ s1: rep.s1, s2: rep.s2, s3: rep.s3 }, false);
    setEngine('cloud', 'done-ai');
    showStep(3);
    asrSet('done', '완성했습니다. 정식 문체의 세 칸 보고서가 준비됐습니다.', 100,
      note.concat(['성도님의 마음·기도제목·가족 소식이 빠지지 않았는지 한 번만 확인해 주세요.']).join(' '));
    toast('무료 AI로 ' + (tr.total > 1 ? tr.total + '구간을 옮기고 ' : '') + '보고서까지 만들었습니다.');
    return { applied: true };
  }

  /* 기기 안 엔진(예전 방식). 무료 AI가 없거나 한도를 넘었을 때만 쓴다. */
  async function localRun(token, note) {
    setAsrTag('이 기기 안');
    asrSet('load', '대화를 글자로 옮길 준비를 하고 있어요...', 3,
      [note, IS_MOBILE ? '처음 한 번은 준비하느라 시간이 걸립니다. 화면을 닫지 마세요.' : ''].filter(Boolean).join(' '));
    var pipe = await asrPipe();
    if (token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
    asrSet('run', '대화를 글자로 옮기고 있어요...', 30,
      ASR.duration > 600 ? '이 기기 안에서 처리하므로 시간이 걸립니다. 화면을 닫지 마세요.' : '이어서 보고서까지 만듭니다.');
    var out = await transcribeInBatches(pipe, token);
    if (token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
    var raw = (typeof out === 'string' ? out : String((out && out.text) || '')).trim();
    ASR.audio = null;
    ASR.pcm16 = null;
    if (!raw) throw new Error('말소리를 찾지 못했습니다');
    var fixed = correctTranscript(raw);
    var text = fixed.text;
    if (asrNoiseOnly(text)) throw new Error('말소리를 찾지 못했습니다');
    var looped = asrRepeats(text);
    if (looped) text = asrCollapse(text);
    var short = text.replace(/\s/g, '').length < 8;
    asrSet('fix', '잘못 들은 단어와 화자를 다듬고 있습니다.', 97, '');
    var refined = await refineTranscript(text, token);
    return { text: refined || text, hits: fixed.hits, looped: looped, refined: !!refined, short: short };
  }

  function autoTranscribe(blob, opts) {
    if (!blob) { toast('글자로 옮길 녹음 파일이 없습니다.'); return Promise.resolve(); }
    if (ASR.busy) {
      ASR.cancel = true;
      ASR.token++;
      if (CLOUD.xhr) { try { CLOUD.xhr.abort(); } catch (e) {} }
      stopElapsed();
      stopStallWatch();
      setTimeout(function () { autoTranscribe(blob, opts); }, 500);
      return Promise.resolve();
    }
    var fromRecord = !!(opts && opts.from === 'record');
    var fromPlayback = !!(opts && opts.from === 'playback');
    ASR.busy = true;
    ASR.cancel = false;
    ASR.stage = 'decode';
    ASR.blob = blob;
    ASR.chunkDone = 0;
    ASR.chunkTotal = 1;
    var token = ++ASR.token;

    // 진행 박스는 파일을 올린 자리 바로 밑(녹음이면 녹음 카드 밑)으로 옮겨 붙인다.
    showStep(2);
    asrMount(fromRecord ? '#recAsrSlot' : '#fileAsrSlot');
    asrShow(true);
    if ($('#asrRetryBox')) $('#asrRetryBox').hidden = true;
    if ($('#asrCancel')) $('#asrCancel').hidden = false;
    // 진행 박스가 화면 밖에 있으면 사용자는 아무 일도 안 일어난 줄 안다. 바로 보이게 끌어온다.
    try { $('#asrBox').scrollIntoView({ block: 'center', behavior: 'auto' }); } catch (e) {}
    $('#asrRetry').hidden = true;
    $('#asrPlayback').hidden = true;
    $('#asrManual').hidden = true;
    $('#asrCancel').hidden = false;
    $('#asrModel').disabled = true;
    startElapsed();
    startStallWatch(token);
    lockScreen();          // 처리하는 동안 화면이 꺼지지 않게
    setAsrTag('확인 중');
    asrSet('load', fromPlayback
      ? '파일을 처음부터 다시 들으면서 글자로 옮길 준비를 하고 있습니다.'
      : (fromRecord ? '녹음을' : '올린 파일을') + ' 글자로 옮길 준비를 하고 있습니다.', null,
      fromPlayback ? '녹음 길이만큼 시간이 걸립니다. 소리는 스피커로 나오지 않습니다.' : '');

    function fail(msg, errCode) {
      $('#asrPlayback').hidden = true;
      if ($('#asrRetryBox')) $('#asrRetryBox').hidden = false;
      $('#asrRetry').hidden = false;
      $('#asrManual').hidden = false;
      var text = String(msg || '') + ' ' + String(errCode || '');
      var hint = '파일은 그대로 있습니다. [다시 해 보기]를 누르거나, [직접 글 쓰기]로 옮긴 글을 적어 주세요.';
      if (/메모리/.test(asrErrText(text))) hint = '휴대폰 메모리가 부족했습니다. 파일을 나눠 올려 주세요.';
      if (/도구를 내려받지|불러오지 못했/.test(asrErrText(text))) hint = '인터넷 연결을 확인한 뒤 [다시 해 보기]를 눌러 주세요.';
      if (/too_large|http_413|1102/.test(text)) hint = '녹음이 너무 길어 한 번에 보내지 못했습니다. 10분 정도로 나눠 올려 주세요.';
      var label = asrErrText(text);
      if (errCode) label += ' (' + errCode + ')';
      asrSet('fail', label, 0, hint);
    }

    var decoded = fromPlayback
      ? capturePcmFromPlayback(blob, token, function (cur, total) {
        if (token !== ASR.token || ASR.cancel) return;
        var pct = total ? Math.min(99, Math.round((cur / total) * 100)) : null;
        asrSet('run', '파일을 다시 들으며 소리를 모으고 있습니다 — ' + (pct === null ? '' : pct + '%'), pct === null ? null : 30 + pct * 0.6,
          '녹음 길이만큼 시간이 걸립니다. 이 화면을 닫지 마세요.');
      })
      : decodeAudioBlob(blob);

    return decoded.then(function (decodedAudio) {
      if (token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
      ASR.duration = decodedAudio.duration;
      if (ASR.duration < 1) throw new Error('녹음이 너무 짧습니다');
      if (ASR.duration > CLOUD_MAX_SEC) throw new Error('녹음이 너무 길어 한 번에 옮기기 어렵습니다');
      // 메모리를 아끼려고 바로 16비트로 바꾸고 Float32 는 버린다(1시간 녹음 기준 230MB → 115MB).
      ASR.pcm16 = null;
      try { ASR.pcm16 = toPcm16(decodedAudio.data); } catch (e) { ASR.pcm16 = null; }
      ASR.audio = ASR.pcm16 ? null : decodedAudio.data;
      ASR.beat = Date.now();
      ASR.chunkTotal = chunkTotalFor((ASR.pcm16 ? ASR.pcm16.length : ASR.audio.length), 16000);
      return cloudProbe();
    }).then(function (route) {
      if (token !== ASR.token || ASR.cancel) throw new Error('멈췄습니다');
      if (route === 'on') {
        setAsrTag('무료 AI · Cloudflare');
        return cloudRun(token, fromRecord).catch(function (e) {
          if (token !== ASR.token || ASR.cancel || /멈췄/.test(String(e.message || ''))) throw e;
          if (e.code === 'quota_exceeded') {
            // 지금까지 옮긴 구간을 남기고 기기 엔진으로 이어 간다.
            var partial = String(e.partial || '').trim();
            var done = e.done || 0, total = e.total || 0;
            var msg = '오늘 무료 AI 사용량이 다 찼습니다.';
            if (partial && total) {
              msg += ' ' + total + '구간 중 ' + done + '구간까지는 옮겨 두었습니다. 남은 구간을 이 기기 안 엔진으로 이어서 옮깁니다.';
              if (!applyLines(null, partial)) throw new Error('옮긴 글에서 말을 찾지 못했습니다');
            } else {
              msg += ' 이 기기 안 엔진으로 처음부터 옮깁니다. 아래 [전사문 직접 입력]을 써도 됩니다.';
            }
            asrSet('load', msg, 5, '기기 엔진은 느리니, 이미 옮긴 글로 보고서를 먼저 만들려면 [멈추기]를 누르세요.');
            return localRun(token, msg).then(function (r) {
              return { local: r, partial: partial, gaps: null };
            });
          }
          if (e.fallbackLocal) {
            asrSet('load', e.note || '이 기기 안 엔진으로 옮깁니다.', 3, '');
            return localRun(token, e.note).then(function (r) { return { local: r }; });
          }
          throw e;
        });
      }
      setAsrTag('이 기기 안');
      var staticNote = '이 주소에는 무료 AI 서버가 없어 이 기기 안 엔진으로 옮깁니다.';
      asrSet('load', staticNote, 2, IS_MOBILE ? '처음 한 번은 모델을 내려받느라 시간이 걸립니다.' : '');
      return localRun(token, staticNote).then(function (r) { return { local: r }; });
    }).then(async function (res) {
      if (!res) return;
      if (res.applied) return;

      if (res.local) {
        var r = res.local;
        if (!loadTranscript(r.text)) throw new Error('옮긴 글에서 말을 찾지 못했습니다');
        $('#transcriptInput').value = r.text;
        $('#fileNext').disabled = false;
        var note = [];
        if (r.hits) note.push('교회·심방 단어 ' + r.hits + '곳을 바로잡았습니다.');
        if (r.refined) note.push('문장과 화자도 한 번 다듬었습니다.');
        if (r.short) note.push('들린 말이 적습니다. 직접 보충해 주세요.');
        if (r.looped) note.push('일부 구간은 소리가 불분명해 잘못 적혔을 수 있습니다.');
        asrSet('done', '글자로 옮겼습니다. 이어서 세 칸 보고서를 만듭니다.', 100, note.join(' '));
        $('#asrRetry').hidden = false;
        $('#asrManual').hidden = true;
        goDraft(false);
        asrSet('done', '완성했습니다. 세 칸 보고서가 준비됐습니다.', 100,
          (note.join(' ') ? note.join(' ') + ' ' : '') + '고칠 부분은 보고서에서 바로 수정하고, 화자를 바꾸려면 위의 [이전]을 누르세요.');
        return;
      }

      // 무료 AI가 전사는 했지만 정리만 실패한 경우: 옮긴 글로 기기 안 정리 도구가 초안을 만든다.
      if (!applyLines(res.lines || null, res.text || '')) throw new Error('옮긴 글에서 말을 찾지 못했습니다');
      asrSet('fix', '옮긴 글로 세 칸 초안을 만들고 있습니다.', 97, res.note || '');
      await goDraft(false);
      asrSet('done', '완성했습니다. 세 칸 보고서가 준비됐습니다.', 100,
        ((res.note ? res.note + ' ' : '') + '문장 더 다듬기(AI 윤문)로 정식 문체로 다시 다듬을 수 있습니다.'));
    }).catch(function (e) {
      var msg = String((e && e.message) || e || '');
      if (window.__simbangDebug) console.error('[simbang]', msg, e && e.stack);
      if (token !== ASR.token || ASR.cancel || /멈췄/.test(msg)) {
        asrSet('fail', '자동 글자 변환을 멈췄습니다.', 0, '파일은 그대로 있습니다. 다시 시도하거나 직접 적어 넣으세요.');
        $('#asrRetry').hidden = false;
        $('#asrManual').hidden = false;
        return;
      }
      if (e && e.decodeFailed) {
        // 아이폰에서 .m4a 소리를 꺼내지 못한 경우: 재생하며 받아 적는 길을 연다.
        asrSet('fail', '이 파일의 소리를 바로 꺼내지 못했습니다.', 0,
          '파일이 잘못된 것은 아닙니다. 아래 [다시 들으며 옮기기]를 누르면 이 기기에서 처음부터 다시 들으면서 글자로 옮깁니다(녹음 길이만큼 걸립니다). 아니면 2번 칸에 직접 적어 주세요.');
        $('#asrPlayback').hidden = false;
        $('#asrRetry').hidden = false;
        $('#asrManual').hidden = false;
        return;
      }
      fail(msg, errCodeLabel(e));
    }).then(function () {
      ASR.busy = false;
      ASR.stage = '';
      stopElapsed();
      stopStallWatch();
      releaseLock();
      $('#asrCancel').hidden = true;
      $('#asrModel').disabled = false;
      if (fromRecord) { var rs = $('#recState'); if (rs && !state.recording) rs.textContent = '녹음 완료'; }
    });
  }

  /* ------------------------------------------------------- lines & render */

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

  var KOREAN_END = /(요|니다|니까|는데|지만|거든요|죠|네요|습니다|이다|았다|었다|했다|한다|된다|입니다|까|네|지)$/;

  function splitSentences(text) {
    var t = String(text || '').trim();
    if (!t) return [];
    var chunks = [], buf = '';
    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i);
      buf += ch;
      if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
        if (i === t.length - 1 || /\s/.test(t.charAt(i + 1))) { chunks.push(buf.trim()); buf = ''; }
      }
    }
    if (buf.trim()) chunks.push(buf.trim());

    // 음성인식 전사문은 문장부호가 거의 없다. 한 덩어리가 길면 어미를 보고 다시 나눈다.
    var out = [];
    chunks.forEach(function (c) {
      if (!c) return;
      if (c.length <= 45) { out.push(c); return; }
      var words = c.split(/\s+/), cur = '';
      words.forEach(function (w) {
        cur = cur ? cur + ' ' + w : w;
        var clean = w.replace(/[,.!?…"'“”‘’()\[\]]/g, '');
        if ((KOREAN_END.test(clean) && cur.length >= 18) || cur.length >= 110) {
          out.push(cur.trim());
          cur = '';
        }
      });
      if (cur.trim()) out.push(cur.trim());
    });
    return out.length ? out : [t];
  }

  /* 아주 짧은 문장은 앞뒤 문장을 붙여 맥락이 사라지지 않게 한다. */
  function withContext(list, idx, max) {
    var one = list[idx] ? tidy(list[idx]) : '';
    if (!one) return '';
    if (one.replace(/\s/g, '').length >= 12) return compressLong(one, max || 240);
    var prev = idx > 0 ? tidy(list[idx - 1]) : '';
    var next = list[idx + 1] ? tidy(list[idx + 1]) : '';
    var joined = [prev, one, next].filter(Boolean).join(' ');
    return compressLong(joined, max || 240);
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
    if (!built.length) { toast('옮긴 글에서 말을 찾지 못했습니다.'); return false; }
    state.lines = built.map(function (l) { return { id: ++state.seq, speaker: l.speaker, text: l.text }; });
    state.loadedRaw = String(raw || '').trim();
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

  var QUESTION_RE = /(뭐|무엇|어떻게|어떠세요|어때요|어디|언제|누구|무슨|얼마|몇|왜|괜찮으|아프세요|아프십니까|좋으세요|하세요|하십니까|인가요|나요)/;

  function reportize(sentence) {
    var t = tidy(sentence).replace(/[.!?…]+$/, '').trim();
    // 물음말을 권면·안내로 바꾸면 뜻이 달라진다. 물음은 그대로 두고 표시만 한다.
    if (QUESTION_RE.test(t) && !/(주세요|주십시오|하겠|읽어|기도하|권면|당부)/.test(t)) {
      return clip(t, 240) + ' (물음)';
    }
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
    return clip(reportize(sentence), max || 240);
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
    if (/(찾아뵙|찾아\s?와|찾아왔|찾아오|방문|심방|와\s?주셔서)/.test(allMin + ' ' + allMem)) {
      acts.push('• 심방 — ' + (/(집|가정|자택|집에)/.test(allMin + ' ' + allMem) ? '가정을 찾아뵙고 인사와 안부를 나눔' : '직접 찾아뵙고 인사와 안부를 나눔'));
    }
    var verse = allMin.match(VERSE_RE);
    if (verse) {
      // 말씀은 구절만 남기지 않고 실제로 읽은 본문까지 살린다.
      var vIdx = -1;
      for (var vi = 0; vi < minSents.length; vi++) {
        if (VERSE_RE.test(minSents[vi])) { vIdx = vi; break; }
      }
      var quote = '';
      // 인용 본문은 문장이 끊겨도 원래 줄에서 이어 붙인다. (전사문의 줄 = 발화 한 덩어리)
      var verseLine = '';
      var allVisitLines = state.lines;   // 실제 발화 순서
      for (var vl = 0; vl < allVisitLines.length; vl++) {
        if (VERSE_RE.test(allVisitLines[vl].text)) { verseLine = allVisitLines[vl].text; break; }
      }
      if (verseLine) {
        var stripIntro = function (x) {
          return tidy(x).replace(VERSE_RE, '').replace(/^[\s,.:·]+/, '')
            .replace(/^.*?(읽어\s?드리겠습니다|읽어\s?드릴게요|읽겠습니다|봉독하겠습니다|읽어\s?드릴|말씀을\s?읽)\s*/, '')
            .trim();
        };
        var after = stripIntro(verseLine);
        if (after.replace(/\s/g, '').length < 10) {
          // 인용 본문이 다음 줄로 이어진 경우
          for (var vk = 0; vk < allVisitLines.length; vk++) {
            if (allVisitLines[vk].text !== verseLine) continue;
            var addon = '';
            for (var vn = vk + 1; vn < Math.min(allVisitLines.length, vk + 3); vn++) {
              var cand2 = tidy(allVisitLines[vn].text);
              if (/^(이 말씀|그 말씀|참 |정말 |네|예|감사|아멘|맞아|위로가)/.test(cand2)) break;
              addon += ' ' + cand2;
              if (addon.replace(/\s/g, '').length >= 10) break;
            }
            after = (after + addon).trim();
            break;
          }
        }
        after = after.replace(/^(드리겠습니다|드릴게요|읽어|읽겠습니다|말씀을|읽어\s?드리)\s*/, '').trim();
        if (after.replace(/\s/g, '').length >= 10) quote = after;
      }
      if (!quote && vIdx >= 0) {
        var own = tidy(minSents[vIdx]).replace(verse[0], '').replace(/^[\s,.:·]+/, '');
        own = own.replace(/^.*?(읽어\s?드리겠습니다|읽어\s?드릴게요|읽겠습니다|봉독하겠습니다|읽어\s?드릴)\s*/, '').trim();
        if (own.replace(/\s/g, '').length >= 10) quote = own;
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
    if (pIdx >= 0) acts.push('• 기도 — ' + withContext(minSents, pIdx, 260));
    var counsel = [];
    minSents.forEach(function (s) {
      if (counsel.length >= 2) return;
      if (!/(권면|격려|위로|당부|붙드|은혜)/.test(s)) return;
      if (/(하겠습니다|하겠어요|드릴게요)/.test(s)) return;
      if (verse && s.indexOf(verse[0]) >= 0) return;
      if (pIdx >= 0 && s === minSents[pIdx]) return;
      counsel.push(s);
    });
    counsel.forEach(function (s) {
      var i = minSents.indexOf(s);
      acts.push('• 권면 — ' + (i >= 0 ? withContext(minSents, i, 260) : compressLong(s, 260)));
    });
    if (/(찬송|찬양|성찬)/.test(allMin)) acts.push('• 예배 — 찬송과 함께 예배');
    if (/(수요예배|주일예배|새벽기도|목장|구역|모임)/.test(allMin)) acts.push('• 안내 — 교회 예배·모임 일정 안내');
    if (!acts.length) {
      var minKeep = minSents.filter(function (x) { return meaningful(x); }).slice(0, 3);
      if (minKeep.length) acts.push('• 심방 — ' + minKeep.map(function (x) { return compressLong(x, 220); }).join(' / '));
      else acts.push('• 심방 — 성도와 대화를 나눔');
    }
    acts = acts.filter(function (line, i, arr) {
      var body = line.replace(/^[^—]*—\s*/, '').trim();
      if (body.replace(/\s/g, '').length < 6) return false;
      return !arr.some(function (other, j) {
        if (i === j) return false;
        var ob = other.replace(/^[^—]*—\s*/, '').trim();
        return ob.length > body.length && ob.indexOf(body) >= 0;
      });
    }).slice(0, 7);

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
      var moodText = moodPick.map(function (x) { return compressLong(x.s, 240); })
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
        .map(function (x) { usedIdx[x.i] = 1; return compressLong(x.s, 240); }).filter(Boolean);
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
        .map(function (x) { return compressLong(x.s, 240); }).join(' / '));
    }
    heard = heard.slice(0, 12);
    if (!heard.length) {
      var memKeep = memSents.filter(function (x) { return meaningful(x); }).slice(0, 4);
      if (memKeep.length) heard.push('• [들은 말] ' + memKeep.map(function (x) { return compressLong(x, 240); }).join(' / '));
      else heard.push('• 대화에서 성도의 상황·기도제목을 확인함');
    }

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
      return { key: 'ondevice', label: '브라우저 AI', run: function () { return runOnDevice(buildTranscript(6000)); } };
    }
    return null;
  }

  function setEngine(kind, status) {
    AI.last = kind;
    var n = $('#engineNote');
    if (!n) return;
    if (status === 'busy') n.textContent = '문장을 한 번 더 다듬는 중입니다...';
    else if (status === 'failed') n.textContent = '문장을 다듬지 못했습니다. 그대로 써도 됩니다.';
    else if (status === 'done-ai') n.textContent = '문장을 정리했습니다. 사실과 다른 부분만 고치시면 됩니다.';
    else n.textContent = '고칠 곳이 없으면 그대로 복사하시면 됩니다.';
  }

  /* ------------------------------------------------ 로컬 초안 → 정식 문체
   * 규칙 엔진은 사실을 살리려고 개조식(~나눔/~확인함)으로 만든다.
   * 담임목사님께 올리는 보고서이므로 마지막에 서면체 문장으로 바꾼다.
   */

  var FORMAL_ENDS = [
    [/아님$/, '아닙니다'],
    [/있음$/, '있습니다'],
    [/없음$/, '없습니다'],
    [/나눔$/, '나누었습니다'],
    [/읽음$/, '읽었습니다'],
    [/전함$/, '전하였습니다'],
    [/기도함$/, '기도하였습니다'],
    [/권면함$/, '권면하였습니다'],
    [/안내함$/, '안내하였습니다'],
    [/축복함$/, '축복하였습니다'],
    [/방문함$/, '방문하였습니다'],
    [/요청함$/, '요청하셨습니다'],
    [/확인함$/, '확인하였습니다'],
    [/려고 함$/, '하려고 합니다'],
    [/다고 함$/, '하였다고 합니다'],
    [/임$/, '입니다'],
    [/됨$/, '됩니다'],
    [/림$/, '립니다'],
    [/(하였|했)음$/, '$1습니다'],
    [/함$/, '하였습니다'],
    [/음$/, '습니다']
  ];

  function hasJong(word) {
    var t = String(word || '').replace(/[^가-힣A-Za-z0-9]$/, '');
    if (!t) return false;
    var c = t.charCodeAt(t.length - 1);
    if (c < 0xAC00 || c > 0xD7A3) return false;
    return (c - 0xAC00) % 28 !== 0;
  }
  function withJosa(word, jong, noJong) {
    return word + (hasJong(word) ? jong : noJong);
  }

  function formalEnd(sentence) {
    var t = String(sentence || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    for (var i = 0; i < FORMAL_ENDS.length; i++) {
      if (FORMAL_ENDS[i][0].test(t)) return t.replace(FORMAL_ENDS[i][0], FORMAL_ENDS[i][1]);
    }
    return t;
  }

  function isSentence(t) {
    return /(습니다|입니다|합니다|됩니다|십니다|하셨습니다|였습니다|았습니다|었습니다)[.!?]?$/.test(String(t || '').trim());
  }

  function pastSentence(body) {
    var t = formalEnd(String(body || '').replace(/[.!?…]+$/, '').trim());
    if (!t) return '';
    if (isSentence(t)) return t + (/[.!?]$/.test(t) ? '' : '.');
    if (/(기|함|음|임)$/.test(t)) return t + '.';
    return t + (/[가-힣]$/.test(t) ? '하였습니다.' : ' 하였습니다.');
  }

  function futureSentence(body) {
    var t = formalEnd(String(body || '').replace(/[.!?…]+$/, '').trim());
    if (!t) return '';
    if (isSentence(t)) return t + (/[.!?]$/.test(t) ? '' : '.');
    if (/하기로 함$/.test(t)) return t.replace(/하기로 함$/, '하기로 하였습니다.');
    if (/기$/.test(t)) return t.slice(0, -1) + '겠습니다.';
    if (/함$/.test(t)) return t.replace(/함$/, '하겠습니다.');
    return t + (/[가-힣]$/.test(t) ? '하겠습니다.' : ' 하겠습니다.');
  }

  var QUOTE_ENDS = [
    [/있었음$/, '있었다'], [/있음$/, '있다'], [/없었음$/, '없었다'], [/없음$/, '없다'],
    [/아님$/, '아니다'], [/많음$/, '많다'], [/나눔$/, '나누었다'], [/읽음$/, '읽었다'],
    [/전함$/, '전했다'], [/기도함$/, '기도했다'], [/권면함$/, '권면했다'], [/안내함$/, '안내했다'],
    [/축복함$/, '축복했다'], [/방문함$/, '방문했다'], [/확인함$/, '확인했다'], [/요청함$/, '요청했다'],
    [/였음$/, '였다'], [/았음$/, '았다'], [/었음$/, '었다'],
    [/함$/, '한다'], [/됨$/, '된다'], [/림$/, '린다'], [/임$/, '이다'], [/음$/, '는다']
  ];

  function quoteEnd(item) {
    var t = String(item || '').trim();
    for (var i = 0; i < QUOTE_ENDS.length; i++) {
      if (QUOTE_ENDS[i][0].test(t)) return t.replace(QUOTE_ENDS[i][0], QUOTE_ENDS[i][1]);
    }
    // 마지막 음절이 과거형(받침 ㅆ)이면 '음'만 떼고 '다'로 (예: 나아졌음 → 나아졌다, 했음 → 했다)
    if (/음$/.test(t)) {
      var prev = t.charCodeAt(t.length - 2);
      if (prev >= 0xAC00 && prev <= 0xD7A3 && (prev - 0xAC00) % 28 === 20) {
        return t.slice(0, -1) + '다';
      }
    }
    return t;
  }

  function splitItems(body) {
    return String(body || '')
      .split(/\s*(?:·|\/|,|、| 그리고 )\s*/)
      .map(function (x) { return x.replace(/\s*\(.*?\)\s*/g, ' ').trim(); })
      .filter(Boolean);
  }

  function quoted(text) {
    var t = String(text || '').trim().replace(/[.!?…]+$/, '');
    return '‘' + t + '’';
  }

  function catLabel(tag, label) {
    var s = String(tag || label || '').trim();
    if (/기도/.test(s)) return '기도제목';
    if (/마음|상황|어려움/.test(s)) return '마음·상황';
    if (/가족|생활/.test(s)) return '가족·생활 소식';
    if (/건강/.test(s)) return '건강';
    if (/일|경제|직장/.test(s)) return '일·경제';
    if (/감사|은혜/.test(s)) return '감사·은혜';
    if (/교회/.test(s)) return '교회';
    return s;
  }

  function heardSentence(tag, body) {
    var cat = catLabel(tag);
    var items = splitItems(body)
      .map(function (x) { return x.replace(/\s*\(.*?\)\s*/g, ' ').trim(); })
      .filter(function (x) { return x.replace(/\s/g, '').length > 1; });
    if (!items.length) return '';
    if (cat === '기도제목') {
      var core = items.map(quoteEnd).join(' · ');
      return '성도님은 ' + withJosa(core, '을', '를') + ' 기도제목으로 말씀하셨습니다.';
    }
    var tail = '';
    if (cat === '마음·상황') tail = '마음의 어려움을 나누셨습니다';
    else if (cat === '가족·생활 소식') tail = '가족과 생활 소식을 전하셨습니다';
    else if (cat === '건강') tail = '건강 상태를 나누셨습니다';
    else if (cat === '일·경제') tail = '일과 형편을 나누셨습니다';
    else if (cat === '감사·은혜') tail = '감사와 은혜를 나누셨습니다';
    else if (cat === '교회') tail = '교회 생활을 나누셨습니다';
    var one = items.map(quoteEnd).join(' · ');
    if (one.length > 170) one = one.slice(0, 168).replace(/[,·\s]+$/, '') + '…';
    return quoted(one) + (tail ? '라고 하시며 ' + tail + '.' : '라고 말씀하셨습니다.');
  }

  function actSentence(label, body) {
    var l = String(label || '').trim();
    var b = String(body || '').trim();
    if (!b && !l) return '';
    var verse = /^([가-힣]{2,4}\s*\d{1,3}\s*장(?:\s*\d{1,3}\s*절)?)\s*[:：]?\s*(.*)$/.exec(b || l);
    if (/말씀/.test(l) && verse) {
      var ref = verse[1];
      var quote = String(verse[2] || '').trim();
      // 인용된 본문이 아니라 "읽고 나눔" 같은 설명이면 인용하지 않는다.
      if (quote.replace(/\s/g, '').length < 12 || /^(말씀을|읽고|읽어|나누|나눔|전하)/.test(quote)) quote = '';
      quote = quote.replace(/^(읽어\s?드리겠습니다|읽어\s?드릴게요|드리겠습니다|드릴게요|읽겠습니다)[.,\s]*/, '').replace(/^(말씀을\s*)?읽고\s*/, '').trim();
      return ref + ' 말씀을 읽고' + (quote ? ' ' + quoted(quote) + ' 말씀을 나누었습니다.' : ' 나누었습니다.');
    }
    if (!l) return pastSentence(b);
    if (/심방|방문/.test(l)) return pastSentence(b.replace(/^심방\s*—?\s*/, '')) || '심방하였습니다.';
    if (/말씀/.test(l)) return b ? ('말씀을 읽고 ' + pastSentence(b)) : '말씀을 읽고 나누었습니다.';
    if (/기도/.test(l)) return b ? (pastSentence(b).replace(/\.$/, '') + ' 함께 기도하였습니다.') : '함께 기도하였습니다.';
    if (/권면|격려|위로/.test(l)) return (b ? quoted(quoteEnd(b)) + '라고 ' : '') + '권면하였습니다.';
    if (/축복|안수/.test(l)) return '축복 기도로 마무리하였습니다.';
    if (/안내/.test(l)) return b ? (pastSentence(b).replace(/\.$/, '') + ' 안내하였습니다.') : '일정을 안내하였습니다.';
    if (/예배/.test(l)) return '찬송과 함께 예배하였습니다.';
    return pastSentence(b || l);
  }

  function nextSentence(label, body) {
    var l = String(label || '').trim();
    var b = String(body || '').trim();
    if (/중보기도/.test(l)) {
      var items = splitItems(b).map(function (x) { return x.replace(/\s*\(.*?\)\s*/g, '').trim(); }).filter(Boolean);
      if (items.length) return withJosa(items.join(' · '), '을', '를') + ' 중보기도 제목으로 계속 기도하겠습니다.';
      return '말씀하신 기도제목으로 계속 중보기도하겠습니다.';
    }
    if (/마음|돌봄/.test(l)) {
      return b ? futureSentence(b) : '다음 연락 때 마음 상태를 다시 살피겠습니다.';
    }
    return futureSentence(b || l);
  }

  function formalizeSection(text, sec) {
    var rows = String(text || '').split('\n');
    var out = [];
    rows.forEach(function (line) {
      var raw = line.replace(/^\s*[•·*\-]\s*/, '').trim();
      if (!raw) return;
      var tag = '';
      var m = raw.match(/^\[([^\]]+)\]\s*(.*)$/);
      if (m) { tag = m[1]; raw = m[2].trim(); }
      var dash = raw.split(/\s+—\s+/);
      var label = dash.length > 1 ? dash[0].trim() : '';
      var body = dash.length > 1 ? dash.slice(1).join(' — ').trim() : raw;
      if (/ \(물음\)$/.test(body)) {
        out.push(quoted(body.replace(/ \(물음\)$/, '')) + '라고 여쭈었습니다.');
        return;
      }
      var one = '';
      if (sec === 2) one = heardSentence(tag || label, body);
      else if (sec === 3) one = nextSentence(tag || label, body);
      else one = actSentence(label, body);
      if (one) out.push(one);
    });
    var joined = out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    return joined;
  }

  function formalizeDraft(draft) {
    return {
      s1: formalizeSection(draft && draft.s1, 1),
      s2: formalizeSection(draft && draft.s2, 2),
      s3: formalizeSection(draft && draft.s3, 3)
    };
  }

  async function goDraft(keepMeta) {
    if (!state.lines.length) { toast('발화가 없습니다. 한 줄 이상 추가해 주세요.'); return; }
    var raw = analyze(state.lines);
    var local = formalizeDraft(raw);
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
      var merged = formalizeDraft(mergeAiDraft(raw, ai));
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
    $('#copyBtn').disabled = !hasAny;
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
    $('#reviewed').checked = true;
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

  function destroyAll() {
    stopRecording({ discard: true });
    stopMeter();
    clearAudio();
    ASR.token++;
    ASR.cancel = true;
    ASR.audio = null;
    ASR.pcm16 = null;
    ASR.duration = 0;
    ASR.blob = null;
    ASR.chunkDone = 0;
    ASR.chunkTotal = 1;
    ASR.busy = false;
    var box = $('#asrBox');
    if (box) { box.hidden = true; box.classList.remove('fail'); }
    AI.token++;
    state.chunks = [];
    state.lines = [];
    state.seq = 0;
    state.loadedRaw = '';
    state.recStart = 0;
    state.copied = '';
    state.draft = { s1: '', s2: '', s3: '' };
    state.report = { name: '', date: '', form: '', minister: '', s1: '', s2: '', s3: '' };

    ['#fName', '#fMinister', '#s1', '#s2', '#s3'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.value = '';
    });
    if ($('#fForm')) $('#fForm').value = '';
    if ($('#fDate')) $('#fDate').value = todayVal();
    if ($('#transcriptInput')) $('#transcriptInput').value = '';
    if ($('#audioInput')) $('#audioInput').value = '';
    if ($('#recClock')) $('#recClock').textContent = '00:00';
    if ($('#copiedText')) $('#copiedText').textContent = '';
    if ($('#asrRetryBox')) $('#asrRetryBox').hidden = true;
    if ($('#asrRetry')) $('#asrRetry').hidden = true;
    if ($('#asrCancel')) $('#asrCancel').hidden = false;
    state.report.date = todayVal();
    state.report.name = '';
    setRecUi(false);
    syncReport();
    showStep(1);
  }

  /* ---------------------------------------------------------------- pwa */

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

  /* --------------------------------------------------------------- wire */

  function wire() {
    $('#recBtn').addEventListener('click', startRecording);
    $('#recStop').addEventListener('click', function () { stopRecording(); });
    $('#pickBtn').addEventListener('click', function () {
      try { $('#audioInput').click(); } catch (e) {
        toast('파일 창을 열지 못했습니다. 휴대폰의 파일 앱에서 녹음 파일을 찾아 주세요.');
      }
    });

    $('#audioInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      this.value = '';
      if (!f) return;
      if (clearlyNotAudio(f)) {
        toast('녹음 파일이 아닌 것 같습니다. 휴대폰의 녹음 파일을 골라 주세요.');
        return;
      }
      setAudio({ url: URL.createObjectURL(f), blob: f, name: f.name, size: f.size, mime: f.type || '' });
      autoTranscribe(f, { from: 'file' });
    });

    $('#pasteToggle').addEventListener('click', function () {
      var p = $('#pastePanel');
      p.hidden = !p.hidden;
      if (!p.hidden) { try { $('#transcriptInput').focus(); } catch (e) { } }
    });
    $('#fileNext').addEventListener('click', function () {
      var raw = $('#transcriptInput').value.trim();
      if (!raw) { toast('심방 때 나눈 말을 붙여넣어 주세요.'); return; }
      if (!loadTranscript(raw)) return;
      goDraft(false);
    });

    // 보고서 화면
    ['#fName', '#fDate', '#fForm', '#fMinister', '#s1', '#s2', '#s3'].forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      el.addEventListener('input', syncReport);
      el.addEventListener('change', syncReport);
    });
    $('#reviewed').addEventListener('change', syncReport);

    $('#asrCancel').addEventListener('click', function () {
      ASR.cancel = true;
      ASR.token++;
      if (CLOUD.xhr) { try { CLOUD.xhr.abort(); } catch (e) { } }
      asrSet('fail', '멈췄습니다.', 0, '다시 하려면 [다시 해 보기]를 누르세요.');
      if ($('#asrRetryBox')) $('#asrRetryBox').hidden = false;
      if ($('#asrRetry')) $('#asrRetry').hidden = false;
      if ($('#asrManual')) $('#asrManual').hidden = false;
      if ($('#asrCancel')) $('#asrCancel').hidden = true;
    });
    $('#asrRetry').addEventListener('click', function () {
      var b = ASR.blob || (state.audio && state.audio.blob);
      if (!b) { toast('녹음 파일이 없습니다.'); return; }
      if ($('#asrRetryBox')) $('#asrRetryBox').hidden = true;
      autoTranscribe(b, { from: 'retry' });
    });
    $('#asrPlayback').addEventListener('click', function () {
      var b = ASR.blob || (state.audio && state.audio.blob);
      if (!b) { toast('먼저 녹음 파일을 올려 주세요.'); return; }
      autoTranscribe(b, { from: 'playback' });
    });
    $('#asrManual').addEventListener('click', function () {
      showStep(1);
      var p = $('#pastePanel');
      if (p) p.hidden = false;
      var t = $('#transcriptInput');
      if (t) {
        try { t.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { }
        try { t.focus(); } catch (e) { }
      }
      toast('여기에 직접 적거나 붙여넣으면 보고서로 갑니다.');
    });
    $('#asrModel').addEventListener('change', function () {
      ASR.modelId = this.value === 'tiny' ? 'tiny' : 'base';
    });

    if ($('#polishBtn')) {
      $('#polishBtn').addEventListener('click', async function () {
        syncReport();
        var r = state.report;
        if (!(r.s1.trim() || r.s2.trim() || r.s3.trim())) { toast('먼저 보고서 내용을 적어 주세요.'); return; }
        var btn = this;
        var label = btn.textContent;
        btn.disabled = true;
        btn.textContent = '문장을 다듬는 중…';
        var current = { s1: r.s1, s2: r.s2, s3: r.s3 };
        try {
          var route = await cloudProbe();
          if (route === 'on') {
            var fd = cloudForm({
              action: 'polish',
              report: JSON.stringify(current),
              transcript: String(state.loadedRaw || '').slice(0, 4000)
            });
            var out = await cloudPost(fd, { timeout: 150000 });
            if (!out || !out.report || !String(out.report.s1 || '').trim()) throw new Error('empty');
            applyDraft(out.report, true);
            setEngine('cloud', 'done-ai');
            toast('문장을 더 매끄럽게 다듬었습니다.');
          } else {
            applyDraft(formalizeDraft(current), true);
            toast('이 기기 안에서 문장을 다듬었습니다.');
          }
        } catch (e) {
          applyDraft(formalizeDraft(current), true);
          if (cloudQuota(e)) toast('오늘 무료 사용량이 다 찼습니다. 기기 안에서 문장을 다듬었습니다.');
          else if (e && e.code === 'cancelled') toast('문장 다듬기를 멈췄습니다.');
          else toast('문장을 다듬지 못해 그대로 두었습니다.');
        } finally {
          btn.disabled = false;
          btn.textContent = label;
        }
      });
    }

    $('#copyBtn').addEventListener('click', function () {
      syncReport();
      var text = buildReport();
      copyText(text).then(function () {
        state.copied = text;
        showStep(4);
        toast('보고서를 복사했어요.');
      }).catch(function () {
        state.copied = text;
        showStep(4);
        toast('복사가 막혔습니다. 아래 글을 길게 눌러 복사해 주세요.');
      });
    });

    $('#printBtn').addEventListener('click', function () {
      syncReport();
      if (state.step !== 3) showStep(3);
      setTimeout(function () {
        try { window.print(); } catch (e) { toast('인쇄 창을 열지 못했습니다.'); }
      }, 150);
    });
    if ($('#printAgain')) {
      $('#printAgain').addEventListener('click', function () {
        showStep(3);
        setTimeout(function () {
          try { window.print(); } catch (e) { toast('인쇄 창을 열지 못했습니다.'); }
        }, 150);
      });
    }

    function startOver() {
      var has = state.lines.length || state.report.s1 || state.report.s2 || state.report.s3;
      if (has) {
        openModal({
          title: '다른 심방으로 새로 시작할까요?',
          body: '지금 보고서와 녹음이 모두 지워집니다. 필요한 보고서는 먼저 복사해 두세요.',
          ok: '지우고 새로 시작',
          onOk: function () { closeModal(); destroyAll(); }
        });
      } else {
        destroyAll();
      }
    }
    if ($('#newBtn')) $('#newBtn').addEventListener('click', startOver);
    if ($('#newBtn2')) $('#newBtn2').addEventListener('click', startOver);
    if ($('#deleteBtn')) {
      $('#deleteBtn').addEventListener('click', function () {
        destroyAll();
        toast('녹음과 글을 모두 지웠습니다.');
      });
    }
    if ($('#back2')) $('#back2').addEventListener('click', function () { showStep(1); });
    if ($('#back3')) $('#back3').addEventListener('click', function () { showStep(3); });

    var modal = $('#modal');
    if (modal) {
      $('#modalCancel').addEventListener('click', closeModal);
      $('#modalOk').addEventListener('click', function () {
        var fn = modal._onOk;
        closeModal();
        if (fn) fn();
      });
      modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
    }
  }

  /* ---------------------------------------------------------------- init */

  function init() {
    if ($('#fDate')) $('#fDate').value = todayVal();
    state.report.date = $('#fDate') ? $('#fDate').value : todayVal();
    // 휴대폰은 무거운 모델(77MB)을 쓰다 메모리가 모자라는 일이 있어 가벼운 쪽을 기본으로 둔다.
    var startModel = IS_MOBILE ? 'tiny' : 'base';
    if ($('#asrModel')) $('#asrModel').value = startModel;
    ASR.modelId = startModel;
    if ($('#asrBox')) $('#asrBox').hidden = true;
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { if (state.step === 3) growReport(); });
    }
    wire();
    registerShell();
    detectOnDevice();
    showStep(1);
    setRecUi(false);
    syncReport();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
