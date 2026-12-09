/**
 * 심방 사역보고서 — Cloudflare Workers AI 프록시 (Cloudflare Pages Function)
 *
 * POST /api/process
 *   action=transcribe  오디오 한 조각(권장 90초·16kHz mono WAV)을 받아 한국어 전사문만 돌려준다.
 *   action=summarize   전체 전사문(1시간 분량 가능)을 받아 화자 추정 + 정식 보고서 문체 3칸 보고서 JSON.
 *   action=polish      사용자가 고친 보고서 문장을 사실 그대로 두고 문체만 다시 다듬는다.
 *
 * 원칙
 *  - 무저장: 오디오·전사문·보고서를 DB/KV/R2/로그 어디에도 남기지 않는다. 응답만 돌려준다.
 *  - 무과금: Cloudflare 무료 티어(Workers AI 하루 10,000 뉴런) 안에서만 동작한다.
 *  - 길이: 오디오는 조각 단위로 나눠 받으므로 한 요청이 작다(요청당 base64 6.2MB 이하).
 *  - 실패는 프론트가 이어받을 수 있게 이유를 JSON 코드로 알려 준다(quota_exceeded / capacity / ...).
 *
 * 문체: 모든 보고서 문장은 "~하였습니다 / ~권면하였습니다 / ~나누었습니다" 정식 서면체로 윤문한다.
 * 보존: 성도의 마음의 어려움·기도제목·가족/생활 소식은 절대 축약하지 않는다.
 */

const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
const REPORT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const REPORT_FALLBACK_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8-fast';

/* Workers AI 는 입력을 내부에서 문자열로 만들어 10MB 를 넘으면 3006(too large)을 돌려준다.
 * base64 는 원본의 약 1.33배이므로 4.6MB 오디오까지 안전하게 넣는다. */
const MAX_AUDIO_BASE64 = 6.2 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 60000;      // 약 2시간 분량. 그보다 길면 나눠 보내라고 안내.
const SECTION_CHARS = 4500;              // 긴 전사문을 나눠 정리할 때 한 구간 길이

const NO_STORE = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: NO_STORE });
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: { ...NO_STORE, Allow: 'POST, OPTIONS' }
  });
}

/* 정적 호스팅(GitHub Pages 등)에서는 이 경로가 404 가 되어 프론트가 로컬 엔진으로 조용히 넘어간다.
 * 이 함수가 살아 있으면 GET 에 405 + service 표시를 돌려주어 프론트가 무료 AI 사용 가능을 알아챈다. */
export async function onRequestGet() {
  // 프론트가 "무료 AI 서버가 있는 주소인가"만 확인하는 용도. 200 + service 표시를 돌려준다.
  return json({ ok: true, service: 'simbang-ai', hint: 'POST 로 호출하세요.' }, 200);
}

export async function onRequestPost(context) {
  const env = context.env;
  let req = context.request;
  let DEBUG = false;
  try { DEBUG = new URL(req.url).searchParams.get('debug') === '1'; } catch (e) { }

  if (!env || !env.AI) {
    return json({ ok: false, error: 'ai_binding_missing', hint: 'Cloudflare Pages에 AI 바인딩(변수 이름 AI)을 연결해 주세요.' }, 503);
  }

  let action = '';
  try {
    if (!/multipart\/form-data|application\/json/i.test(req.headers.get('content-type') || '')) {
      return json({ ok: false, error: 'unsupported_content_type' }, 415);
    }

    /** @type {FormData|null} */
    let form = null;
    let body = null;
    if (/multipart\/form-data/i.test(req.headers.get('content-type') || '')) {
      form = await req.formData();
      action = String(form.get('action') || '').trim();
      if (!action && (form.get('audio') || form.get('audio_b64'))) action = 'transcribe';
    } else {
      body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid_json' }, 400);
      action = String(body.action || '').trim();
    }

    if (action === 'transcribe') return await handleTranscribe(env, form, body);
    if (action === 'summarize') return await handleSummarize(env, form, body, DEBUG);
    if (action === 'polish') return await handlePolish(env, form, body, DEBUG);

    return json({ ok: false, error: 'unknown_action', hint: 'action 은 transcribe / summarize / polish 중 하나입니다.' }, 400);
  } catch (err) {
    return failure(err, action, DEBUG);
  }
}

