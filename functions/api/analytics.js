// Cloudflare Pages Function
// Route: /api/analytics?days=30  (GET, admin only: Authorization: Bearer <ADMIN_KEY>)
// Summaries of the visits recorded by /api/track, for the Analytics page in the admin.
// A "visit" is one anonymous visitor on one day (ids change daily, so visitors are counted per day).

import { neon } from '@neondatabase/serverless';

function json(body, status) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length; const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

export async function onRequestGet({ request, env }) {
  const key = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!env.ADMIN_KEY || !safeEqual(key, env.ADMIN_KEY)) return json({ error: 'Unauthorized' }, 401);
  const u = new URL(request.url);
  const days = Math.min(400, Math.max(1, parseInt(u.searchParams.get('days') || '30', 10) || 30));
  const sql = neon(env.DATABASE_URL);
  try {
    await sql`CREATE TABLE IF NOT EXISTS analytics_events (
      id BIGSERIAL PRIMARY KEY, ts TIMESTAMPTZ NOT NULL DEFAULT now(), day DATE NOT NULL DEFAULT CURRENT_DATE,
      vid TEXT, path TEXT, title TEXT, ref TEXT, utm TEXT, country TEXT, city TEXT, device TEXT, browser TEXT,
      event TEXT NOT NULL DEFAULT 'view', label TEXT)`;
    await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS region TEXT`;
    await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS lat REAL`;
    await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS lon REAL`;
    await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS secs INTEGER`;
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const prevFrom = new Date(Date.now() - days * 2 * 864e5).toISOString();
    // Likely bots: every page they opened was a long address (3 parts or more) that never existed, with no reading time
    // and no clicks. They stay in the visitor list, labelled, but are left out of every count.
    const bots = (await sql`SELECT vid FROM analytics_events WHERE ts >= ${prevFrom}::timestamptz AND vid IS NOT NULL GROUP BY vid
        HAVING COUNT(*) FILTER (WHERE event <> 'view' OR COALESCE(secs, 0) > 0) = 0
           AND BOOL_AND(COALESCE(title, '') ILIKE 'Page not found%' AND path ~ '^/+[^/]+/+[^/]+/+[^/]')`).map((r) => r.vid);
    const [daily, tot, prev, pages, refs, countries, devices, browsers, events, visits, regions, cities, missing] = await Promise.all([
      sql`SELECT day::text AS day, COUNT(DISTINCT vid)::int AS visitors, COUNT(*) FILTER (WHERE event = 'view')::int AS views
          FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) GROUP BY day ORDER BY day`,
      sql`SELECT COUNT(DISTINCT (vid, day))::int AS visits, COUNT(*) FILTER (WHERE event = 'view')::int AS views,
                 COUNT(*) FILTER (WHERE event NOT IN ('view', 'time'))::int AS actions,
                 COALESCE(SUM(secs), 0)::int AS secs,
                 COUNT(DISTINCT (vid, day)) FILTER (WHERE event IN ('form', 'whatsapp', 'email', 'phone', 'marketplace'))::int AS contacts
          FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[])`,
      sql`SELECT COUNT(DISTINCT (vid, day))::int AS visits, COUNT(*) FILTER (WHERE event = 'view')::int AS views
          FROM analytics_events WHERE ts >= ${prevFrom}::timestamptz AND vid <> ALL(${bots}::text[]) AND ts < ${since}::timestamptz`,
      sql`SELECT path, MAX(title) AS title, COUNT(*)::int AS views, COUNT(DISTINCT (vid, day))::int AS visits
          FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) AND event = 'view' AND COALESCE(title, '') NOT ILIKE 'Page not found%' GROUP BY path ORDER BY views DESC LIMIT 15`,
      sql`SELECT ref, COUNT(DISTINCT (vid, day))::int AS visits FROM analytics_events
          WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) AND event = 'view' AND ref <> '' GROUP BY ref ORDER BY visits DESC LIMIT 12`,
      sql`SELECT country, COUNT(DISTINCT (vid, day))::int AS visits FROM analytics_events
          WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) AND country <> '' GROUP BY country ORDER BY visits DESC LIMIT 12`,
      sql`SELECT device, COUNT(DISTINCT (vid, day))::int AS visits FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) GROUP BY device ORDER BY visits DESC`,
      sql`SELECT browser, COUNT(DISTINCT (vid, day))::int AS visits FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) GROUP BY browser ORDER BY visits DESC`,
      sql`SELECT event, label, COUNT(*)::int AS n FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) AND event NOT IN ('view', 'time')
          GROUP BY event, label ORDER BY n DESC LIMIT 20`,
      sql`SELECT vid, day::text AS day, MIN(ts) AS first, MAX(ts) AS last, MAX(country) AS country, MAX(region) AS region, MAX(city) AS city,
                 MAX(device) AS device, MAX(browser) AS browser, MAX(ref) AS ref,
                 COUNT(*) FILTER (WHERE event = 'view')::int AS views, COALESCE(SUM(secs), 0)::int AS secs,
                 (ARRAY_AGG(path || E'\t' || COALESCE(title, '') ORDER BY ts) FILTER (WHERE event = 'view'))[1:12] AS pages,
                 (ARRAY_AGG(event || CASE WHEN label <> '' THEN ': ' || label ELSE '' END ORDER BY ts) FILTER (WHERE event NOT IN ('view', 'time')))[1:8] AS actions
          FROM analytics_events WHERE ts >= ${since}::timestamptz GROUP BY vid, day ORDER BY MAX(ts) DESC LIMIT 40`,
      sql`SELECT country, region, COUNT(DISTINCT (vid, day))::int AS visits FROM analytics_events
          WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) AND region <> '' GROUP BY country, region ORDER BY visits DESC LIMIT 15`,
      sql`SELECT country, MAX(region) AS region, city, COUNT(DISTINCT (vid, day))::int AS visits, AVG(lat)::float8 AS lat, AVG(lon)::float8 AS lon
          FROM analytics_events WHERE ts >= ${since}::timestamptz AND vid <> ALL(${bots}::text[]) AND city <> '' GROUP BY country, city ORDER BY visits DESC LIMIT 150`,
      sql`SELECT path, COUNT(*)::int AS views, MAX(ref) AS ref, MAX(ts) AS last FROM analytics_events
          WHERE ts >= ${since}::timestamptz AND event = 'view' AND title ILIKE 'Page not found%' GROUP BY path ORDER BY views DESC LIMIT 20`,
    ]);
    const botSet = new Set(bots);
    visits.forEach((v) => { v.bot = botSet.has(v.vid); });
    return json({ days, daily, totals: tot[0], previous: prev[0], pages, refs, countries, devices, browsers, events, visits, regions, cities, missing, bots: visits.filter((v) => v.bot).length });
  } catch (err) {
    return json({ error: 'Could not read analytics' }, 500);
  }
}

export async function onRequest() { return json({ error: 'Method not allowed' }, 405); }
