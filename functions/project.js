// functions/project.js
// Route: /project?id=<project id>   (project.html is served here; /project.html redirects to /project)
//
// SEO: project.html fills in its title, description and share image with JavaScript, which search engines
// may run but link previews (WhatsApp, LinkedIn, Facebook, X) never do. This function puts the real
// values for the requested project into the page on the server, so every crawler and preview sees them:
//   <title>, meta description, canonical URL, Open Graph + Twitter tags, and schema.org JSON-LD.
// An unknown id answers 404 so search engines do not index empty "Project not found" pages.
// If anything goes wrong the page is served exactly as before.

import { neon } from '@neondatabase/serverless';

const SITE = 'https://carvingdezine.com';
const CAT = {
  ux: 'UX / UI Design', brand: 'Brand Identity', deck: 'Presentation Design', print: 'Print & Marketing',
  web: 'Interactive Web', 'design-system': 'Design System',
};

function clip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s;
}

// a bare filename ("cover.jpg") lives in images/; relative paths become absolute for crawlers
function absUrl(u) {
  u = String(u || '').trim();
  if (!u || /^data:/i.test(u)) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.indexOf('/') === -1 && /\.(jpe?g|png|webp|gif|avif)$/i.test(u)) u = 'images/' + u;
  return SITE + '/' + u.replace(/^\/+/, '');
}

function coverOf(p) {
  if (p.img && !/\.(mp4|webm|mov)$/i.test(p.img)) return p.img;
  const first = (p.images || []).find((i) => i && i.url && (i.type || 'image') === 'image' && !/\.(mp4|webm|mov)$/i.test(i.url));
  return first ? first.url : '';
}

class SetAttr {
  constructor(attr, value) { this.attr = attr; this.value = value; }
  element(el) { if (this.value) el.setAttribute(this.attr, this.value); }
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const id = (url.searchParams.get('id') || '').trim();
  // no project chosen: send people (and Google) to the Work page instead of an empty project page
  if (!id) return Response.redirect(new URL('/work', url.origin).toString(), 301);

  // the plain page, fetched without the browser's conditional headers so it can always be rewritten
  const asset = await env.ASSETS.fetch(new Request(new URL('/project', url.origin)));
  if (!asset.ok || !id) return asset;

  let p = null;
  try {
    const sql = neon(env.DATABASE_URL);
    const rows = await sql`select data from projects where id = ${id} limit 1`;
    p = rows.length ? Object.assign({}, rows[0].data, { id }) : null;
  } catch (e) {
    return asset; // database unreachable: serve the page as it is, the browser fills it in
  }

  if (!p) {
    const notFound = new HTMLRewriter()
      .on('head', { element(el) { el.append('<meta name="robots" content="noindex"/>', { html: true }); } })
      .transform(asset);
    return new Response(notFound.body, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }

  const title = clip(p.title, 90) + ' — Carving Dezine';
  const desc = clip(p.desc || p.body || ('A ' + (CAT[p.cat] || p.cat || 'design') + ' project by Carving Dezine.'), 160);
  const canonical = SITE + '/project?id=' + encodeURIComponent(id);
  const image = absUrl(coverOf(p)) || SITE + '/og-image.jpg';
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'CreativeWork',
    name: p.title,
    headline: p.title,
    description: desc,
    url: canonical,
    image,
    genre: CAT[p.cat] || p.cat || undefined,
    dateCreated: /^\d{4}$/.test(String(p.year || '')) ? String(p.year) : undefined,
    creator: { '@type': 'Person', name: 'Tanvi Shah', url: SITE + '/' },
    publisher: { '@type': 'Organization', name: 'Carving Dezine', url: SITE + '/' },
    about: p.client ? { '@type': 'Organization', name: p.client } : undefined,
  };
  const json = JSON.stringify(schema).replace(/</g, '\\u003c');

  const out = new HTMLRewriter()
    .on('title', { element(el) { el.setInnerContent(title); } })
    .on('meta[name="description"]', new SetAttr('content', desc))
    .on('link#pj-canonical', new SetAttr('href', canonical))
    .on('meta[property="og:title"]', new SetAttr('content', title))
    .on('meta[property="og:description"]', new SetAttr('content', desc))
    .on('meta[property="og:url"]', new SetAttr('content', canonical))
    .on('meta[property="og:image"]', new SetAttr('content', image))
    // the fixed 1200x630 size only describes the default share image
    .on('meta[property="og:image:width"], meta[property="og:image:height"]', { element(el) { if (image !== SITE + '/og-image.jpg') el.remove(); } })
    .on('meta[name="twitter:title"]', new SetAttr('content', title))
    .on('meta[name="twitter:description"]', new SetAttr('content', desc))
    .on('meta[name="twitter:image"]', new SetAttr('content', image))
    // the page script reuses #pj-schema, so there is never a second copy
    .on('head', { element(el) { el.append('<script type="application/ld+json" id="pj-schema">' + json + '</script>', { html: true }); } })
    .transform(asset);

  const headers = new Headers(out.headers);
  headers.delete('ETag');
  headers.set('Cache-Control', 'public, max-age=300');
  return new Response(out.body, { status: 200, headers });
}