/* ------------------------------------------------------------- 숫자/문자 */

function fieldOf(form, body, name) {
  if (form) {
    const v = form.get(name);
    return typeof v === 'string' ? v : '';
  }
  if (body && typeof body[name] === 'string') return body[name];
  return '';
}

function bytesToBase64(bytes) {
  // Workers 런타임에는 btoa 가 있다. 6MB 를 한 번에 넘기면 스택이 넘치므로 8KB 씩 나눈다.
  let bin = '';
  const CH = 0x2000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

function approxAudioBytesFromBase64(s) {
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}

/* --------------------------------------------------------------- 1) 전사 */

async function handleTranscribe(env, form, body) {
  let base64 = '';
  const direct = form ? form.get('audio_b64') : body && body.audio;
  if (typeof direct === 'string' && direct) {
    base64 = direct;
  }
  const file = form ? form.get('audio') : null;
  if (!base64 && file && typeof file === 'object' && typeof file.arrayBuffer === 'function') {
    const buf = await file.arrayBuffer();
    if (buf.byteLength > 6 * 1024 * 1024) {
      return json({ ok: false, error: 'audio_too_large', hint: '오디오 조각은 4.5MB 이하로 나눠 보내 주세요.' }, 413);
    }
    base64 = bytesToBase64(new Uint8Array(buf));
  }
  if (!base64) return json({ ok: false, error: 'missing_audio' }, 400);
  if (base64.length > MAX_AUDIO_BASE64) {
    return json({ ok: false, error: 'audio_too_large', hint: '오디오 조각을 더 짧게 나눠 보내 주세요.' }, 413);
  }

  const part = Number(fieldOf(form, body, 'part') || 0) || 0;
  const total = Number(fieldOf(form, body, 'total') || 0) || 0;

  const out = await env.AI.run(WHISPER_MODEL, {
    audio: base64,
    task: 'transcribe',
    language: 'ko',
    vad_filter: true,
    initial_prompt: '한국 교회 심방 대화입니다. 심방, 권면, 중보기도, 기도제목, 집사님, 권사님, 성도님, 목사님, 말씀, 은혜.'
  });

  const text = cleanTranscript(String((out && out.text) || '').trim());
  return json({
    ok: true,
    action: 'transcribe',
    text,
    part: part || undefined,
    total: total || undefined,
    bytes: approxAudioBytesFromBase64(base64),
    model: WHISPER_MODEL
  });
}

/* -------------------------------------------------------------- 2) 요약 */

async function handleSummarize(env, form, body, DEBUG) {
  const raw = fieldOf(form, body, 'transcript');
  const transcript = cleanTranscript(String(raw || '').replace(/\u0000/g, '').trim());
  if (!transcript) return json({ ok: false, error: 'missing_transcript' }, 400);
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    return json({ ok: false, error: 'transcript_too_long', hint: '전사문이 너무 깁니다. 나눠서 정리해 주세요.' }, 413);
  }

  const sections = splitSections(transcript, SECTION_CHARS);

  let facts;
  let sectionNotes = [];
  if (sections.length <= 1) {
    facts = transcript;
  } else {
    for (let i = 0; i < sections.length; i++) {
      const note = await extractSection(env, sections[i], i + 1, sections.length);
      if (note) sectionNotes.push(`【${i + 1}구간】\n${note}`);
    }
    if (!sectionNotes.length) return failure(new Error('summary_empty'), 'summarize');
    facts = sectionNotes.join('\n\n');
    if (facts.length > 20000) facts = facts.slice(0, 20000);
  }

  const report = await makeReport(env, facts, { sections: sections.length });
  const clean = sanitizeReport(report);

  return json({
    ok: true,
    action: 'summarize',
    report: { s1: clean.s1, s2: clean.s2, s3: clean.s3 },
    sections: sections.length,
    model: REPORT_MODEL
  });
}

