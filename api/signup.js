// Env vars (Vercel): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   (the service-role key is SECRET: server only, never in index.html)
// Creates an account from just a username + password. No email is typed, confirmed or sent.
const hits = new Map(); // simple per-IP limit: 8 sign-ups / hour (per server instance)
const RESERVED = ['admin', 'administrator', 'root', 'support', 'margin', 'staff', 'moderator', 'system', 'null', 'undefined'];

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const now = Date.now();
    const list = (hits.get(ip) || []).filter(t => now - t < 36e5);
    if (list.length >= 8) return res.status(429).json({ error: 'Too many sign-ups from this network. Try again later.' });
    hits.set(ip, [...list, now]);

    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const avatar = Number(req.body?.avatar) === 1 ? 1 : 0;
    if (!/^[a-z0-9_]{3,16}$/.test(username)) return res.status(400).json({ error: 'Username must be 3–16 letters, numbers or underscores.' });
    if (password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Password must be 8–72 characters.' });
    if (RESERVED.includes(username)) return res.status(409).json({ error: 'That username is taken.' });

    const key = process.env.SUPABASE_SERVICE_ROLE_KEY, base = process.env.SUPABASE_URL;
    if (!key || !base) {
      console.error('signup: missing env var', { SUPABASE_URL: !!base, SUPABASE_SERVICE_ROLE_KEY: !!key });
      return res.status(500).json({ error: 'Sign-up is not set up on the server yet.', hint: !key ? 'SUPABASE_SERVICE_ROLE_KEY is missing in Vercel. Add it, then redeploy.' : 'SUPABASE_URL is missing in Vercel.' });
    }
    // new-style secret keys (sb_secret_...) go in the apikey header only; legacy JWT keys also go in Authorization
    const auth = key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
    const r = await fetch(`${base}/auth/v1/admin/users`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `${username}@gmail.com`, // hidden ID Supabase needs; must match email() in index.html. Never emailed (email_confirm is true)
        password,
        email_confirm: true,
        user_metadata: { username, avatar }
      })
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const msg = String(j.msg || j.message || j.error_description || j.error || '').slice(0, 160);
      if (j.error_code === 'email_exists' || /already (been )?registered|already exists/i.test(msg)) return res.status(409).json({ error: 'That username is taken.' });
      console.error('signup failed', r.status, JSON.stringify(j));
      return res.status(500).json({ error: 'Could not create the account.', hint: `Supabase said (${r.status}): ${msg || 'no message'}` });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('signup error', e);
    res.status(500).json({ error: 'Could not create the account.', hint: String(e?.message || e).slice(0, 160) });
  }
}
