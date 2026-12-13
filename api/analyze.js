// Env vars (Vercel): GEMINI_API_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
const hits = new Map();

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const base = process.env.SUPABASE_URL, apikey = process.env.SUPABASE_ANON_KEY;

    // 1. logged in?
    const u = await fetch(`${base}/auth/v1/user`, { headers: { apikey, Authorization: `Bearer ${token}` } });
    if (!u.ok) return res.status(401).json({ error: 'Please log in' });
    const { id } = await u.json();

    // 2. is this user VIP (or admin)? Read from their own profile row, RLS-protected. Admins set this in the admin portal.
    const p = await fetch(`${base}/rest/v1/profiles?id=eq.${id}&select=status,is_admin`, { headers: { apikey, Authorization: `Bearer ${token}` } });
    const row = (await p.json())?.[0];
    if (!(row?.status === 'vip' || row?.is_admin === true)) return res.status(403).json({ error: 'Draw is for VIP members only' });

    // 3. rate limit: 20 / hour
    const now = Date.now();
    const list = (hits.get(id) || []).filter(t => now - t < 36e5);
    if (list.length >= 20) return res.status(429).json({ error: 'Too many tries, wait a bit' });
    hits.set(id, [...list, now]);

    const image = String(req.body?.image || '');
    if (!/^[A-Za-z0-9+/=]+$/.test(image) || image.length > 1.5e6) return res.status(400).json({ error: 'Bad image' });

    // 4. Gemini vision
    const prompt = `This is a hand-drawn sketch (600x440). Work out what it shows, then break it into its visible parts.
Return JSON only: {"subject": "short name of what was drawn", "parts": [{"label": "1-3 word part name", "note": "max 12 words describing that part", "x": 0-1, "y": 0-1}]}
x,y = where that part is in the image, as fractions (0,0 = top-left, 1,1 = bottom-right). Give 3 to 8 parts, only parts actually drawn. If it is unrecognisable scribbles, say so in subject and give 0 parts.`;
    const g = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ inlineData: { mimeType: 'image/jpeg', data: image } }, { text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
      })
    });
    const gj = await g.json().catch(() => ({}));
    if (!g.ok) return res.status(502).json({ error: 'The drawing reader did not answer. Try again in a moment.', hint: String(gj?.error?.message || 'HTTP ' + g.status).slice(0, 160) });
    const raw = (gj?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    const out = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    const parts = (out.parts || []).slice(0, 8).map(q => ({
      label: String(q.label || '').slice(0, 30), note: String(q.note || '').slice(0, 90),
      x: Math.min(1, Math.max(0, +q.x || 0)), y: Math.min(1, Math.max(0, +q.y || 0))
    })).filter(q => q.label);
    res.json({ subject: String(out.subject || 'Drawing').slice(0, 60), parts });
  } catch (e) {
    console.error('analyze error', e);
    res.status(500).json({ error: 'Could not analyze that, try again', hint: String(e?.message || e).slice(0, 120) });
  }
}
