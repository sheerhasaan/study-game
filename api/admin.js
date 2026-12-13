// Env vars (Vercel): SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY   (service-role key is SECRET: server only)
// Every request is checked here on the server: valid login + profiles.is_admin = true. The browser is never trusted.
const hits = new Map(); // per-admin limit: 120 requests / minute (per server instance)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  try {
    const base = process.env.SUPABASE_URL, anon = process.env.SUPABASE_ANON_KEY, svc = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const missing = [['SUPABASE_URL', base], ['SUPABASE_ANON_KEY', anon], ['SUPABASE_SERVICE_ROLE_KEY', svc]].filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) return res.status(500).json({ error: 'The admin API is not set up yet.', hint: `${missing.join(', ')} missing in Vercel. Add it, then redeploy.` });
    const svcAuth = String(svc).startsWith('sb_') ? { apikey: svc } : { apikey: svc, Authorization: `Bearer ${svc}` };
    const sv = (path, init = {}) => fetch(base + path, {
      ...init, headers: { ...svcAuth, 'Content-Type': 'application/json', ...init.headers }
    });

    // 1. valid login?
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Please sign in' });
    const u = await fetch(`${base}/auth/v1/user`, { headers: { apikey: anon, Authorization: `Bearer ${token}` } });
    if (!u.ok) return res.status(401).json({ error: 'Please sign in' });
    const { id } = await u.json();
    if (!UUID.test(String(id))) return res.status(401).json({ error: 'Please sign in' });

    // 2. is_admin comes from the database; browsers cannot write that column
    const p = await sv(`/rest/v1/profiles?id=eq.${id}&select=username,is_admin`);
    if (!p.ok) { const pj = await p.json().catch(() => ({})); return res.status(500).json({ error: 'Could not check admin status.', hint: `Supabase said (${p.status}): ${String(pj.message || pj.msg || pj.error || 'no message').slice(0, 140)}. Check SUPABASE_SERVICE_ROLE_KEY and run setup.sql.` }); }
    const me = (await p.json().catch(() => []))?.[0];
    if (me?.is_admin !== true) return res.status(403).json({ error: 'This account is not an admin.' });

    // 3. rate limit
    const now = Date.now();
    const list = (hits.get(id) || []).filter(t => now - t < 6e4);
    if (list.length >= 120) return res.status(429).json({ error: 'Slow down for a moment.' });
    hits.set(id, [...list, now]);

    const { action } = req.body || {};

    if (action === 'me') return res.json({ username: me.username });

    if (action === 'users') {
      const ur = await sv('/rest/v1/rpc/admin_users', { method: 'POST', body: '{}' });
      if (!ur.ok) {
        const ut = await ur.text(); console.error('admin_users failed', ur.status, ut);
        let um = ''; try { const uj = JSON.parse(ut); um = String(uj.message || uj.msg || uj.error || '').slice(0, 140); } catch {}
        return res.status(500).json({ error: 'Could not load users. Has setup.sql been run?', hint: `Supabase said (${ur.status}): ${um || 'no message'}` });
      }
      const users = await ur.json();
      let act = []; // activity numbers are optional: if setup.sql step 2 has not been run, the table just shows dashes
      try { const ar = await sv('/rest/v1/rpc/admin_activity', { method: 'POST', body: '{}' }); if (ar.ok) act = await ar.json(); } catch {}
      const a = new Map(act.map(x => [x.user_id, x]));
      return res.json({
        users: users.map(x => {
          const s = a.get(x.id) || {};
          return {
            id: x.id, username: x.username, avatar: Number(x.avatar) === 1 ? 1 : 0,
            status: x.status, isAdmin: x.is_admin === true,
            joined: x.created_at, lastSeen: x.last_sign_in_at, lastAnswer: s.last_answer_at || null,
            answers: s.answers ?? null, correct: s.correct ?? null, points: s.points ?? null, drawings: s.drawings ?? null
          };
        })
      });
    }

    if (action === 'setStatus') {
      const { userId, status } = req.body;
      if (!UUID.test(String(userId)) || !['normal', 'vip'].includes(status)) return res.status(400).json({ error: 'Bad request' });
      const r = await sv(`/rest/v1/profiles?id=eq.${userId}&is_admin=eq.false`, {
        method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ status })
      });
      const rows = r.ok ? await r.json() : [];
      if (!rows.length) return res.status(404).json({ error: 'User not found, or that account is an admin.' });
      return res.json({ ok: true, status: rows[0].status });
    }

    res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('admin error', e);
    res.status(500).json({ error: 'Server error. Try again.' });
  }
}