/* 3) 윤문 — 사용자가 고친 문장의 사실은 그대로 두고 문체만 다듬는다. */

async function handlePolish(env, form, body, DEBUG) {
  let report = null;
  if (body && body.report && typeof body.report === 'object') report = body.report;
  if (!report && form) {
    const s = fieldOf(form, body, 'report');
    if (s) {
      try { report = JSON.parse(s); } catch (e) { report = null; }
    }
  }
  if (!report) return json({ ok: false, error: 'missing_report' }, 400);

  const s1 = String(report.s1 || '').slice(0, 6000);
  const s2 = String(report.s2 || '').slice(0, 8000);
  const s3 = String(report.s3 || '').slice(0, 6000);
  if (!(s1 + s2 + s3).trim()) return json({ ok: false, error: 'missing_report' }, 400);

  const context = String(fieldOf(form, body, 'transcript') || '').slice(0, 4000);

  const messages = [
    { role: 'system', content: STYLE_SYSTEM },
    {
      role: 'user',
      content:
        '아래는 교역자가 심방 후 작성 중인 세 칸 보고서입니다. 내용(사실·이름·기도제목·가족 소식·약속)은 한 가지도 바꾸거나 줄이지 말고, ' +
        '문장만 정식 서면 보고서체로 매끄럽게 윤문하세요. ' +
        '구어체("~어요/~더라고요/~거든요/~네요"), 따옴표 인용, "~했음/~함" 개조식이 하나라도 남아 있으면 반드시 고칩니다. ' +
        '원문을 그대로 돌려주지 말고, 모든 문장을 "~하였습니다/~하셨습니다/~나누셨습니다"로 끝나는 보고서 문장으로 다시 씁니다. ' +
        '각 칸의 분량은 지금과 비슷하게 유지하고, 새로운 사실을 더하지 마세요.\n\n' +
        '[1. 실제로 한 사역]\n' + (s1 || '(비어 있음)') + '\n\n' +
        '[2. 상대가 말한 핵심]\n' + (s2 || '(비어 있음)') + '\n\n' +
        '[3. 다음에 할 일]\n' + (s3 || '(비어 있음)') +
        (context ? '\n\n[참고 전사문]\n' + context : '') +
        '\n\n결과는 {"s1":"...","s2":"...","s3":"..."} JSON 만 출력하세요.'
    }
  ];

  const out = await runReportModel(env, messages, {
    max_tokens: 3072,
    response_format: {
      type: 'json_schema',
      json_schema: {
        type: 'object',
        properties: { s1: { type: 'string' }, s2: { type: 'string' }, s3: { type: 'string' } },
        required: ['s1', 's2', 's3']
      }
    }
  });

  const parsed = parseJsonLoose(out);
  if (!parsed || !parsed.s1) {
    // 스키마 강제가 막히는 경우를 대비해 한 번 더, 형식 지정 없이.
    const retry = await runReportModel(env, messages, { max_tokens: 3072 });
    const again = parseJsonLoose(retry);
    if (!again || !again.s1) return json({ ok: false, error: 'model_error' }, 502);
    const fixed = sanitizeReport(again);
    return json({ ok: true, action: 'polish', report: { s1: fixed.s1, s2: fixed.s2, s3: fixed.s3 } });
  }

  const clean = sanitizeReport(parsed);
  return json({ ok: true, action: 'polish', report: { s1: clean.s1, s2: clean.s2, s3: clean.s3 } });
}

/* ---------------------------------------------------------------- 프롬프트 */

