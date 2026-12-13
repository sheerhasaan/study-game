// Open  https://YOUR-SITE/api/health  in a browser. It checks every connection (Vercel variables, Supabase, the database setup, Gemini,
// Wikipedia) and tells you exactly what to fix. It never shows a secret.
export const config = { maxDuration: 30 };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export default async function handler(req, res) {
  const t0 = Date.now();
  const base = process.env.SUPABASE_URL, anon = process.env.SUPABASE_ANON_KEY, svc = process.env.SUPABASE_SERVICE_ROLE_KEY, gem = process.env.GEMINI_API_KEY;
  const C = (name, ok, detail, fix) => ({ name, ok, detail: String(detail ?? ''), fix: ok ? '' : fix });
  const svcAuth = String(svc || '').startsWith('sb_') ? { apikey: svc } : { apikey: svc, Authorization: `Bearer ${svc}` };
  const sv = (p, init = {}) => fetch(base + p, { ...init, headers: { ...svcAuth, 'Content-Type': 'application/json', ...init.headers }, signal: AbortSignal.timeout(8000) });
  const why = async r => { const j = await r.json().catch(() => ({})); return String(j.message || j.msg || j.error_description || j.error || 'HTTP ' + r.status).slice(0, 150); };
  const guard = (name, fix, fn) => fn().catch(e => [C(name, false, e.name === 'TimeoutError' ? 'timed out' : e.message, fix)]);

  const env = [['SUPABASE_URL', base], ['SUPABASE_ANON_KEY', anon], ['SUPABASE_SERVICE_ROLE_KEY', svc], ['GEMINI_API_KEY', gem]]
    .map(([k, v]) => C('Vercel variable ' + k, !!v, v ? 'set' : 'MISSING', `Add ${k} in Vercel (Settings, Environment Variables), then redeploy.`));

  const jobs = [];
  if (base && anon) jobs.push(guard('Supabase login settings', 'Check SUPABASE_URL and SUPABASE_ANON_KEY.', async () => {
    const r = await fetch(base + '/auth/v1/settings', { headers: { apikey: anon }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [C('Supabase accepts the anon key', false, await why(r), 'SUPABASE_ANON_KEY (or SUPABASE_URL) is wrong. Copy them again from Supabase, Project Settings, API, then redeploy.')];
    const s = await r.json().catch(() => ({}));
    return [C('Supabase accepts the anon key', true, 'yes'),
      C('Email provider is ON (needed for username log-in, nothing is emailed)', s?.external?.email === true, s?.external?.email === true ? 'on' : 'OFF', 'Supabase, Authentication, Sign In / Providers, Email: turn Enable Email provider ON.'),
      C('Confirm email is OFF', s?.mailer_autoconfirm === true, s?.mailer_autoconfirm === true ? 'off (good)' : 'ON', 'Supabase, Authentication, Sign In / Providers, Email: turn Confirm email OFF.')];
  }));
  if (base && svc) {
    jobs.push(guard('Supabase service key', 'Copy the secret key again from Supabase (Project Settings, API) into SUPABASE_SERVICE_ROLE_KEY, then redeploy.', async () => {
      const r = await sv('/auth/v1/admin/users?per_page=1');
      return [C('Supabase accepts the service key', r.ok, r.ok ? 'yes' : await why(r), 'SUPABASE_SERVICE_ROLE_KEY is wrong. Copy the secret key from Supabase (Project Settings, API), update it in Vercel, then redeploy.')];
    }));
    for (const [t, cols] of [['profiles', 'id,username,avatar,status,is_admin'], ['answers', 'user_id,topic,tag,correct,points,created_at'], ['drawings', 'user_id,subject'], ['flags', 'user_id']]) {
      jobs.push(guard('Table ' + t, 'Run the whole setup.sql in the Supabase SQL Editor.', async () => {
        const r = await sv(`/rest/v1/${t}?select=${cols}&limit=1`);
        return [C(`Database table "${t}" has the columns the site needs`, r.ok, r.ok ? 'ok' : await why(r), 'Run the whole setup.sql in the Supabase SQL Editor.')];
      }));
    }
    jobs.push(guard('Admins', 'Run setup.sql, then make yourself admin (see below).', async () => {
      const r = await sv('/rest/v1/profiles?select=username&is_admin=eq.true');
      if (!r.ok) return [C('At least one admin exists', false, await why(r), 'Run the whole setup.sql in the Supabase SQL Editor.')];
      const rows = await r.json().catch(() => []);
      const names = rows.map(x => x.username).join(', ');
      return [C('At least one admin exists', rows.length > 0, rows.length ? 'admins: ' + names : 'nobody is an admin yet', "In the Supabase SQL Editor run:  update public.profiles set is_admin = true where username = 'YOUR_USERNAME';")];
    }));
    for (const f of ['admin_users', 'admin_activity']) {
      jobs.push(guard('Function ' + f, 'Run the whole setup.sql in the Supabase SQL Editor.', async () => {
        const r = await sv('/rest/v1/rpc/' + f, { method: 'POST', body: '{}' });
        return [C(`Database function ${f}() exists`, r.ok, r.ok ? 'ok' : await why(r), 'Run the whole setup.sql in the Supabase SQL Editor.')];
      }));
    }
    jobs.push(guard('Function leaderboard', 'Run the whole setup.sql in the Supabase SQL Editor.', async () => {
      const r = await sv('/rest/v1/rpc/leaderboard', { method: 'POST', body: '{}' });
      return [C('Database function leaderboard() exists', r.ok, r.ok ? 'ok' : await why(r), 'Run the whole setup.sql in the Supabase SQL Editor.')];
    }));
  }
  if (gem) jobs.push(guard('Gemini', 'Check GEMINI_API_KEY (create a key at aistudio.google.com) and redeploy.', async () => {
    const t = Date.now();
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': gem },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with the single word OK.' }] }], generationConfig: { maxOutputTokens: 8, thinkingConfig: { thinkingBudget: 0 } } }),
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) return [C('Gemini answers (question writer + drawing reader)', false, await why(r), 'GEMINI_API_KEY is wrong, out of quota or blocked. Create a fresh key at aistudio.google.com, update it in Vercel, then redeploy.')];
    return [C('Gemini answers (question writer + drawing reader)', true, `yes, ${Date.now() - t} ms for a tiny request`)];
  }));
  jobs.push(guard('Wikipedia', 'Wikipedia could not be reached. Topics will use web search instead, so this is not fatal.', async () => {
    const t = Date.now();
    const r = await fetch('https://en.wikipedia.org/w/api.php?action=query&format=json&titles=Earth', { headers: { 'User-Agent': 'StudyGame/1.0' }, signal: AbortSignal.timeout(6000) });
    return [C('Wikipedia reachable', r.ok, r.ok ? `yes, ${Date.now() - t} ms` : 'HTTP ' + r.status, 'Wikipedia could not be reached. Topics will use web search instead, so this is not fatal.')];
  }));

  const checks = [...env, ...(await Promise.all(jobs)).flat()];
  const bad = checks.filter(c => !c.ok);
  const out = { ok: bad.length === 0, problems: bad.length, ms: Date.now() - t0, checks };
  res.setHeader('Cache-Control', 'no-store');
  if (!(req.headers.accept || '').includes('text/html') || req.query?.json) return res.status(200).json(out);
  const rows = checks.map(c => `<li class="${c.ok ? 'ok' : 'bad'}"><b>${c.ok ? 'OK' : 'FIX'}</b><div><strong>${esc(c.name)}</strong><span>${esc(c.detail)}</span>${c.ok ? '' : `<em>${esc(c.fix)}</em>`}</div></li>`).join('');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(200).send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Health check · Margin</title>
