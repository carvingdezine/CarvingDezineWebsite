// Cloudflare Pages Function
// Route: /api/newsletter   ADMIN ONLY (Authorization: Bearer ADMIN_KEY)
//   GET                      -> { ready, from, unsubscribed: [emails], portal: [{name,email}], history: [...] }
//   POST { op:'preview', ... }-> { html }
//   POST { op:'send', campaign, test?, subject, message, btnText, btnUrl, replyTo, to:[{email,name}] }  up to 50 people per call
//        -> { results: [{ email, status: 'sent' | 'failed' | 'unsubscribed' | 'already' | 'unsure', error? }] }
//
// Sends through Mailjet. Settings needed in Cloudflare Pages (Settings > Variables and secrets):
//   MAILJET_API_KEY, MAILJET_SECRET_KEY   from the Mailjet account
//   MAIL_FROM (optional)                  the sender address, default hello@carvingdezine.com
//
// Each person gets their own email: nobody sees anybody else's address. One campaign can never reach the same person twice,
// and people who unsubscribed are skipped here, whatever the page sends.

import { neon } from '@neondatabase/serverless';
import { renderHtml, renderText, fillName } from '../_newsletter-html.js';

const SITE = 'https://carvingdezine.com';
const json = (b, s) => new Response(JSON.stringify(b), { status: s || 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const EMAIL = /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"().]{2,}$/;
const line = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

function safeEqual(a, b) { a = String(a || ''); b = String(b || ''); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
function isAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return !!env.ADMIN_KEY && !!key && safeEqual(key, env.ADMIN_KEY);
}
function token() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function ensureTables(sql) {
  await sql`CREATE TABLE IF NOT EXISTS newsletter_people (email TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, unsubscribed_at TIMESTAMPTZ)`;
  await sql`CREATE TABLE IF NOT EXISTS newsletter_campaigns (id TEXT PRIMARY KEY, subject TEXT NOT NULL, message TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS newsletter_sends (campaign TEXT NOT NULL, email TEXT NOT NULL, status TEXT NOT NULL, error TEXT, at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (campaign, email))`;
}
const errText = (m) => ((m && m.Errors) || []).map((e) => e.ErrorMessage).filter(Boolean).join(' ').slice(0, 300);

// returns one { ok, error, unsure } per message
async function mailjet(env, messages) {
  let res, body;
  try {
    res = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + btoa(env.MAILJET_API_KEY.trim() + ':' + env.MAILJET_SECRET_KEY.trim()) },
      body: JSON.stringify({ Messages: messages }),
    });
    body = await res.json().catch(() => null);
  } catch (e) {
    return messages.map(() => ({ ok: false, unsure: true, error: 'The connection to Mailjet dropped, so this one may or may not have gone.' }));
  }
  const list = body && Array.isArray(body.Messages) ? body.Messages : null;
  if (list && list.length === messages.length) return list.map((m) => (m.Status === 'success' ? { ok: true } : { ok: false, error: errText(m) || 'Mailjet refused it.', raw: JSON.stringify(m.Errors || '') }));
  const why = res.status === 401 ? 'Mailjet did not accept the keys. Check MAILJET_API_KEY and MAILJET_SECRET_KEY in Cloudflare.'
    : res.status === 429 ? 'Mailjet says the sending limit is reached. Try the rest tomorrow.'
    : (body && body.ErrorMessage) || 'Mailjet answered with error ' + res.status + '.';
  return messages.map(() => ({ ok: false, unsure: res.status >= 500 || res.ok, error: String(why).slice(0, 300) }));
}

