// Env vars (Vercel): GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
const hits = new Map(); // simple per-user limit: 15 requests / hour (per server instance)

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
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
    const w = await fetch('https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
      action: 'query', format: 'json', generator: 'search', gsrsearch: topic, gsrlimit: '1',
      prop: 'extracts|info', inprop: 'url', explaintext: '1', exchars: '4000'
    }), { headers: { 'User-Agent': 'StudyGame/1.0' } });
    const page = Object.values((await w.json()).query?.pages || {})[0];
    if (!page?.extract) return res.status(404).json({ error: 'No Wikipedia page found' });

    // 4. Gemini: passage + MCQs ONLY from that text
    const prompt = `Using ONLY the text below, write:
1) "passage": a clear summary of about 180 words (readable in 90 seconds).
2) "questions": exactly 5 multiple-choice questions answerable ONLY from your passage. Each: {"q": string, "options": [4 strings], "answer": index 0-3, "tag": 1-3 word subtopic}.
Return JSON only: {"passage":...,"questions":[...]}. Do not add facts that are not in the text.

TEXT:
"""${page.extract}"""`;
    const g = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.3 }
      })
    });
    const gj = await g.json();
    const out = JSON.parse(gj.candidates[0].content.parts[0].text);
    const questions = (out.questions || []).filter(q =>
      q.q && Array.isArray(q.options) && q.options.length === 4 && q.answer >= 0 && q.answer <= 3
    ).slice(0, 5);
    if (!out.passage || questions.length < 3) throw new Error('bad ai output');

    res.json({ title: page.title, url: page.fullurl, passage: out.passage, questions });
  } catch (e) {
    res.status(500).json({ error: 'Something went wrong, try another topic' });
  }
}