<style>*{box-sizing:border-box;margin:0}body{font-family:Onest,system-ui,sans-serif;background:#f4f4f4;color:#0a0a0a;padding:12px;line-height:1.5}
.top{max-width:860px;margin:0 auto 12px;background:#0f2f63;color:#fff;border-radius:32px;padding:28px 32px}.top h1{font-size:clamp(30px,6vw,52px);font-weight:500;text-transform:uppercase;line-height:.95;letter-spacing:-.02em}.top p{margin-top:12px;color:rgba(255,255,255,.8)}
ul{max-width:860px;margin:0 auto;list-style:none;background:#fff;border:1px solid #e6e8ec;border-radius:32px;overflow:hidden}li{display:flex;gap:14px;padding:16px 24px;border-bottom:1px solid #e6e8ec}li:last-child{border:0}
li b{flex:none;width:44px;height:26px;border-radius:99px;font-size:11px;letter-spacing:.06em;display:grid;place-items:center}.ok b{background:#8fe3c8;color:#0b3d2e}.bad b{background:#ffd3da;color:#8a1236}
li div{display:flex;flex-direction:column;gap:2px;font-size:14px}li span{color:#717784;font-size:13px}li em{font-style:normal;color:#8a1236;font-size:13px}</style></head><body>
<div class="top"><h1>${out.ok ? 'All connected' : out.problems + (out.problems === 1 ? ' thing to fix' : ' things to fix')}</h1><p>${out.ok ? 'Every connection checked out.' : 'Fix the red items below, then reload this page.'} Checked in ${out.ms} ms.</p></div><ul>${rows}</ul></body></html>`);
}
