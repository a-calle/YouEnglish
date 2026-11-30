// YouEnglish API: prepara un vídeo de YouTube para la app.
// GET /api/prepare?v=<id de 11 caracteres>  ->  { yt, end, credit, lines, dict, points, quiz }
// Secreto necesario: GEMINI_API_KEY (se guarda en Cloudflare, nunca en el repositorio).

const key = (t) => t.toLowerCase().replace(/[,?!]/g, '').replace(/\.$/, '');
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9']/g, '');

function cors(env, extra) {
  return Object.assign({
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8'
  }, extra || {});
}
const fail = (env, status, code, message) => new Response(JSON.stringify({ error: code, message }), { status, headers: cors(env) });

// 1. Transcripción con tiempos por palabra (vía no oficial: puede dejar de funcionar).
async function getTranscript(id) {
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 14)' },
    body: JSON.stringify({ context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34, hl: 'en' } }, videoId: id })
  });
  if (!r.ok) throw new Error('youtube_' + r.status);
  const p = await r.json();
  const d = p.videoDetails || {};
  const tracks = (((p.captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks) || [];
  const tr = tracks.find((t) => t.languageCode === 'en' && t.kind !== 'asr') || tracks.find((t) => (t.languageCode || '').indexOf('en') === 0);
  if (!tr) throw new Error('no_english_captions');
  const c = await fetch(tr.baseUrl + '&fmt=json3');
  if (!c.ok) throw new Error('captions_' + c.status);
  const j = await c.json();
  const words = [];
  for (const ev of j.events || []) {
    if (!ev.segs) continue;
    const text = ev.segs.map((s) => s.utf8 || '').join('');
    const hasOffsets = ev.segs.some((s) => s.tOffsetMs);
    if (hasOffsets) {
      for (const s of ev.segs) for (const w of (s.utf8 || '').split(/\s+/)) if (w.trim()) words.push([(ev.tStartMs + (s.tOffsetMs || 0)) / 1000, w.trim()]);
    } else {
      const ws = text.split(/\s+/).filter((w) => w.trim());
      const dur = (ev.dDurationMs || 2000) / 1000;
      ws.forEach((w, i) => words.push([ev.tStartMs / 1000 + dur * i / ws.length, w]));
    }
  }
  return { words, title: d.title || '', channel: d.author || '', seconds: +d.lengthSeconds || 0 };
}

// 2. Llamada a Gemini con salida JSON.
async function gemini(env, prompt) {
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.3, maxOutputTokens: 30000 } })
  });
  if (!r.ok) throw new Error('gemini_' + r.status);
  const j = await r.json();
  const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || '').join('') || '';
  return JSON.parse(text);
}

const P_LINES = (text) => `Eres profesor de inglés para hispanohablantes. Este es el texto de un vídeo en inglés (subtítulos automáticos, sin puntuación fiable):

"""${text}"""

Devuelve SOLO JSON con esta forma:
{"lines":[{"en":"...","es":"..."}],"points":[{"line":0,"phrase":"...","type":"frasal","es":"...","note":"...","ex":"...","exEs":"..."}],"quiz":[{"q":"...","o":["...","...","..."],"a":0,"why":"..."}]}

Reglas:
- lines: el texto COMPLETO y en el mismo orden, corregido (puntuación, mayúsculas, nombres propios), partido en frases cortas de 6 a 14 palabras. No añadas ni quites palabras. "es" es la traducción natural al español de España.
- points: entre 1 por cada 3 frases y 1 por cada 2, las construcciones más útiles para aprender. "line" es el índice de la frase. "phrase" debe aparecer LITERALMENTE dentro de esa frase (2 a 5 palabras seguidas). Como mucho un point por frase. "type" es uno de: "frasal" (phrasal verb), "verbo" (verbo + preposición), "expr" (expresión o colocación), "gram" (gramática). "es" = significado. "note" = explicación breve en español pensada para hispanohablantes. "ex" = un ejemplo NUEVO en inglés, "exEs" = su traducción.
- quiz: 8 preguntas en español con 3 opciones. Mezcla completar huecos con las construcciones, significado de expresiones y 2 de comprensión del vídeo. "a" es el índice de la correcta (varía su posición). "why" explica la respuesta en una frase.`;

const P_DICT = (words) => `Eres profesor de inglés para hispanohablantes. Para cada palabra de esta lista devuelve su ficha.

Palabras: ${JSON.stringify(words)}

Devuelve SOLO JSON: un objeto cuyas claves son EXACTAMENTE las palabras de la lista y cuyo valor es un array ["/IPA americana/", "traducción breve al español", "nota opcional"].
La nota (máximo 15 palabras, en español) solo si hay algo útil: falso amigo, letra muda, pronunciación difícil, contracción o uso típico. Si no, omite el tercer elemento.`;

