// functions/_middleware.js
// Runs in front of EVERY request to your site. It does three jobs:
//   1. Locks the private pages (/admin, /admin-portfolio) behind the login.
//   2. Hides files that must never be public (SQL scripts, notes, package files, source copies).
//   3. Adds browser security headers to every response.
//   4. SEO: sends www.carvingdezine.com to carvingdezine.com (one address, no duplicate pages), and keeps the
//      client mini-sites in /work/... out of search results (they show other companies' brands).
import { validSession } from './_session.js';

// any file or folder whose name starts with "admin", wherever it sits (/admin, /admin.html, /admin-portfolio, /old/admin.html ...)
const PRIVATE_PAGE = /(^|\/)admin[^/]*(\/|$)/i;

// anything matching these answers "404 Not found", as if the file did not exist
const HIDDEN = new RegExp(
  '^/(\\.git|\\.github|\\.env|\\.wrangler|node_modules|functions|sql)(/|$)' +
  '|\\.(sql|md|map|bak|old|orig|log|env|ya?ml|toml|ini)$' +
  '|^/(package(-lock)?\\.json|projects\\.json|clients\\.js|client-portal\\.js|sitemap\\.xml\\.js|readme\\.txt)$', 'i');

const BASE = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': "object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
};

const NO_BODY = [101, 204, 205, 304];

// client concept sites under /work/<name>/ (not the /work listing page itself)
const CLIENT_SITE = /^\/work\/[^/]+/i;

function setHeaders(h, isPrivate, noindex) {
  for (const k in BASE) h.set(k, BASE[k]);
  if (noindex && !isPrivate) h.set('X-Robots-Tag', 'noindex, follow');
  if (isPrivate) {
    h.set('Cache-Control', 'no-store');
    h.set('X-Robots-Tag', 'noindex, nofollow');
  }
}

// Adds the security headers. Uses the response as it is whenever possible (the pattern Cloudflare documents),
// and only builds a copy if the headers are read-only. This can never break a page: if anything goes wrong
// the original response is returned untouched.
function harden(res, isPrivate, noindex) {
  try {
    setHeaders(res.headers, isPrivate, noindex);
    return res;
  } catch (e1) {
    try {
      const out = new Response(NO_BODY.indexOf(res.status) > -1 ? null : res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
      setHeaders(out.headers, isPrivate, noindex);
      return out;
    } catch (e2) {
      return res;
    }
  }
}

// Pages from the old website (before the 2026 rebuild). Google and old links still send people to them,
// so they go, permanently, to the closest page that exists now instead of 'Page not found'.
const OLD_CONTACT = /^\/(contact|contactx|thankyou)\.(html|php)$/i;
const OLD_HOME = /^\/(academy|coming-soon|elements|error|hashtags|index1|proposals|timeline)\.html$/i;
// Addresses people, search engines and AI assistants often guess. Each goes to the page that answers it.
// pages that exist: a guess never redirects these
const REAL = /^\/(project|work|brand-centre|health-check|client|login|logout|admin|admin-portfolio|samples\/ux-audit-sample)(\.html)?\/?$/i;
const GUESSED = [
  [/^\/(about|about-us|aboutus|studio|team|founder|tanvi|tanvi-shah|who-we-are)\/?$/i, '/#about'],
  [/^\/(services?|what-we-do|offerings|capabilities|design-services)\/?$/i, '/#services'],
  [/^\/(portfolio|projects|case-studies|case-study|our-work|works|gallery|showcase)\/?$/i, '/work'],
  [/^\/(contact|contact-us|contactus|get-in-touch|enquiry|inquiry|hire|hire-me|quote|get-a-quote|start)\/?$/i, '/#contact'],
  [/^\/(pricing|prices|plans|packages|rates|retainer|ways-to-work)\/?$/i, '/#pricing'],
  [/^\/(brand-?center|brandcent(er|re)|brand-centre\/|brand-guidelines?|brand-kit|brand-toolkit)\/?$/i, '/brand-centre'],
  [/^\/(audit|ux-audit|design-audit|free-audit|health|healthcheck|design-health-check|website-audit)\/?$/i, '/health-check'],
  [/^\/(sample-audit|audit-sample|ux-audit-sample)\/?$/i, '/samples/ux-audit-sample'],
  [/^\/(home|index|index\.php|default\.html?)\/?$/i, '/'],
  [/^\/(testimonials|reviews|clients)\/?$/i, '/#testimonials'],
  [/^\/(faq|faqs|questions)\/?$/i, '/#faq'],
];
const OLD_WORK = /^\/(1rupeeproject|attorneyatlaw|bdrpharma|blackprelaw|bmsports|bubblegum|cadssurvey|clockworks|cloudkaptan|cribblr|cscc|disruptsurfboards|drastaphan|dwellingwell|edmondcuisine|getdq|gk2|gk2flyer1|goodcompany|helperzz|iccline|imageredefine|imageredefineprint|imageredefinewebsite|indialinksaap|kidsrack|landmarkgroup|localjini|malanda|matrixhealthcare|metalpowercorporate|metalpowerproduct|mineral|mobcast|namuaisland|picabook|pinkcandycloset|poltos|prashamrealtors|qwikentertainment|roratongaholidays|ryanastaphan|schoolmanagement|seenit|socialmediaburnout|starlight|streemantra|strike52|supplyvan|theasterisquegroup|theindieattire|theweddingknights|thi|udharii|vraj|weconnecthomes|weconnecthomesnewsletter|weconnecthomeswebsite)\.html$/i;

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  // one canonical address: www -> bare domain, same path and query, permanent
  if (url.hostname === 'www.carvingdezine.com') {
    url.hostname = 'carvingdezine.com';
    return new Response(null, { status: 301, headers: { Location: url.toString(), 'Cache-Control': 'public, max-age=86400' } });
  }
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch (e) { return harden(new Response('Bad request', { status: 400 }), false); }
  path = path.replace(/\/{2,}/g, '/');

  if (HIDDEN.test(path)) return harden(new Response('Not found', { status: 404 }), false);

  let oldTo = OLD_CONTACT.test(path) ? '/#contact' : OLD_HOME.test(path) ? '/' : OLD_WORK.test(path) ? '/work' : null;
  if (!oldTo && !REAL.test(path)) { const g = GUESSED.find((x) => x[0].test(path)); if (g) oldTo = g[1]; }
  if (oldTo && oldTo.split('#')[0].replace(/\/$/, '') === path.replace(/\/$/, '')) oldTo = null; // never send a page to itself
  if (oldTo) return new Response(null, { status: 301, headers: { Location: oldTo, 'Cache-Control': 'public, max-age=86400' } });

  if (PRIVATE_PAGE.test(path)) {
    if (!(await validSession(request, env))) {
      const back = encodeURIComponent((path + url.search).slice(0, 200));
      const loc = '/login?next=' + back;
      return harden(new Response(null, { status: 302, headers: { Location: loc, 'Cache-Control': 'no-store' } }), true);
    }
    return harden(await next(), true);
  }
  return harden(await next(), false, CLIENT_SITE.test(path));
}
