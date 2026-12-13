// Env vars (Vercel): GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
// Any topic works: Wikipedia is used when it has a good page (fast), otherwise Gemini researches the topic with Google Search.
export const config = { maxDuration: 30 };
const hits = new Map(); // simple per-user limit: 15 requests / hour (per server instance)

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


// [model, seconds it may take]. Fastest first; the next one is started early if the first is slow or fails.
const FAST = [['gemini-2.5-flash-lite', 12], ['gemini-2.5-flash', 12], ['gemini-flash-latest', 12]];
const SEARCH = [['gemini-2.5-flash', 22], ['gemini-2.5-flash-lite', 20], ['gemini-flash-latest', 20]];
const thinkingOff = m => (m.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {});

// Turn whatever the model returned into clean questions: 4 distinct options, answer as a 0-3 number.
function cleanQuestions(arr) {
  const out = [];
  for (const q of Array.isArray(arr) ? arr : []) {
    if (!q || typeof q.q !== 'string' || !Array.isArray(q.options)) continue;
    const options = q.options.map(o => String(o ?? '').trim()).filter(Boolean);
    if (options.length !== 4 || new Set(options.map(o => o.toLowerCase())).size !== 4) continue;
    let a = q.answer;
    if (typeof a === 'string') {
      const s = a.trim();
      a = /^[A-Da-d]$/.test(s) ? 'abcd'.indexOf(s.toLowerCase()) : /^\d+$/.test(s) ? Number(s) : options.findIndex(o => o.toLowerCase() === s.toLowerCase());
    }
    a = Number(a);
    if (a === 4) a = 3; // a model that counted from 1
    if (!Number.isInteger(a) || a < 0 || a > 3) continue;
    out.push({ q: q.q.trim().slice(0, 300), options: options.map(o => o.slice(0, 200)), answer: a, tag: String(q.tag || '').trim().slice(0, 40) || 'General' });
  }
  return out.slice(0, 5);
}
function checkLesson(o) {
  const passage = String(o?.passage || '').trim();
  const questions = cleanQuestions(o?.questions);
  if (passage.length < 60) throw new Error('reply had no passage');
  if (questions.length < 3) throw new Error('reply had too few usable questions');
  return { passage, questions };
}

async function wikiLookup(topic) {
  const w = await fetch('https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
    action: 'query', format: 'json', generator: 'search', gsrsearch: topic, gsrlimit: '1', redirects: '1',
    prop: 'extracts|info', inprop: 'url', explaintext: '1', exchars: '3000'
  }), { headers: { 'User-Agent': 'StudyGame/1.0 (study game; contact via site)' }, signal: AbortSignal.timeout(5000) });
  if (!w.ok) throw new Error('Wikipedia answered HTTP ' + w.status);
  return Object.values((await w.json()).query?.pages || {})[0] || null;
}
// Is this Wikipedia page really about the topic?
function goodPage(page, topic) {
  const ex = page?.extract || '';
  if (ex.length < 500 || /may (also )?refer to/i.test(ex.slice(0, 300))) return false;
  const words = topic.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);
  if (!words.length) return true;
  const hay = (page.title + ' ' + ex.slice(0, 600)).toLowerCase();
  return words.some(w => hay.includes(w.replace(/s$/, '')));
}

const ruleText = `Write:
1) "passage": a clear, accurate summary of about 180 words (readable in 90 seconds).
2) "questions": exactly 5 multiple-choice questions answerable ONLY from your passage. Each: {"q": string, "options": [4 different strings], "answer": the index 0-3 of the correct option (a number), "tag": 1-3 word subtopic}.
Return JSON only: {"passage":...,"questions":[...]}.`;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const missing = ['GEMINI_API_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'].filter(k => !process.env[k]);
    if (missing.length) {
      console.error('generate: missing env', missing);
      return res.status(500).json({ error: 'The question writer is not set up yet.', hint: `${missing.join(', ')} missing in Vercel. Add it, then redeploy.` });
    }
    const topic = String(req.body?.topic || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (topic.length < 2) return res.status(400).json({ error: 'Enter a topic' });
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Please log in' });

    const t0 = Date.now();
    const wikiP = wikiLookup(topic).catch(e => ({ failed: e.message })); // starts now, while we check the login
    // 1. must be logged in
    const u = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
    if (!u.ok) return res.status(401).json({ error: 'Please log in' });
    const { id } = await u.json();
    // 2. rate limit
    const now = Date.now();
    const list = (hits.get(id) || []).filter(t => now - t < 36e5);
    if (list.length >= 15) return res.status(429).json({ error: 'Too many requests, try later' });
    hits.set(id, [...list, now]);

    // 3. source text: Wikipedia if it has a good page, otherwise research the web
    const page = await wikiP;
    const useWiki = goodPage(page, topic);
    const tWiki = Date.now() - t0;
    const notes = [];
    if (page?.failed) notes.push('Wikipedia: ' + page.failed);

    let lesson, model, title = topic, url = '', source = 'Web search';
    if (useWiki) {
      const prompt = `Using ONLY the text below, ${ruleText}\nDo not add facts that are not in the text.\n\nTEXT:\n"""${page.extract}"""`;
      try {
        ({ value: lesson, model } = await hedge(FAST.map(([m, sec]) => async signal => {
          const r = await callGemini({ model: m, seconds: sec, signal, parts: [{ text: prompt }], config: { responseMimeType: 'application/json', temperature: 0.3, maxOutputTokens: 1800, ...thinkingOff(m) } });
          return { value: checkLesson(jsonFrom(r.text)), model: m };
        }), 4500).then(r => r));
        title = page.title; url = page.fullurl; source = 'Wikipedia';
      } catch (e) { notes.push(e.message); if (e.fatal) return res.status(502).json({ error: 'The question writer did not answer. Try again in a moment.', hint: notes.join(' | ').slice(0, 320) }); }
    }
    if (!lesson) { // no good Wikipedia page (or it failed): research the topic with Google Search
      const prompt = `Research the topic "${topic}" using Google Search (if it is ambiguous, pick the most likely school or general-knowledge meaning). Then ${ruleText}\nBase everything on facts you found.`;
      try {
        const r = await hedge(SEARCH.map(([m, sec]) => async signal => {
          const g = await callGemini({ model: m, seconds: sec, signal, parts: [{ text: prompt }], tools: [{ google_search: {} }], config: { temperature: 0.3, maxOutputTokens: 2200, ...thinkingOff(m) } });
          return { value: checkLesson(jsonFrom(g.text)), model: m, sources: g.sources };
        }), 9000);
        lesson = r.value; model = r.model; url = r.sources?.[0]?.uri || ''; title = topic.charAt(0).toUpperCase() + topic.slice(1);
      } catch (e) {
        notes.push(e.message); console.error('generate failed', notes);
        return res.status(502).json({ error: 'The question writer did not answer. Try again in a moment.', hint: notes.join(' | ').slice(0, 320) });
      }
    }
    const timing = { sourceMs: tWiki, totalMs: Date.now() - t0, model, source };
    console.log('generate timing', JSON.stringify(timing));
    res.json({ title, url, source, passage: lesson.passage, questions: lesson.questions, timing });
  } catch (e) {
    console.error('generate error', e);
    res.status(500).json({ error: 'Something went wrong, try another topic', hint: String(e?.message || e).slice(0, 120) });
  }
}
