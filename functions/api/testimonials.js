// Cloudflare Pages Function
// Route: /api/testimonials
// GET  (public): the testimonials shown on the home page, in your chosen order.
// POST (admin):  { testimonials: [...] } replaces the whole list. Needs
//                Authorization: Bearer <ADMIN_KEY>, the same key as /api/projects.
// The table is created on first use.

import { neon } from '@neondatabase/serverless';

function json(body, status, cache) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': cache || 'no-store' },
  });
}

function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

async function ensure(sql) {
  await sql`create table if not exists testimonials (
    id text primary key,
    data jsonb not null,
    sort integer not null default 0,
    updated_at timestamptz not null default now()
  )`;
}

async function readAll(sql) {
  const rows = await sql`select id, data from testimonials order by sort asc, updated_at desc`;
  return rows.map((r) => Object.assign({}, r.data, { id: r.id }));
}

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

function clean(t) {
  if (!t || typeof t !== 'object') return null;
  const quote = clip(t.quote, 2000), name = clip(t.name, 120);
  if (!quote || !name) return null;
  return {
    id: clip(t.id, 80) || 'tm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    quote, name,
    role: clip(t.role, 120),
    company: clip(t.company, 120),
    platform: clip(t.platform, 80),
    work: clip(t.work, 160),
    country: clip(t.country, 80),
    year: (() => { const y = parseInt(t.year, 10); return y >= 1990 && y <= 2100 ? y : null; })(),
  };
}

export async function onRequestGet({ env }) {
  try {
    const sql = neon(env.DATABASE_URL);
    await ensure(sql);
    // short public cache so a new testimonial shows within a minute
    return json({ testimonials: await readAll(sql) }, 200, 'public, max-age=60');
  } catch (err) {
    return json({ error: 'Failed to read testimonials' }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  const key = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!env.ADMIN_KEY || !safeEqual(key, env.ADMIN_KEY)) return json({ error: 'Unauthorized' }, 401);
  try {
    const body = await request.json().catch(() => ({}));
    if (!Array.isArray(body.testimonials)) return json({ error: 'Expected { testimonials: [...] }' }, 400);
    const list = body.testimonials.map(clean).filter(Boolean).slice(0, 200);
    const sql = neon(env.DATABASE_URL);
    await ensure(sql);
    await sql`delete from testimonials`;
    for (let i = 0; i < list.length; i++) {
      const t = Object.assign({}, list[i]); const id = t.id; delete t.id;
      await sql`insert into testimonials (id, data, sort, updated_at)
                values (${id}, ${JSON.stringify(t)}::jsonb, ${i}, now())
                on conflict (id) do update set data = excluded.data, sort = excluded.sort, updated_at = now()`;
    }
    return json({ ok: true, testimonials: await readAll(sql) });
  } catch (err) {
    return json({ error: 'Failed to save testimonials' }, 500);
  }
}

export async function onRequest({ request }) {
  return json({ error: 'Method not allowed' }, 405);
}
