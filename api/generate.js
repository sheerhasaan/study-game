// Env vars (Vercel): GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
const hits = new Map(); // simple per-user limit: 15 requests / hour (per server instance)
// [model, seconds it may take]. Fastest first. Each has its own free quota, so if one is busy, slow or out of requests the next one is tried.
const MODELS = [['gemini-2.5-flash-lite', 11], ['gemini-2.5-flash', 9], ['gemini-flash-latest', 8]];

// Ask Gemini for JSON. Throws an Error with .status and .fatal (true = a wrong/blocked key, no point retrying).
async function askGemini(prompt, model, seconds) {
  const generationConfig = { responseMimeType: 'application/json', temperature: 0.3, maxOutputTokens: 1800 };
  if (model.startsWith('gemini-2.5')) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  let g;
  try {
    g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig }),
      signal: AbortSignal.timeout(seconds * 1000) // a stuck model must not eat the whole request
    });
  } catch (e) {
    throw Object.assign(new Error(`${model}: ${e.name === 'TimeoutError' || e.name === 'AbortError' ? 'took longer than ' + seconds + 's' : e.message}`), { status: 504 });
  }
  const gj = await g.json().catch(() => ({}));
  if (!g.ok) throw Object.assign(new Error(`${model}: ${gj?.error?.message || 'HTTP ' + g.status}`), { status: g.status, fatal: [400, 401, 403].includes(g.status) });
  const text = (gj?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  if (!text) throw Object.assign(new Error(`${model}: empty reply${gj?.promptFeedback?.blockReason ? ' (blocked: ' + gj.promptFeedback.blockReason + ')' : ''}`), { status: 502 });
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  try { return JSON.parse(text.slice(a, b + 1)); }
  catch { throw Object.assign(new Error(`${model}: reply was not valid JSON`), { status: 502 }); }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    if (!process.env.GEMINI_API_KEY || !process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
      const missing = ['GEMINI_API_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'].filter(k => !process.env[k]);
      console.error('generate: missing env', missing);
      return res.status(500).json({ error: 'The question writer is not set up yet.', hint: `${missing.join(', ')} missing in Vercel. Add it, then redeploy.` });
    }
    // 1. must be logged in
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const u = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
    });
    if (!u.ok) return res.status(401).json({ error: 'Please log in' });
    const { id } = await u.json();

    // 2. rate limit
    const now = Date.now();
    const list = (hits.get(id) || []).filter(t => now - t < 36e5);
    if (list.length >= 15) return res.status(429).json({ error: 'Too many requests, try later' });
    hits.set(id, [...list, now]);

    // 3. Wikipedia text
    const topic = String(req.body?.topic || '').trim().slice(0, 80);
    if (topic.length < 2) return res.status(400).json({ error: 'Enter a topic' });
    const t0 = Date.now();
    let page;
    try {
      const w = await fetch('https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
        action: 'query', format: 'json', generator: 'search', gsrsearch: topic, gsrlimit: '1',
        prop: 'extracts|info', inprop: 'url', explaintext: '1', exchars: '3000'
      }), { headers: { 'User-Agent': 'StudyGame/1.0 (study game; contact via site)' }, signal: AbortSignal.timeout(8000) });
      if (!w.ok) throw new Error('Wikipedia answered HTTP ' + w.status);
      page = Object.values((await w.json()).query?.pages || {})[0];
    } catch (e) {
      console.error('generate: wikipedia failed', e);
      return res.status(502).json({ error: 'Could not reach Wikipedia. Try again in a moment.', hint: String(e.message).slice(0, 120) });
    }
    if (!page?.extract) return res.status(404).json({ error: 'No Wikipedia page found for that topic. Try different words.' });

    // 4. Gemini: passage + MCQs ONLY from that text
    const prompt = `Using ONLY the text below, write:
1) "passage": a clear summary of about 180 words (readable in 90 seconds).
2) "questions": exactly 5 multiple-choice questions answerable ONLY from your passage. Each: {"q": string, "options": [4 strings], "answer": index 0-3, "tag": 1-3 word subtopic}.
Return JSON only: {"passage":...,"questions":[...]}. Do not add facts that are not in the text.

TEXT:
"""${page.extract}"""`;
    const tWiki = Date.now() - t0;
    let out, usedModel; const errors = [];
    for (const [model, seconds] of MODELS) {
      try {
        const o = await askGemini(prompt, model, seconds);
        const questions = (o.questions || []).filter(q =>
          q && q.q && Array.isArray(q.options) && q.options.length === 4 && q.answer >= 0 && q.answer <= 3
        ).slice(0, 5);
        if (!o.passage || questions.length < 3) throw Object.assign(new Error(`${model}: reply had too few usable questions`), { status: 502 });
        out = { passage: o.passage, questions }; usedModel = model;
        break;
      } catch (e) { errors.push(e.message); console.error('generate: gemini failed', e.message); if (e.fatal) break; }
    }
    if (!out) return res.status(502).json({ error: 'The question writer did not answer. Try again in a moment.', hint: (errors.join(' | ') || 'unknown').slice(0, 320) });

    const timing = { wikipediaMs: tWiki, aiMs: Date.now() - t0 - tWiki, model: usedModel };
    console.log('generate timing', JSON.stringify(timing));
    res.json({ title: page.title, url: page.fullurl, passage: out.passage, questions: out.questions, timing });
  } catch (e) {
    console.error('generate error', e);
    res.status(500).json({ error: 'Something went wrong, try another topic', hint: String(e?.message || e).slice(0, 120) });
  }
}
