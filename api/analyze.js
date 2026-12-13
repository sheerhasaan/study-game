// Env vars (Vercel): GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
// Reads a hand-drawn sketch and labels its parts. VIP / admin only.
export const config = { maxDuration: 30 };
const hits = new Map();

// ---------- shared Gemini helper (same code is pasted in generate.js and analyze.js on purpose: each API file stays standalone) ----------
const anySignal = (...s) => (AbortSignal.any ? AbortSignal.any(s) : s[0]);

// One Gemini call. Returns { text, sources }. Errors carry .status, and .fatal when retrying is pointless (bad API key).
async function callGemini({ model, seconds, parts, config, tools, signal }) {
  const body = { contents: [{ parts }], generationConfig: config };
  if (tools) body.tools = tools;
  let g;
  try {
    g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: anySignal(signal, AbortSignal.timeout(seconds * 1000))
    });
  } catch (e) {
    if (signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
    throw Object.assign(new Error(`${model}: ${e.name === 'TimeoutError' ? 'took longer than ' + seconds + 's' : e.message}`), { status: 504 });
  }
  const gj = await g.json().catch(() => ({}));
  if (!g.ok) {
    const msg = gj?.error?.message || 'HTTP ' + g.status;
    throw Object.assign(new Error(`${model}: ${msg}`), { status: g.status, fatal: g.status === 401 || g.status === 403 || (g.status === 400 && /api key/i.test(msg)) });
  }
  const cand = gj?.candidates?.[0];
  const text = (cand?.content?.parts || []).map(p => p.text || '').join('');
  if (!text) throw Object.assign(new Error(`${model}: empty reply${gj?.promptFeedback?.blockReason ? ' (blocked: ' + gj.promptFeedback.blockReason + ')' : cand?.finishReason ? ' (' + cand.finishReason + ')' : ''}`), { status: 502 });
  const sources = (cand?.groundingMetadata?.groundingChunks || []).map(c => c.web).filter(w => w?.uri).map(w => ({ title: w.title || w.uri, uri: w.uri }));
  return { text, sources };
}

const jsonFrom = s => { const a = s.indexOf('{'), b = s.lastIndexOf('}'); if (a < 0 || b < a) throw new Error('reply was not JSON'); return JSON.parse(s.slice(a, b + 1)); };

// Run several attempts so the FIRST good answer wins. Attempt 2 starts when attempt 1 fails, or is still silent after hedgeMs.
// Each attempt is (signal) => Promise<value>; it must throw if its value is unusable. Losers are cancelled.
function hedge(attempts, hedgeMs) {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController(), errors = []; let next = 0, running = 0, failed = 0, done = false, timer;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); ctl.abort(); fn(v); };
    const start = () => {
      if (done || next >= attempts.length) return;
      const run = attempts[next++]; running++; clearTimeout(timer);
      if (next < attempts.length) timer = setTimeout(start, hedgeMs);
      Promise.resolve().then(() => run(ctl.signal)).then(v => { running--; finish(resolve, v); }, e => {
        running--; if (done || e.cancelled) return;
        errors.push(e.message); failed++;
        if (e.fatal || failed === attempts.length) return finish(reject, Object.assign(new Error(errors.join(' | ')), { errors, fatal: !!e.fatal }));
        if (running === 0) start();
      });
    };
    start();
  });
}
// ---------- end shared helper ----------


const MODELS = [['gemini-2.5-flash', 14], ['gemini-2.5-flash-lite', 14], ['gemini-flash-latest', 14]];
const thinkingOff = m => (m.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {});

const prompt = `This is a hand-drawn sketch (600x440). Work out what it shows, then break it into its visible parts.
Return JSON only: {"subject": "short name of what was drawn", "parts": [{"label": "1-3 word part name", "note": "max 12 words describing that part", "x": 0-1, "y": 0-1}]}
x,y = where that part is in the image, as fractions (0,0 = top-left, 1,1 = bottom-right). Give 3 to 8 parts, only parts actually drawn. If it is unrecognisable scribbles or blank, say so in subject and give 0 parts.`;

function cleanDrawing(o) {
  if (!o || typeof o !== 'object') throw new Error('reply had no drawing data');
  const num = v => { const n = Number(v); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5; };
  const parts = (Array.isArray(o.parts) ? o.parts : []).slice(0, 8).map(q => ({
    label: String(q?.label || '').trim().slice(0, 30), note: String(q?.note || '').trim().slice(0, 90), x: num(q?.x), y: num(q?.y)
  })).filter(q => q.label);
  return { subject: String(o.subject || 'Drawing').trim().slice(0, 60) || 'Drawing', parts };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const missing = ['GEMINI_API_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'].filter(k => !process.env[k]);
    if (missing.length) {
      console.error('analyze: missing env', missing);
      return res.status(500).json({ error: 'The drawing reader is not set up yet.', hint: `${missing.join(', ')} missing in Vercel. Add it, then redeploy.` });
    }
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Please log in' });
    const base = process.env.SUPABASE_URL, apikey = process.env.SUPABASE_ANON_KEY;

    // 1. logged in?
    const u = await fetch(`${base}/auth/v1/user`, { headers: { apikey, Authorization: `Bearer ${token}` } });
    if (!u.ok) return res.status(401).json({ error: 'Please log in' });
    const { id } = await u.json();

    // 2. is this user VIP (or admin)? Read from their own profile row (RLS-protected). Admins change this in the admin portal.
    const p = await fetch(`${base}/rest/v1/profiles?id=eq.${id}&select=status,is_admin`, { headers: { apikey, Authorization: `Bearer ${token}` } });
    const rows = p.ok ? await p.json().catch(() => []) : [];
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!(row?.status === 'vip' || row?.is_admin === true)) {
      return res.status(403).json({ error: 'Draw is for VIP members only', ...(p.ok ? {} : { hint: 'Could not read your profile (HTTP ' + p.status + '). Run setup.sql.' }) });
    }

    // 3. rate limit: 20 / hour
    const now = Date.now();
    const list = (hits.get(id) || []).filter(t => now - t < 36e5);
    if (list.length >= 20) return res.status(429).json({ error: 'Too many tries, wait a bit' });
    hits.set(id, [...list, now]);

    const image = String(req.body?.image || '');
    if (!/^[A-Za-z0-9+/=]+$/.test(image) || image.length < 200 || image.length > 3e6) return res.status(400).json({ error: 'That drawing could not be read. Draw something and try again.' });

    // 4. Gemini vision: models are raced so the first good answer wins
    const t0 = Date.now();
    let out;
    try {
      out = await hedge(MODELS.map(([m, sec]) => async signal => {
        const g = await callGemini({ model: m, seconds: sec, signal, parts: [{ inlineData: { mimeType: 'image/jpeg', data: image } }, { text: prompt }], config: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens: 1200, ...thinkingOff(m) } });
        return { value: cleanDrawing(jsonFrom(g.text)), model: m };
      }), 6000);
    } catch (e) {
      console.error('analyze failed', e.message);
      return res.status(502).json({ error: 'The drawing reader did not answer. Try again in a moment.', hint: String(e.message).slice(0, 320) });
    }
    console.log('analyze timing', JSON.stringify({ ms: Date.now() - t0, model: out.model }));
    res.json({ ...out.value, timing: { ms: Date.now() - t0, model: out.model } });
  } catch (e) {
    console.error('analyze error', e);
    res.status(500).json({ error: 'Could not analyze that, try again', hint: String(e?.message || e).slice(0, 120) });
  }
}