const STYLE_SYSTEM =
  '당신은 한국 교회 담임목사님께 올리는 「심방 사역 보고서」를 작성하는 서기입니다. ' +
  '전사문에 실제로 나온 사실만 사용하고, 없는 이름·수치·사건·감상을 만들지 않습니다.\n\n' +
  '[문체 — 반드시 지킬 것]\n' +
  '- 모든 문장은 격식 있는 서면 보고서체로 씁니다: "~하였습니다", "~하셨습니다", "~권면하였습니다", "~기도하였습니다", "~나누었습니다", "~안내하였습니다", "~요청하셨습니다", "~어려움을 겪고 계십니다".\n' +
  '- "~했음", "~하였음", "~함", "~임", "~나눔", "~음" 같은 개조식·메모체 종결어미를 절대 쓰지 않습니다.\n' +
  '- "~거든요", "~해요", "~죠", "~네요", "~는데요", "~더라고요", "~어요" 같은 구어체와 추임새(아, 음, 저기, 뭐)는 자연스러운 보고서 문장으로 윤문합니다.\n' +
  '- 성도님의 말을 그대로 옮겨 적지 않습니다. 따옴표 인용이나 "~래요/~대요/~어요" 대신 "~라고 하셨습니다", "~을 나누셨습니다", "~을 어려워하셨습니다" 같은 간접화법으로 씁니다.\n' +
  '- 불릿 기호(-, •, *)나 번호를 쓰지 않고, 문단으로 이어지는 완결된 문장으로 씁니다.\n' +
  '- 원문이 짧게 끊긴 구어라도 문맥에 맞게 매끄럽게 이어 쓰되, 뜻을 더하거나 빼지 않습니다.\n\n' +
  '[시점 — 반드시]\n' +
  '- 보고서는 3인칭입니다. 교역자의 행동은 "교역자는 ~하였습니다", 성도님의 말과 상황은 "성도님은 ~하셨습니다"로 씁니다.\n' +
  '- "저", "제", "저는", "제가", "나"를 쓰지 않습니다. 전사문의 1인칭을 그대로 옮기지 않습니다.\n\n' +
  '[보존 — 가장 중요]\n' +
  '- 성도님이 나눈 마음의 어려움(외로움·불안·걱정·상처·눈물·영적 갈급함)은 그 표현을 살려 반드시 담습니다.\n' +
  '- 구체적인 기도제목은 빠뜨리지 말고 그대로 담습니다.\n' +
  '- 가족·자녀·배우자·부모 소식과 생활 근황(아들 취업, 자녀 공부·진로·학원, 건강·병원·수술·약, 직장·사업·경제)은 하나도 생략하지 않습니다.\n' +
  '- "가족 걱정"처럼 뭉개지 말고 "아드님이 회사를 그만두고 아직 자리를 잡지 못해 마음이 무겁다고 하셨습니다"처럼 구체적으로 씁니다.\n' +
  '\n[문맥으로 바로잡기 — 자동 추론]\n' +
  '- 음성 전사는 발음이 뭉개지거나 비슷한 소리로 잘못 적히는 일이 흔합니다. 교회·심방 용어, 성경 책·장·절, 인명·지명, 일상 표현의 오인식은 앞뒤 대화의 맥락으로 의도된 말을 추론해 자연스럽게 바로잡습니다.\n' +
  '- 예: "신방"→"심방", "건면"→"권면", "중복기도"→"중보기도", "집싸님"→"집사님", "마태복음 십일 장 이십팔 절"→"마태복음 11장 28절", "할렐루야 성가대"처럼 문맥에 맞는 말로 복원합니다.\n' +
  '- 문장이 중간에 끊기거나 말이 뒤섞인 곳은 전체 대화의 흐름을 보고 자연스러운 한 문장으로 이어 씁니다.\n' +
  '- 단, 원래 없던 사실·이름·수치·사건을 새로 만들어 넣지 않습니다. 문맥상 명확히 의도된 바를 복원하는 데까지만 합니다.\n' +
  '- 확실하지 않은 고유명사는 그대로 두거나 "성도님"·"아드님"처럼 일반적인 호칭으로 씁니다.\n' +
  '- 반드시 한글·숫자·기본 문장부호로만 작성하며, 한자(漢字)·일본어·기타 외국 문자나 깨진 기호()를 절대 출력하지 않습니다.';

