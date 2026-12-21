// Cloudflare Pages Function
// Route: /api/track  (POST, public)
// Records one page view or one action from the public site, for the Analytics page in the admin.
// Privacy: no cookies and no IP addresses are stored. A visitor is an anonymous id made by hashing
// IP + browser + the day + a secret, so it changes every day and cannot be traced back to a person.
// Bots, the admin and local previews are ignored.

import { neon } from '@neondatabase/serverless';

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|axios|httpclient|go-http|java\/|scrapy/i;
// hosting and cloud networks: visits from these are scripts and scanners, not people
const DATACENTRE = /amazon|aws|google cloud|google llc|microsoft|azure|digitalocean|linode|akamai|ovh|hetzner|alibaba|aliyun|tencent|huawei cloud|oracle|vultr|choopa|leaseweb|contabo|scaleway|m247|datacamp|hostinger|colocrossing|ionos|hostroyale|cdn77|zenlayer|g-core|gcore|psychz|quadranet|servers\.com|frantech|buyvm|clouvider|kamatera|upcloud|netcup|ucloud|baidu|byteplus|bytedance|volcano/i;
const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);

async function hash(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 9).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function device(ua) { return /ipad|tablet|playbook|silk/i.test(ua) ? 'Tablet' : /mobi|iphone|ipod|android/i.test(ua) ? 'Mobile' : 'Desktop'; }
function browser(ua) {
  if (/edg\//i.test(ua)) return 'Edge';
  if (/opr\/|opera/i.test(ua)) return 'Opera';
  if (/samsungbrowser/i.test(ua)) return 'Samsung';
  if (/firefox|fxios/i.test(ua)) return 'Firefox';
  if (/chrome|crios/i.test(ua)) return 'Chrome';
  if (/safari/i.test(ua)) return 'Safari';
  return 'Other';
}
// city-level position from Cloudflare, rounded to about 10 km so it never points at an address
function geo(v) { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n * 10) / 10 : null; }
function cleanPath(p) {
  p = clip(p, 200);
  if (!p.startsWith('/')) return '';
  const [path, qs] = p.split('?');
  let out = path.replace(/\.html$/i, '').replace(/\/index$/i, '/') || '/';
  if (out === '/project' && qs) { const m = /(?:^|&)id=([\w-]{1,60})/.exec(qs); if (m) out += '?id=' + m[1]; }
  return out;
}
function refHost(r, own) {
  try { const h = new URL(r).hostname.replace(/^www\./, '').toLowerCase(); return h && h !== own ? h : ''; } catch (e) { return ''; }
}

let READY = false; // the table only needs checking once per server instance
async function ensureAnalytics(sql) {
  if (READY) return;
  await sql`CREATE TABLE IF NOT EXISTS analytics_events (
    id BIGSERIAL PRIMARY KEY, ts TIMESTAMPTZ NOT NULL DEFAULT now(), day DATE NOT NULL DEFAULT CURRENT_DATE,
    vid TEXT, path TEXT, title TEXT, ref TEXT, utm TEXT, country TEXT, city TEXT, device TEXT, browser TEXT,
    event TEXT NOT NULL DEFAULT 'view', label TEXT
  )`;
  await sql`CREATE INDEX IF NOT EXISTS analytics_events_ts ON analytics_events (ts)`;
  await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS region TEXT`;
  await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS lat REAL`;
  await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS lon REAL`;
  await sql`ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS secs INTEGER`;
  READY = true;
}

export async function onRequestPost({ request, env }) {
  const ok = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  try {
    const ua = request.headers.get('User-Agent') || '';
    if (!ua || BOT.test(ua)) return ok;
    if (DATACENTRE.test(String((request.cf || {}).asOrganization || ''))) return ok;
    const raw = await request.text();
    if (raw.length > 2000) return ok;
    let b; try { b = JSON.parse(raw); } catch (e) { return ok; }
    const path = cleanPath(b.p);
    if (!path || /^\/(admin|login|logout|api)/i.test(path)) return ok;
    const own = new URL(request.url).hostname.replace(/^www\./, '');
    const ev = b.t === 'event' ? clip(b.e, 30).toLowerCase() || 'event' : b.t === 'time' ? 'time' : 'view';
    const secs = ev === 'time' ? Math.max(0, Math.min(3600, Math.round(Number(b.s) || 0))) : null;
    if (ev === 'time' && !secs) return ok;
    const ip = request.headers.get('CF-Connecting-IP') || '';
    const day = new Date().toISOString().slice(0, 10);
    const vid = await hash(ip + '|' + ua + '|' + day + '|' + (env.ADMIN_KEY || 'cd'));
    const cf = request.cf || {};
    const sql = neon(env.DATABASE_URL);
    await ensureAnalytics(sql);
    await sql`INSERT INTO analytics_events (vid, path, title, ref, utm, country, region, city, lat, lon, device, browser, event, label, secs)
              VALUES (${vid}, ${path}, ${clip(b.ti, 120)}, ${ev === 'view' ? refHost(b.r, own) : ''}, ${clip(b.u, 60)},
                      ${clip(cf.country, 4)}, ${clip(cf.region, 60)}, ${clip(cf.city, 60)}, ${geo(cf.latitude)}, ${geo(cf.longitude)}, ${device(ua)}, ${browser(ua)}, ${ev}, ${clip(b.l, 80)}, ${secs})`;
    if (Math.random() < 0.005) await sql`DELETE FROM analytics_events WHERE ts < now() - interval '400 days'`;
  } catch (e) { /* never break the site for analytics */ }
  return ok;
}

export async function onRequest() { return new Response('Method not allowed', { status: 405 }); }
