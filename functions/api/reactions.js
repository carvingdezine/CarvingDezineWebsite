// Cloudflare Pages Function
// Route: /api/reactions
// Likes and comments on project pages.
//   GET  ?id=<project id>                      public: like count + approved comments
//   POST { op:'like', id, undo? }              public: one like per visitor per project
//   POST { op:'comment', id, name, text, hp }  public: saved for approval (never shown until approved)
//   GET  ?all=1                                admin (Bearer ADMIN_KEY): every comment with its status, likes per project
//   PATCH { op:'approve'|'delete', cid }       admin
// No personal data: a visitor is a one-way hash of their connection, used only to stop repeat likes and spam.

import { neon } from '@neondatabase/serverless';

const json = (b, s) => new Response(JSON.stringify(b), { status: s || 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, n);
const BOT = /bot|crawl|spider|slurp|headless|curl|wget|python|axios|httpclient/i;
function safeEqual(a, b) { a = String(a || ''); b = String(b || ''); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
const isAdmin = (req, env) => !!env.ADMIN_KEY && safeEqual((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim(), env.ADMIN_KEY);
async function hash(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].slice(0, 10).map((x) => x.toString(16).padStart(2, '0')).join(''); }
const validId = (id) => /^[\w-]{1,60}$/.test(id);

let READY = false;
async function ensure(sql) {
  if (READY) return;
  await sql`CREATE TABLE IF NOT EXISTS proj_likes (project TEXT NOT NULL, voter TEXT NOT NULL, ts TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (project, voter))`;
  await sql`CREATE TABLE IF NOT EXISTS proj_comments (id SERIAL PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL,
            voter TEXT, approved BOOLEAN NOT NULL DEFAULT false, ts TIMESTAMPTZ NOT NULL DEFAULT now())`;
  READY = true;
}

export async function onRequestGet({ request, env }) {
  const u = new URL(request.url), sql = neon(env.DATABASE_URL);
  try {
    await ensure(sql);
    if (u.searchParams.get('all')) {
      if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);
      const [comments, likes] = await Promise.all([
        sql`SELECT id, project, name, text, approved, ts FROM proj_comments ORDER BY approved, ts DESC LIMIT 500`,
        sql`SELECT project, COUNT(*)::int AS n FROM proj_likes GROUP BY project ORDER BY n DESC`,
      ]);
      return json({ comments, likes });
    }
    const id = clip(u.searchParams.get('id'), 60);
    if (!validId(id)) return json({ error: 'Which project?' }, 400);
    const voter = await hash((request.headers.get('CF-Connecting-IP') || '') + '|' + (request.headers.get('User-Agent') || '') + '|' + (env.ADMIN_KEY || 'cd'));
    const [l, mine, c] = await Promise.all([
      sql`SELECT COUNT(*)::int AS n FROM proj_likes WHERE project = ${id}`,
      sql`SELECT 1 FROM proj_likes WHERE project = ${id} AND voter = ${voter}`,
      sql`SELECT name, text, ts FROM proj_comments WHERE project = ${id} AND approved ORDER BY ts LIMIT 200`,
    ]);
    return json({ likes: l[0].n, liked: mine.length > 0, comments: c });
  } catch (e) { return json({ likes: 0, liked: false, comments: [] }); }
}

export async function onRequestPost({ request, env }) {
  const ua = request.headers.get('User-Agent') || '';
  if (!ua || BOT.test(ua)) return json({ ok: true });
  const b = await request.json().catch(() => ({}));
  const id = clip(b.id, 60);
  if (!validId(id)) return json({ error: 'Which project?' }, 400);
  const sql = neon(env.DATABASE_URL);
  await ensure(sql);
  const voter = await hash((request.headers.get('CF-Connecting-IP') || '') + '|' + ua + '|' + (env.ADMIN_KEY || 'cd'));
  if (b.op === 'like') {
    if (b.undo) await sql`DELETE FROM proj_likes WHERE project = ${id} AND voter = ${voter}`;
    else await sql`INSERT INTO proj_likes (project, voter) VALUES (${id}, ${voter}) ON CONFLICT DO NOTHING`;
    const l = await sql`SELECT COUNT(*)::int AS n FROM proj_likes WHERE project = ${id}`;
    return json({ ok: true, likes: l[0].n, liked: !b.undo });
  }
  if (b.op === 'comment') {
    if (b.hp) return json({ ok: true, pending: true }); // the hidden field is only filled in by bots
    const name = clip(b.name, 60), text = clip(b.text, 1000);
    if (name.length < 2 || text.length < 2) return json({ error: 'Please add your name and a comment.' }, 400);
    if ((text.match(/https?:\/\//gi) || []).length > 1) return json({ error: 'Comments can have at most one link.' }, 400);
    const today = await sql`SELECT COUNT(*)::int AS n FROM proj_comments WHERE voter = ${voter} AND ts > now() - interval '1 day'`;
    if (today[0].n >= 5) return json({ error: 'Thanks! That is enough comments for today.' }, 429);
    await sql`INSERT INTO proj_comments (project, name, text, voter) VALUES (${id}, ${name}, ${text}, ${voter})`;
    return json({ ok: true, pending: true });
  }
  return json({ error: 'Unknown action' }, 400);
}

export async function onRequestPatch({ request, env }) {
  if (!isAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);
  const b = await request.json().catch(() => ({}));
  const cid = parseInt(b.cid, 10);
  if (!cid) return json({ error: 'Which comment?' }, 400);
  const sql = neon(env.DATABASE_URL);
  await ensure(sql);
  if (b.op === 'approve') await sql`UPDATE proj_comments SET approved = true WHERE id = ${cid}`;
  else if (b.op === 'unapprove') await sql`UPDATE proj_comments SET approved = false WHERE id = ${cid}`;
  else if (b.op === 'delete') await sql`DELETE FROM proj_comments WHERE id = ${cid}`;
  else return json({ error: 'Unknown action' }, 400);
  return json({ ok: true });
}

export async function onRequest() { return json({ error: 'Method not allowed' }, 405); }