function splitSections(text, size) {
  const lines = text.split('\n');
  const out = [];
  let cur = '';
  for (const line of lines) {
    if (cur && (cur.length + line.length + 1) > size) {
      out.push(cur);
      cur = '';
    }
    // 한 줄이 limit 보다 길면 문장 단위로 자른다.
    if (line.length > size) {
      let rest = line;
      while (rest.length > size) {
        const cut = Math.max(rest.lastIndexOf('. ', size), rest.lastIndexOf('? ', size), rest.lastIndexOf('! ', size), rest.lastIndexOf('다 ', size));
        const at = cut > size * 0.5 ? cut + 1 : size;
        out.push(rest.slice(0, at));
        rest = rest.slice(at).trim();
      }
      cur = rest;
      continue;
    }
    cur = cur ? cur + '\n' + line : line;
  }
  if (cur.trim()) out.push(cur);
  return out.length ? out : [text];
}

async function extractSection(env, section, idx, total) {
  const messages = [
    { role: 'system', content: STYLE_SYSTEM },
    {
      role: 'user',
      content:
        '아래는 1시간이 넘을 수 있는 심방 녹음 전사문의 ' + idx + '/' + total + '번째 구간입니다. ' +
        '이 구간에 나온 사실을 하나도 빠뜨리지 말고 보고서 문체(~하였습니다/~하셨습니다)로 정리하세요.\n\n' +
        '다음을 구체적으로 적습니다: 교역자가 실제로 한 일(인사·말씀·기도·권면·축복·안내), 성도님이 말한 마음의 어려움, 구체적 기도제목, ' +
        '가족·건강·일·감사 소식, 약속한 후속 조치. 성도님의 말은 "~라고 하셨습니다" 간접화법으로만 쓰고, ' +
        '따옴표나 "~어요/~주세요/~네요/~거든요" 같은 말끝을 그대로 넣지 않습니다. ' +
        '앞뒤 문맥으로 분명히 알 수 있는 오인식 단어는 바르게 고쳐 적습니다.\n\n' +
        '[전사문]\n' + section
    }
  ];
  const out = await runReportModel(env, messages, { max_tokens: 2200 });
  const text = responseText(out);
  return text.replace(/^\s*(?:```[\s\S]*?```)\s*$/g, '').trim();
}