export async function onRequest({ request, env }) {
  if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);
  const from = line(env.MAIL_FROM, 200) || 'hello@carvingdezine.com';
  const ready = !!(env.MAILJET_API_KEY && env.MAILJET_SECRET_KEY);
  try {
    const sql = neon(env.DATABASE_URL);
    if (request.method === 'GET') {
      await ensureTables(sql);
      const off = await sql`SELECT email FROM newsletter_people WHERE unsubscribed_at IS NOT NULL`;
      const history = await sql`
        SELECT c.id, c.subject, c.message, c.created_at, count(s.email) FILTER (WHERE s.status = 'sent')::int AS sent,
          count(s.email) FILTER (WHERE s.status <> 'sent')::int AS failed,
          (array_agg(s.email ORDER BY s.at) FILTER (WHERE s.status = 'sent'))[1] AS first_to
        FROM newsletter_campaigns c LEFT JOIN newsletter_sends s ON s.campaign = c.id
        GROUP BY c.id ORDER BY c.created_at DESC LIMIT 50`;
      let portal = [];
      try { portal = await sql`SELECT name, email FROM clients WHERE email IS NOT NULL AND email <> ''`; } catch (e) { /* no portal accounts yet */ }
      return json({ ready, from, unsubscribed: off.map((r) => r.email), portal, history });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const b = await request.json().catch(() => null);
    if (!b) return json({ error: 'Send a JSON body' }, 400);
    const m = { subject: line(b.subject, 200), message: String(b.message || '').slice(0, 20000), btnText: line(b.btnText, 60), btnUrl: line(b.btnUrl, 500) };
    if (b.op === 'preview') return json({ html: renderHtml(m, line(b.name, 120), '#') });
    if (b.op !== 'send') return json({ error: 'Unknown action' }, 400);

    if (!ready) return json({ error: 'Email sending is not connected yet: add the two Mailjet keys in Cloudflare.' }, 503);
    if (!m.subject || !m.message.trim()) return json({ error: 'Write a subject and a message first.' }, 400);
    const campaign = line(b.campaign, 60);
    if (!/^[\w-]{8,60}$/.test(campaign)) return json({ error: 'Reload the page and try again.' }, 400);
    const seen = {}, results = [];
    const people = (Array.isArray(b.to) ? b.to : []).map((x) => ({ email: line(x && x.email, 200).toLowerCase(), name: line(x && x.name, 120) }))
      .filter((x) => { if (!x.email || seen[x.email]) return false; seen[x.email] = 1; if (EMAIL.test(x.email)) return true; results.push({ email: x.email, status: 'failed', error: 'Not a valid email address.' }); return false; });
    if (people.length > 50) return json({ error: 'Up to 50 people at a time.' }, 400);
    if (!people.length) return json(results.length ? { results } : { error: 'Choose who to send it to.' }, results.length ? 200 : 400);

    await ensureTables(sql);
    const E = JSON.stringify(people.map((p) => ({ email: p.email, token: token() })));
    await sql`INSERT INTO newsletter_people (email, token) SELECT email, token FROM json_to_recordset(${E}::json) AS x(email text, token text) ON CONFLICT (email) DO NOTHING`;
    const rows = await sql`SELECT p.email, p.token, p.unsubscribed_at FROM newsletter_people p JOIN json_to_recordset(${E}::json) AS x(email text) ON x.email = p.email`;
    const info = {}; rows.forEach((r) => { info[r.email] = r; });
    let go = people.filter((p) => { if (info[p.email] && !info[p.email].unsubscribed_at) return true; results.push({ email: p.email, status: 'unsubscribed' }); return false; });

    if (!b.test && go.length) {
      // claim each person for this campaign before sending, so a double click or a retry cannot email them twice
      await sql`INSERT INTO newsletter_campaigns (id, subject, message) VALUES (${campaign}, ${m.subject}, ${m.message}) ON CONFLICT (id) DO NOTHING`;
      const G = JSON.stringify(go.map((p) => ({ email: p.email })));
      const won = await sql`
        INSERT INTO newsletter_sends (campaign, email, status) SELECT ${campaign}, email, 'unsure' FROM json_to_recordset(${G}::json) AS x(email text)
        ON CONFLICT (campaign, email) DO UPDATE SET status = 'unsure', error = NULL, at = now() WHERE newsletter_sends.status = 'failed'
        RETURNING email`;
      const mine = {}; won.forEach((r) => { mine[r.email] = 1; });
      go = go.filter((p) => { if (mine[p.email]) return true; results.push({ email: p.email, status: 'already' }); return false; });
    }
    if (!go.length) return json({ results });

    const reply = line(b.replyTo, 200);
    const build = (p, headers) => {
      const page = SITE + '/unsubscribe?u=' + info[p.email].token;
      const msg = {
        From: { Email: from, Name: 'Tanvi Shah, Carving Dezine' }, To: [p.name ? { Email: p.email, Name: p.name } : { Email: p.email }],
        Subject: (b.test ? '[Test] ' : '') + fillName(m.subject, p.name), HTMLPart: renderHtml(m, p.name, page), TextPart: renderText(m, p.name, page),
      };
      if (EMAIL.test(reply)) msg.ReplyTo = { Email: reply };
      // lets Gmail and others show their own unsubscribe button
      if (headers) msg.Headers = { 'List-Unsubscribe': '<' + page + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
      return msg;
    };
    const out = await mailjet(env, go.map((p) => build(p, true)));
    const again = out.map((r, i) => (!r.ok && /header/i.test(r.raw || '') ? i : -1)).filter((i) => i > -1);
    if (again.length) (await mailjet(env, again.map((i) => build(go[i], false)))).forEach((r, k) => { out[again[k]] = r; });

    const sent = go.map((p, i) => ({ email: p.email, status: out[i].ok ? 'sent' : out[i].unsure ? 'unsure' : 'failed', error: out[i].error || '' }));
    if (!b.test) {
      try {
        await sql`UPDATE newsletter_sends s SET status = x.status, error = x.error, at = now() FROM json_to_recordset(${JSON.stringify(sent)}::json) AS x(email text, status text, error text) WHERE s.campaign = ${campaign} AND s.email = x.email`;
      } catch (e) { console.error('newsletter log error:', e); } // the emails did go: still report what happened
    }
    return json({ results: results.concat(sent) });
  } catch (err) {
    console.error('newsletter error:', err);
    return json({ error: 'Server error' }, 500);
  }
}
