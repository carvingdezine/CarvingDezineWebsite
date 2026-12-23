// Route: /unsubscribe?u=<token>   the link at the bottom of every newsletter
// GET shows a button (mail scanners open links by themselves, so opening the page must not unsubscribe anybody).
// POST does it. Mail apps with their own unsubscribe button also POST here.
import { neon } from '@neondatabase/serverless';

function page(title, body, status) {
  return new Response('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/><title>' + title + ' | Carving Dezine</title>'
    + '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b0d;color:#f4f4f6;font:17px/1.6 Outfit,"Segoe UI",Arial,sans-serif}main{max-width:460px;padding:32px;text-align:center}h1{font-size:30px;line-height:1.2;margin:0 0 12px}p{color:#b9b9c2;margin:0 0 26px}button,a.b{display:inline-block;background:#e8001d;color:#fff;border:0;border-radius:10px;padding:14px 26px;font:600 16px Outfit,"Segoe UI",Arial,sans-serif;cursor:pointer;text-decoration:none}</style></head><body><main><h1>'
    + title + '</h1>' + body + '</main></body></html>', { status: status || 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}

export async function onRequest({ request, env }) {
  const u = new URL(request.url).searchParams.get('u') || '';
  const home = '<a class="b" href="/">Go to carvingdezine.com</a>';
  const bad = () => page('This link is not complete', '<p>Please open the unsubscribe link from the email again, or reply to that email and I will take you off the list.</p>' + home, 404);
  if (!/^[\w-]{20,60}$/.test(u)) return bad();
  if (request.method === 'GET' || request.method === 'HEAD') return page('Stop these emails?', '<p>You will not get any more newsletters from Carving Dezine.</p><form method="post"><button type="submit">Unsubscribe</button></form>');
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  try {
    const sql = neon(env.DATABASE_URL);
    const r = await sql`UPDATE newsletter_people SET unsubscribed_at = COALESCE(unsubscribed_at, now()) WHERE token = ${u} RETURNING email`;
    return r.length ? page('You are unsubscribed', '<p>You will not get any more newsletters from Carving Dezine.</p>' + home) : bad();
  } catch (e) {
    console.error('unsubscribe error:', e);
    return page('That did not work', '<p>Please try again in a minute, or reply to the email and I will take you off the list.</p>' + home, 500);
  }
}