async function makeReport(env, facts, opts) {
  const messages = [
    { role: 'system', content: STYLE_SYSTEM },
    {
      role: 'user',
      content:
        '아래 심방 대화 ' + (opts && opts.sections > 1 ? '(' + opts.sections + '구간으로 나눠 정리한 자료) ' : '') +
        '를 담임목사님께 올릴 세 칸 심방 사역보고서로 작성하세요.\n\n' +
        '① s1 실제로 한 사역: 심방한 때와 장소(언급된 경우), 인사, 함께 읽은 말씀과 나눈 내용, 기도·권면·축복·안내한 일을 실제로 한 대로 씁니다.\n' +
        '② s2 상대가 말한 핵심: 성도님이 말한 내용을 하나도 빠뜨리지 않고 담습니다. 가장 중요한 칸입니다. ' +
        '특히 (1) 몸·건강·치료의 구체적 증상과 경과, (2) 마음의 어려움과 그 까닭, (3) 자녀·배우자·부모 각각의 근황(공부·진로·직장·취업 진행), ' +
        '(4) 구체적 기도제목, (5) 잠·일상의 어려움이 있으면 각각 한 문장으로 담습니다.\n' +
        '③ s3 다음에 할 일: 약속한 후속 연락·심방, 중보기도 제목, 돌봄·교회 연계 계획을 씁니다.\n\n' +
        '문장 수는 자료에 있는 만큼 씁니다(보통 s2는 4~10문장).\n\n' +
        '각 칸은 "~하였습니다 / ~권면하였습니다 / ~나누었습니다" 정식 서면체로, 불릿 없이 문단으로 씁니다. ' +
        '성도님의 마음의 어려움·기도제목·가족 소식은 절대 줄이거나 뭉개지 마세요.\n' +
        '성도님의 말은 따옴표로 그대로 옮기지 말고 "~라고 하셨습니다" 간접화법으로 씁니다. ' +
        '전사문 문장을 그대로 복사하지 말고 모든 문장을 보고서 문장으로 다시 씁니다. ' +
        '자료에 "~어요", "~주세요", "~네요", "~거든요", "~더라고요" 같은 말끝이 남아 있으면 보고서 문장으로 고쳐 씁니다. ' +
        '"~어요", "~아요", "~더라고요", "~거든요", "~네요", "~죠"로 끝나는 문장이 하나라도 남으면 안 됩니다. ' +
        '문장 수보다 사실이 우선입니다. 전사문에 없는 일·감정·바람은 쓰지 마세요. ' +
        '자료에 없는 항목은 그 문장을 아예 만들지 말고 빼세요. 칸이 완전히 비면 "자료에 없습니다" 한 줄만 씁니다. ' +
        '분량을 채우려고 추측하지 마세요.\n\n' +
        '[자료]\n' + facts +
        '\n\n위 내용을 다음 JSON 으로만 출력하세요: {"s1":"...","s2":"...","s3":"..."}'
    }
  ];

  const schema = {
    type: 'object',
    properties: {
      s1: { type: 'string' },
      s2: { type: 'string' },
      s3: { type: 'string' }
    },
    required: ['s1', 's2', 's3']
  };

  const first = await runReportModel(env, messages, {
    max_tokens: 3072,
    response_format: { type: 'json_schema', json_schema: schema }
  });
  let parsed = parseJsonLoose(first);
  if (parsed && parsed.s1 && parsed.s2 && parsed.s3) return parsed;

  // 스키마 강제가 막히거나 출력이 잘린 경우 → 형식 지정 없이 한 번 더.
  const second = await runReportModel(env, messages, { max_tokens: 3072 });
  parsed = parseJsonLoose(second);
  if (parsed && parsed.s1) return parsed;

  const err = new Error('model_output_unparsable');
  err.code3799 = 'model_error';
  err.debugRaw = ('TEXT1=' + responseText(first) + ' || TEXT2=' + responseText(second) +
    ' || RAW1=' + JSON.stringify(first).slice(0, 700) + ' || RAW2=' + JSON.stringify(second).slice(0, 700)).slice(0, 2000);
  throw err;
}

/* ------------------------------------------------------------ 모델 호출 */

function responseText(out) {
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') return '';
  // Workers AI 는 모델에 따라 { response } 또는 OpenAI 형식 { choices:[{message:{content}}] } 로 돌려준다.
  if (typeof out.response === 'string' && out.response) return out.response;
  const ch = Array.isArray(out.choices) ? out.choices[0] : null;
  if (ch && ch.message && typeof ch.message.content === 'string') return ch.message.content;
  if (ch && typeof ch.text === 'string') return ch.text;
  if (out.result && typeof out.result === 'object') {
    if (typeof out.result.response === 'string') return out.result.response;
    const rc = Array.isArray(out.result.choices) ? out.result.choices[0] : null;
    if (rc && rc.message && typeof rc.message.content === 'string') return rc.message.content;
  }
  return '';
}