function align(lines, words) {
  const W = words.map((w) => norm(w[1]));
  let ptr = 0;
  return lines.map((l) => {
    const toks = l.en.split(/\s+/).map(norm).filter(Boolean);
    let at = ptr;
    for (let i = ptr; i < Math.min(W.length, ptr + 25); i++) if (W[i] === toks[0] && (toks.length < 2 || W[i + 1] === toks[1] || i === ptr)) { at = i; break; }
    const t = words[Math.min(at, words.length - 1)][0];
    ptr = Math.min(W.length - 1, at + toks.length);
    return [Math.round(t * 10) / 10, l.en, l.es];
  });
}

async function prepare(id, env) {
  const tr = await getTranscript(id);
  const max = +(env.MAX_SECONDS || 360);
  const words = tr.words.filter((w) => w[0] <= max);
  if (words.length < 20) throw new Error('no_english_captions');
  const base = await gemini(env, P_LINES(words.map((w) => w[1]).join(' ')));
  const lines = align(base.lines || [], words);
  const uniq = [...new Set(lines.flatMap((l) => l[1].split(' ').map(key)))].filter(Boolean);
  const chunks = []; for (let i = 0; i < uniq.length; i += 150) chunks.push(uniq.slice(i, i + 150));
  const parts = await Promise.all(chunks.map((c) => gemini(env, P_DICT(c)).catch(() => ({}))));
  const dict = Object.assign({}, ...parts);
  const points = (base.points || []).filter((p) => {
    const l = lines[p.line]; if (!l || !p.phrase) return false;
    const a = l[1].split(' ').map(key), b = p.phrase.split(' ').map(key);
    for (let i = 0; i + b.length <= a.length; i++) if (b.every((x, k) => a[i + k] === x)) return true;
    return false;
  }).map((p) => ({ line: p.line, phrase: p.phrase, type: ['frasal', 'verbo', 'expr', 'gram'].includes(p.type) ? p.type : 'expr', es: p.es || '', note: p.note || '', ex: p.ex || '', exEs: p.exEs || '' }));
  const seen = {}; const onePerLine = points.filter((p) => (seen[p.line] ? false : (seen[p.line] = true)));
  const quiz = (base.quiz || []).filter((q) => q && q.q && Array.isArray(q.o) && q.o.length >= 2 && q.o[q.a] != null);
  const end = Math.min(tr.seconds || max, tr.seconds > max ? words[words.length - 1][0] + 2 : tr.seconds || max);
  return { yt: id, end, title: tr.title, credit: { title: tr.title, channel: tr.channel }, lines, dict, points: onePerLine, quiz, generated: true };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(env) });
    if (url.pathname === '/' || url.pathname === '/api/health') return new Response(JSON.stringify({ ok: true, key: !!env.GEMINI_API_KEY, model: env.GEMINI_MODEL }), { headers: cors(env) });
    if (url.pathname !== '/api/prepare' || req.method !== 'GET') return fail(env, 404, 'not_found', 'Ruta desconocida.');
    const id = url.searchParams.get('v') || '';
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return fail(env, 400, 'bad_id', 'Identificador de vídeo no válido.');
    if (!env.GEMINI_API_KEY) return fail(env, 500, 'no_key', 'Falta configurar la clave de Gemini en el servidor.');
    const cacheKey = new Request(url.origin + '/api/prepare?v=' + id);
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    try {
      const data = await prepare(id, env);
      const res = new Response(JSON.stringify(data), { headers: cors(env, { 'Cache-Control': 'public, max-age=2592000' }) });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    } catch (e) {
      const m = String(e && e.message || e);
      if (m === 'no_english_captions') return fail(env, 422, m, 'Este vídeo no tiene subtítulos en inglés.');
      if (m.indexOf('youtube_') === 0 || m.indexOf('captions_') === 0) return fail(env, 502, 'youtube_blocked', 'YouTube no ha dejado leer los subtítulos de este vídeo.');
      if (m.indexOf('gemini_429') === 0) return fail(env, 429, 'quota', 'Se ha agotado la cuota gratuita de IA por ahora. Prueba más tarde.');
      return fail(env, 500, 'failed', 'No se ha podido preparar el vídeo (' + m.slice(0, 60) + ').');
    }
  }
};