function errorCode(err) {
  const msg = String((err && (err.message || err)) || '');
  const m = /(?:^|\D)(30\d{2}|50\d{2})(?:\D|$)/.exec(msg);
  if (m) return Number(m[1]);
  if (err && typeof err.status === 'number') return err.status;
  return 0;
}

function isQuota(err) {
  const msg = String((err && (err.message || err)) || '');
  if (errorCode(err) === 3036) return true;
  return /daily|neuron|free allocation|quota|exceeded.*limit|limit.*exceeded/i.test(msg) && !/capacity/i.test(msg);
}

function isCapacity(err) {
  const msg = String((err && (err.message || err)) || '');
  return errorCode(err) === 3040 || /capacity temporarily|overloaded|try again/i.test(msg);
}

async function runReportModel(env, messages, opts) {
  const optsSafe = opts || {};
  async function once(model) {
    const input = {
      messages,
      max_tokens: optsSafe.max_tokens || 2048,
      temperature: optsSafe.temperature == null ? 0.1 : optsSafe.temperature
    };
    if (optsSafe.response_format) input.response_format = optsSafe.response_format;
    return env.AI.run(model, input);
  }

  try {
    return await once(REPORT_MODEL);
  } catch (err) {
    if (isQuota(err)) throw err;                         // 한도 초과는 다른 모델도 같다
    if (isCapacity(err)) return await once(REPORT_FALLBACK_MODEL);
    if (optsSafe.response_format) {
      // 일부 모델이 json_schema 를 거부하는 경우 → 형식 지정만 빼고 다시
      const noFormat = { ...optsSafe };
      delete noFormat.response_format;
      return await runReportModel(env, messages, noFormat);
    }
    throw err;
  }
}

/* --------------------------------------------------------------- 결과 정리 */

function parseJsonLoose(out) {
  let t = responseText(out).trim();
  if (!t) return null;
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  try { return JSON.parse(t); } catch (e) { /* 아래 복구 시도 */ }
  // 문자열 안의 줄바꿈·따옴표가 깨진 경우를 최소한으로 복구
  try {
    return JSON.parse(t.replace(/[\u0000-\u001f]+/g, ' '));
  } catch (e) { return null; }
}

/** 모델이 지시를 어기고 개조식(~했음/~함)으로 쓴 경우를 서면체로 바로잡는다. */
function formalizeText(text) {
  let t = String(text || '').replace(/\r/g, '').trim();
  if (!t) return '';
  const ENDS = [
    [/(?:하)?더라고요[.!?]?$/, '하셨습니다'],
    [/(?:하)?더라[.!?]?$/, '하셨습니다'],
    [/([가-힣])대요[.!?]?$/, '$1다고 하셨습니다'],
    [/([가-힣])래요[.!?]?$/, '$1라고 하셨습니다'],
    [/([가-힣])다며[.!?]?$/, '$1다고 하며'],
    [/거든요[.!?]?$/, '습니다'],
    [/네요[.!?]?$/, '습니다'],
    [/군요[.!?]?$/, '습니다'],
    [/지요[.!?]?$/, '습니다'],
    [/죠[.!?]?$/, '습니다'],
    [/겠어요[.!?]?$/, '겠습니다'],
    [/여요[.!?]?$/, '입니다'],
    [/려요[.!?]?$/, '립니다'],
    [/녀요[.!?]?$/, '닙니다'],
    [/셔요[.!?]?$/, '십니다'],
    [/해요[.!?]?$/, '합니다'],
    [/에요[.!?]?$/, '입니다'],
    [/어요[.!?]?$/, '습니다'],
    [/아요[.!?]?$/, '습니다'],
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
  const fixSentence = (sent) => {
    let x = String(sent || '').trim();
    if (!x) return '';
    for (let i = 0; i < ENDS.length; i++) {
      if (ENDS[i][0].test(x)) { x = x.replace(ENDS[i][0], ENDS[i][1]); break; }
    }
    return x;
  };
  t = t.split('\n').map((line) => {
    let s = line.replace(/^[\s]*[•·*\-]\s+/, '').trim();
    if (!s) return '';
    s = s.replace(/\s+—\s+/g, ' ');
    // 한 줄에 여러 문장이 있으면 문장마다 어미를 본다.
    return s.split(/(?<=[.!?…])\s+/).map(fixSentence).filter(Boolean).join(' ');
  }).filter(Boolean).join('\n\n');
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  // 문단마다 마침표를 맞춘다. (모델이 마침표를 빼먹은 경우가 흔하다)
  t = t.split('\n\n').map((p) => {
    let x = p.replace(/[ \t]+([.,!?])/g, '$1').trim();
    if (!x) return '';
    if (!/[.!?…"'”’)\]]$/.test(x)) x += '.';
    return x;
  }).filter(Boolean).join('\n\n');
  return t;
}

/** 전사문·보고서에서 깨진 문자(\uFFFD), 한자/가나/외계어 토큰, Whisper 반복 환각을 정리한다. */
function cleanTranscript(text) {
  let t = String(text || '')
    .replace(/\uFFFD+/g, '')
    .replace(/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g, ' ')
    .replace(/[\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F]+/g, ' ')
    .replace(/([가-힣]{2,12})(?:\s+\1){2,}/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return t;
}

function sanitizeReport(r) {
  const s1 = cleanTranscript(formalizeText(r && r.s1));
  const s2 = cleanTranscript(formalizeText(r && r.s2));
  const s3 = cleanTranscript(formalizeText(r && r.s3));
  return { s1, s2, s3, dialogue: r && typeof r.dialogue === 'string' ? r.dialogue : '' };
}

/* ------------------------------------------------------------------ 오류 */

function failure(err, action, debug) {
  const msg = String((err && (err.message || err)) || '');
  const code = errorCode(err);
  const detail = {
    code: code || null,
    name: (err && err.name) || null,
    message: msg.replace(/\s+/g, ' ').slice(0, 200),
    status: (err && err.status) || null
  };

  if (isQuota(err)) {
    return json({
      ok: false,
      error: 'quota_exceeded',
      detail,
      hint: '오늘 무료 AI 사용량(10,000 뉴런)이 다 찼습니다. 자정(UTC) 이후에 다시 쓰거나, 전사문 직접 입력 / 기기 엔진을 이용해 주세요.'
    }, 429);
  }
  if (isCapacity(err)) {
    return json({ ok: false, error: 'capacity', detail, hint: '무료 AI가 잠시 붐빕니다. 잠시 뒤 다시 시도해 주세요.' }, 503);
  }
  if (code === 3006) {
    return json({ ok: false, error: 'too_large', detail, hint: '보낸 내용이 너무 큽니다. 오디오 조각이나 전사문을 나눠 주세요.' }, 413);
  }
  if (code === 3007) {
    return json({ ok: false, error: 'timeout', detail, hint: 'AI 응답이 늦어 시간이 초과되었습니다. 다시 시도해 주세요.' }, 504);
  }
  if (code === 5035 || code === 5016) {
    return json({ ok: false, error: 'model_unavailable', detail, hint: '이 모델을 쓸 수 없는 계정 상태입니다. Cloudflare 설정을 확인해 주세요.' }, 503);
  }
  if (/unparsable|model_error/.test(msg)) {
    const out = { ok: false, error: 'model_error', detail, hint: 'AI가 보고서 형식을 맞추지 못했습니다. 다시 시도해 주세요.' };
    if (debug && err.debugRaw) out.debug = err.debugRaw;
    return json(out, 502);
  }
  return json({
    ok: false,
    error: 'ai_error',
    action: action || undefined,
    detail,
    hint: '무료 AI 호출이 실패했습니다. 잠시 뒤 다시 시도해 주세요.'
  }, 502);
}
