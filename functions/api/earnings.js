// /functions/api/earnings.js
// ADMIN-ONLY. Stores your project list and payment history (imported from Projects.xlsx) in Neon.
// Same auth as the other functions:  Authorization: Bearer <ADMIN_KEY>
// Same settings as the other functions: DATABASE_URL and ADMIN_KEY (Cloudflare Pages > Settings > Variables).
//
//   GET   /api/earnings   -> { projects, payments, meta }   (rows with payout=true are money paid to freelancers)
//   POST  { projects, payments, meta }  -> replaces everything with the new import
//   PATCH { op: 'save-project',   project: {...} }   -> add (no num) or update one project, returns it
//   PATCH { op: 'set-rupees', items: [{num, usd, inr}] } -> real rupees for dollar projects, from the sheet
//   PATCH { op: 'sync-projects', items: [{num, set: {...}}] } -> corrections from the sheet; only the fields in set, never name or number
//   PATCH { op: 'delete-project', num }               -> deletes the project and its payments
//   PATCH { op: 'save-payment',   payment: {...} }   -> add (no id) or update one dated payment, returns it
//   PATCH { op: 'delete-payment', id }                -> deletes one payment
//   PATCH { op: 'rename-client', names: [...], to, freelancer } -> merges duplicate spellings of one client
//         (or one freelancer: payouts only) into a single name, on their projects and payments
// After the first import the database is the master copy: everything can be edited in the admin.
//
// The three tables are created automatically on the first import, so there is no SQL step.
// Client emails, transaction IDs and links are never stored: the import page does not send them.

import { neon } from '@neondatabase/serverless'; // same import as your other functions

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function checkAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return !!env.ADMIN_KEY && !!key && safeEqual(key, env.ADMIN_KEY);
}

async function ensureTables(sql) {
  await sql`CREATE TABLE IF NOT EXISTS earn_projects (
    num INTEGER PRIMARY KEY, status TEXT, name TEXT, scope TEXT, client TEXT, country TEXT, source TEXT,
    start_label TEXT, start_year INTEGER, end_label TEXT, mode TEXT, pay_status TEXT, currency TEXT,
    received NUMERIC, cost NUMERIC, recv_raw TEXT, cost_raw TEXT, tds_raw TEXT, pend_raw TEXT,
    counted BOOLEAN NOT NULL DEFAULT false, flag TEXT
  )`;
  await sql`CREATE TABLE IF NOT EXISTS earn_payments (
    id SERIAL PRIMARY KEY, year INTEGER NOT NULL, project TEXT, client TEXT,
    amount_inr NUMERIC NOT NULL, date_label TEXT, matched BOOLEAN NOT NULL DEFAULT false
  )`;
  await sql`CREATE TABLE IF NOT EXISTS earn_meta (key TEXT PRIMARY KEY, value JSONB NOT NULL)`;
  // "payout" = money paid TO a freelancer (Project Source "Freelancer"), kept apart from income
  await sql`ALTER TABLE earn_projects ADD COLUMN IF NOT EXISTS payout BOOLEAN NOT NULL DEFAULT false`;
  await sql`ALTER TABLE earn_payments ADD COLUMN IF NOT EXISTS payout BOOLEAN NOT NULL DEFAULT false`;
  // each payment belongs to a project (by its #), and may be in any currency
  await sql`ALTER TABLE earn_payments ADD COLUMN IF NOT EXISTS project_num INTEGER`;
  await sql`ALTER TABLE earn_payments ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'INR'`;
  // TDS an Indian client deducted before paying (the amount received is after TDS)
  await sql`ALTER TABLE earn_projects ADD COLUMN IF NOT EXISTS tds NUMERIC`;
  await sql`ALTER TABLE earn_payments ADD COLUMN IF NOT EXISTS tds NUMERIC`;
  // invoice or reference number, and free notes, kept per project
  await sql`ALTER TABLE earn_projects ADD COLUMN IF NOT EXISTS invoice TEXT`;
  await sql`ALTER TABLE earn_projects ADD COLUMN IF NOT EXISTS notes TEXT`;
  // the quote can be in one currency (often USD) and the money received in another (INR after conversion)
  await sql`ALTER TABLE earn_projects ADD COLUMN IF NOT EXISTS cost_currency TEXT`;
  // where a payment came from: 'sheet' = a yearly sheet (your summary, shown for reference), 'manual' = added in the admin (counts)
  await sql`ALTER TABLE earn_payments ADD COLUMN IF NOT EXISTS src TEXT`;
  // what the client paid in their own currency, the day it arrived and the rate used to turn it into rupees
  await sql`ALTER TABLE earn_projects ADD COLUMN IF NOT EXISTS orig_amount NUMERIC, ADD COLUMN IF NOT EXISTS orig_currency TEXT,
            ADD COLUMN IF NOT EXISTS fx_rate NUMERIC, ADD COLUMN IF NOT EXISTS paid_on TEXT`;
  await sql`ALTER TABLE earn_payments ADD COLUMN IF NOT EXISTS orig_amount NUMERIC, ADD COLUMN IF NOT EXISTS orig_currency TEXT,
            ADD COLUMN IF NOT EXISTS fx_rate NUMERIC, ADD COLUMN IF NOT EXISTS paid_on TEXT`;
}

// ---- single-row edits ----
const str = (v, n) => (v == null ? '' : String(v)).trim().slice(0, n || 300);
const num = (v) => { if (v === '' || v == null) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const int = (v) => { const n = num(v); return n == null ? null : Math.round(n); };
const CURRENCIES = ['INR', 'USD', 'AUD', 'EUR', 'GBP'];

// the conversion fields; "has" is false when a caller did not send them, so what is stored stays as it is
function cleanFx(x) {
  const amt = num(x.orig_amount), rate = num(x.fx_rate);
  return {
    has: 'orig_amount' in x,
    amount: amt != null && amt > 0 ? amt : null,
    currency: amt != null && amt > 0 && CURRENCIES.indexOf(x.orig_currency) > -1 ? x.orig_currency : null,
    rate: rate != null && rate > 0 ? rate : null,
    on: /^\d{4}-\d{2}-\d{2}$/.test(String(x.paid_on || '')) ? String(x.paid_on) : null,
  };
}

function cleanProject(p) {
  const year = int(p.start_year);
  return {
    num: int(p.num),
    status: str(p.status, 40), name: str(p.name), scope: str(p.scope), client: str(p.client, 200), country: str(p.country, 80),
    source: str(p.source, 80), start_label: str(p.start_label, 40) || (year ? String(year) : ''), start_year: year && year > 1990 && year < 2100 ? year : null,
    end_label: str(p.end_label, 40), mode: str(p.mode, 80), pay_status: str(p.pay_status, 60),
    currency: CURRENCIES.indexOf(p.currency) > -1 ? p.currency : null,
    cost_currency: CURRENCIES.indexOf(p.cost_currency) > -1 ? p.cost_currency : null,
    received: num(p.received), cost: num(p.cost), payout: !!p.payout, tds: num(p.tds), invoice: str(p.invoice, 60), notes: str(p.notes, 2000),
    // count "Amount received" as income (when Paid)? No for projects whose money is recorded as dated payments
    counted: p.counted !== false && p.counted !== 'no',
  };
}

async function editOne(sql, body) {
  const op = body && body.op;
  if (op === 'save-project') {
    const p = cleanProject(body.project || {});
    const fx = cleanFx(body.project || {});
    if (!p.name && !p.client) return json({ error: 'Give the project a name or a client.' }, 400);
    if (p.num == null) {
      const r = await sql`SELECT COALESCE(MAX(num), 0) + 1 AS n FROM earn_projects`;
      p.num = Number(r[0].n);
    }
    // amounts typed in the admin replace the spreadsheet's raw text, so the "as written" columns follow the numbers
    const rows = await sql`
      INSERT INTO earn_projects (num, status, name, scope, client, country, source, start_label, start_year, end_label,
                                 mode, pay_status, currency, received, cost, recv_raw, cost_raw, counted, flag, payout, tds, invoice, notes, cost_currency,
                                 orig_amount, orig_currency, fx_rate, paid_on)
      VALUES (${p.num}, ${p.status}, ${p.name}, ${p.scope}, ${p.client}, ${p.country}, ${p.source}, ${p.start_label}, ${p.start_year},
              ${p.end_label}, ${p.mode}, ${p.pay_status}, ${p.currency}, ${p.received}, ${p.cost},
              ${p.received == null ? '' : String(p.received)}, ${p.cost == null ? '' : String(p.cost)}, ${p.counted}, '', ${p.payout}, ${p.tds}, ${p.invoice}, ${p.notes}, ${p.cost_currency},
              ${fx.amount}, ${fx.currency}, ${fx.rate}, ${fx.on})
      ON CONFLICT (num) DO UPDATE SET status = EXCLUDED.status, name = EXCLUDED.name, scope = EXCLUDED.scope, client = EXCLUDED.client,
        country = EXCLUDED.country, source = EXCLUDED.source, start_label = EXCLUDED.start_label, start_year = EXCLUDED.start_year,
        end_label = EXCLUDED.end_label, mode = EXCLUDED.mode, pay_status = EXCLUDED.pay_status, currency = EXCLUDED.currency,
        received = EXCLUDED.received, cost = EXCLUDED.cost, recv_raw = EXCLUDED.recv_raw, cost_raw = EXCLUDED.cost_raw,
        counted = EXCLUDED.counted, flag = '', payout = EXCLUDED.payout, tds = EXCLUDED.tds, invoice = EXCLUDED.invoice, notes = EXCLUDED.notes, cost_currency = EXCLUDED.cost_currency,
        orig_amount = CASE WHEN ${fx.has}::boolean THEN EXCLUDED.orig_amount ELSE earn_projects.orig_amount END,
        orig_currency = CASE WHEN ${fx.has}::boolean THEN EXCLUDED.orig_currency ELSE earn_projects.orig_currency END,
        fx_rate = CASE WHEN ${fx.has}::boolean THEN EXCLUDED.fx_rate ELSE earn_projects.fx_rate END,
        paid_on = CASE WHEN ${fx.has}::boolean THEN EXCLUDED.paid_on ELSE earn_projects.paid_on END
      RETURNING num, status, name, scope, client, country, source, start_label, start_year, end_label, mode, pay_status, currency,
        received::float8 AS received, cost::float8 AS cost, recv_raw, cost_raw, tds_raw, pend_raw, counted, flag, payout, tds::float8 AS tds, invoice, notes, cost_currency,
        orig_amount::float8 AS orig_amount, orig_currency, fx_rate::float8 AS fx_rate, paid_on`;
    // keep the project's payments labelled with its current name, client and payout flag
    await sql`UPDATE earn_payments SET project = ${p.name}, client = ${p.client}, payout = ${p.payout}, matched = true WHERE project_num = ${p.num}`;
    return json({ ok: true, project: rows[0] });
  }
  if (op === 'set-rupees') {
    // dollar projects get the real rupees from the owner's sheet; the dollars stay as the original amount.
    // Only rows whose stored amount is still that same dollar figure, not converted yet, with no payments of their own.
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 2000)
      .map((x) => ({ num: int(x.num), usd: num(x.usd), inr: num(x.inr) }))
      .filter((x) => x.num != null && x.usd > 0 && x.inr > 0);
    if (!items.length) return json({ error: 'Nothing to update.' }, 400);
    const rows = await sql`
      UPDATE earn_projects p SET received = x.inr, recv_raw = x.inr::text, currency = 'INR', cost_currency = 'USD',
        orig_amount = x.usd, orig_currency = 'USD', fx_rate = round(x.inr / x.usd, 4)
      FROM json_to_recordset(${JSON.stringify(items)}::json) AS x(num integer, usd numeric, inr numeric)
      WHERE p.num = x.num AND p.orig_amount IS NULL AND abs(p.received - x.usd) < 0.01
        AND NOT EXISTS (SELECT 1 FROM earn_payments y WHERE y.project_num = p.num AND y.src = 'manual')
      RETURNING p.num`;
    return json({ ok: true, updated: rows.map((r) => r.num) });
  }
  if (op === 'sync-projects') {
    // corrections picked in the "Update from Excel" preview. Only fields that were sent change; the number, name, client and
    // scope never do. Amounts are left alone on projects that have payments added in the admin.
    const text = { status: 40, pay_status: 60, start_label: 40, end_label: 40, mode: 80, source: 80 };
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 5000).map((x) => {
      const from = (x && x.set) || {}, set = {};
      Object.keys(text).forEach((k) => { if (k in from && str(from[k])) set[k] = str(from[k], text[k]); });
      const year = int(from.start_year);
      if (year > 1990 && year < 2100) set.start_year = year;
      if (num(from.cost) != null) { set.cost = num(from.cost); if (CURRENCIES.indexOf(from.cost_currency) > -1) set.cost_currency = from.cost_currency; }
      if (num(from.tds) != null) set.tds = num(from.tds);
      if (typeof from.payout === 'boolean') set.payout = from.payout;
      if (num(from.received) != null && CURRENCIES.indexOf(from.currency) > -1) {
        const fx = cleanFx(Object.assign({}, from, { orig_amount: from.orig_amount == null ? null : from.orig_amount }));
        Object.assign(set, { received: num(from.received), currency: from.currency, orig_amount: fx.amount, orig_currency: fx.currency, fx_rate: fx.amount ? fx.rate : null });
      }
      return { num: int(x && x.num), set };
    }).filter((x) => x.num != null && Object.keys(x.set).length);
    if (!items.length) return json({ error: 'Nothing to update.' }, 400);
    const I = JSON.stringify(items);
    const [rows] = await sql.transaction([
      sql`
      UPDATE earn_projects p SET
        status = COALESCE(x.s->>'status', p.status), pay_status = COALESCE(x.s->>'pay_status', p.pay_status),
        start_label = COALESCE(x.s->>'start_label', p.start_label), start_year = COALESCE((x.s->>'start_year')::integer, p.start_year),
        end_label = COALESCE(x.s->>'end_label', p.end_label), mode = COALESCE(x.s->>'mode', p.mode), source = COALESCE(x.s->>'source', p.source),
        payout = COALESCE((x.s->>'payout')::boolean, p.payout), tds = COALESCE((x.s->>'tds')::numeric, p.tds),
        cost = COALESCE((x.s->>'cost')::numeric, p.cost), cost_raw = COALESCE(x.s->>'cost', p.cost_raw), cost_currency = COALESCE(x.s->>'cost_currency', p.cost_currency),
        received = CASE WHEN x.money THEN (x.s->>'received')::numeric ELSE p.received END,
        recv_raw = CASE WHEN x.money THEN x.s->>'received' ELSE p.recv_raw END,
        currency = CASE WHEN x.money THEN x.s->>'currency' ELSE p.currency END,
        orig_amount = CASE WHEN x.money THEN (x.s->>'orig_amount')::numeric ELSE p.orig_amount END,
        orig_currency = CASE WHEN x.money THEN x.s->>'orig_currency' ELSE p.orig_currency END,
        fx_rate = CASE WHEN x.money THEN (x.s->>'fx_rate')::numeric ELSE p.fx_rate END,
        flag = CASE WHEN x.money THEN '' ELSE p.flag END
      FROM (SELECT (i->>'num')::integer AS num, i->'set' AS s,
              (i->'set'->>'received') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM earn_payments y WHERE y.project_num = (i->>'num')::integer AND y.src = 'manual') AS money
            FROM jsonb_array_elements(${I}::jsonb) AS i) x
      WHERE p.num = x.num RETURNING p.num`,
      sql`UPDATE earn_payments y SET payout = p.payout FROM earn_projects p WHERE y.project_num = p.num AND y.payout <> p.payout`,
    ]);
    return json({ ok: true, updated: rows.map((r) => r.num) });
  }
  if (op === 'delete-project') {
    const n = int(body.num);
    if (n == null) return json({ error: 'Which project?' }, 400);
    await sql.transaction([
      sql`DELETE FROM earn_payments WHERE project_num = ${n}`,
      sql`DELETE FROM earn_projects WHERE num = ${n}`,
    ]);
    return json({ ok: true });
  }
  if (op === 'save-payment') {
    const x = body.payment || {};
    const id = int(x.id), pn = int(x.project_num), year = int(x.year), amount = num(x.amount);
    const cur = CURRENCIES.indexOf(x.currency) > -1 ? x.currency : 'INR';
    const tds = num(x.tds), fx = cleanFx(x);
    if (pn == null || year == null || year < 1990 || year > 2100 || amount == null) return json({ error: 'A payment needs a project, a year and an amount.' }, 400);
    const pr = await sql`SELECT name, client, payout FROM earn_projects WHERE num = ${pn}`;
    if (!pr.length) return json({ error: 'That project no longer exists.' }, 404);
    const sel = (rows) => json({ ok: true, payment: rows[0] });
    if (id == null) {
      return sel(await sql`
        INSERT INTO earn_payments (year, project, client, amount_inr, currency, date_label, matched, payout, project_num, tds, src, orig_amount, orig_currency, fx_rate, paid_on)
        VALUES (${year}, ${pr[0].name}, ${pr[0].client}, ${amount}, ${cur}, ${str(x.date_label, 40)}, true, ${pr[0].payout}, ${pn}, ${tds}, 'manual', ${fx.amount}, ${fx.currency}, ${fx.rate}, ${fx.on})
        RETURNING id, year, project, client, amount_inr::float8 AS amount_inr, currency, date_label, matched, payout, project_num, tds::float8 AS tds, src, orig_amount::float8 AS orig_amount, orig_currency, fx_rate::float8 AS fx_rate, paid_on`);
    }
    const rows = await sql`
      UPDATE earn_payments SET year = ${year}, amount_inr = ${amount}, currency = ${cur}, date_label = ${str(x.date_label, 40)},
        project = ${pr[0].name}, client = ${pr[0].client}, payout = ${pr[0].payout}, project_num = ${pn}, matched = true, tds = ${tds}, src = COALESCE(${x.src === 'manual' ? 'manual' : null}, src),
        orig_amount = CASE WHEN ${fx.has}::boolean THEN ${fx.amount}::numeric ELSE orig_amount END,
        orig_currency = CASE WHEN ${fx.has}::boolean THEN ${fx.currency}::text ELSE orig_currency END,
        fx_rate = CASE WHEN ${fx.has}::boolean THEN ${fx.rate}::numeric ELSE fx_rate END,
        paid_on = CASE WHEN ${fx.has}::boolean THEN ${fx.on}::text ELSE paid_on END
      WHERE id = ${id}
      RETURNING id, year, project, client, amount_inr::float8 AS amount_inr, currency, date_label, matched, payout, project_num, tds::float8 AS tds, src, orig_amount::float8 AS orig_amount, orig_currency, fx_rate::float8 AS fx_rate, paid_on`;
    if (!rows.length) return json({ error: 'That payment no longer exists.' }, 404);
    return sel(rows);
  }
  if (op === 'delete-payment') {
    const id = int(body.id);
    if (id == null) return json({ error: 'Which payment?' }, 400);
    await sql`DELETE FROM earn_payments WHERE id = ${id}`;
    return json({ ok: true });
  }
  if (op === 'rename-client') {
    const names = (Array.isArray(body.names) ? body.names : []).map((n) => str(n, 200)).filter(Boolean).slice(0, 100);
    const to = str(body.to, 200), fr = !!body.freelancer;
    if (!names.length || !to) return json({ error: 'Which names, and what to call them?' }, 400);
    // only the same kind of row: a client merge never touches freelancer payouts, and the other way round
    const rows = await sql`
      UPDATE earn_projects SET client = ${to}
      WHERE client = ANY(${names})
        AND (payout OR lower(coalesce(source, '')) IN ('freelancer', 'freelancers')) = ${fr}
      RETURNING num`;
    const nums = rows.map((r) => r.num);
    if (nums.length) await sql`UPDATE earn_payments SET client = ${to} WHERE project_num = ANY(${nums})`;
    return json({ ok: true, projects: nums.length, nums });
  }
  return json({ error: 'Unknown edit' }, 400);
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!checkAdmin(request, env)) return json({ error: 'Unauthorized' }, 401);
  const sql = neon(env.DATABASE_URL);

  try {
    if (request.method === 'GET') {
      let projects = [], payments = [], meta = null;
      try {
        await ensureTables(sql);
        projects = await sql`SELECT num, status, name, scope, client, country, source, start_label, start_year, end_label,
                                    mode, pay_status, currency, received::float8 AS received, cost::float8 AS cost,
                                    recv_raw, cost_raw, tds_raw, pend_raw, counted, flag, payout, tds::float8 AS tds, invoice, notes, cost_currency,
                                    orig_amount::float8 AS orig_amount, orig_currency, fx_rate::float8 AS fx_rate, paid_on
                             FROM earn_projects ORDER BY num DESC`;
        payments = await sql`SELECT id, year, project, client, amount_inr::float8 AS amount_inr, currency, date_label, matched, payout, project_num, tds::float8 AS tds, src, orig_amount::float8 AS orig_amount, orig_currency, fx_rate::float8 AS fx_rate, paid_on
                             FROM earn_payments ORDER BY year DESC, id`;
        const m = await sql`SELECT value FROM earn_meta WHERE key = 'import'`;
        meta = m.length ? m[0].value : null;
      } catch (e) { /* tables do not exist until the first import */ }
      return json({ projects, payments, meta });
    }

    if (request.method === 'POST') {
      const body = await request.json().catch(() => null);
      if (!body || !Array.isArray(body.projects) || !Array.isArray(body.payments)) {
        return json({ error: 'Expected { projects: [...], payments: [...] }' }, 400);
      }
      if (body.projects.length > 5000 || body.payments.length > 5000) return json({ error: 'Too many rows' }, 400);

      await ensureTables(sql);
      const P = JSON.stringify(body.projects);
      const Y = JSON.stringify(body.payments);
      const M = JSON.stringify(Object.assign({}, body.meta || {}, { importedAt: new Date().toISOString() }));

      // one all-or-nothing transaction; each insert is a single statement, so it stays well inside Cloudflare's limits
      await sql.transaction([
        sql`DELETE FROM earn_projects`,
        sql`DELETE FROM earn_payments`,
        sql`INSERT INTO earn_projects (num, status, name, scope, client, country, source, start_label, start_year, end_label,
                                       mode, pay_status, currency, received, cost, recv_raw, cost_raw, tds_raw, pend_raw, counted, flag, payout, cost_currency,
                                       orig_amount, orig_currency, fx_rate)
            SELECT num, status, name, scope, client, country, source, start_label, start_year, end_label,
                   mode, pay_status, currency, received, cost, recv_raw, cost_raw, tds_raw, pend_raw, COALESCE(counted, false), flag, COALESCE(payout, false), cost_currency, orig_amount, orig_currency, fx_rate
            FROM json_to_recordset(${P}::json) AS x(
              num integer, status text, name text, scope text, client text, country text, source text,
              start_label text, start_year integer, end_label text, mode text, pay_status text, currency text,
              received numeric, cost numeric, recv_raw text, cost_raw text, tds_raw text, pend_raw text, counted boolean, flag text, payout boolean, cost_currency text,
              orig_amount numeric, orig_currency text, fx_rate numeric)`,
        sql`INSERT INTO earn_payments (year, project, client, amount_inr, currency, date_label, matched, payout, project_num, src)
            SELECT year, project, client, amount_inr, COALESCE(currency, 'INR'), date_label, COALESCE(matched, false), COALESCE(payout, false), project_num, 'sheet'
            FROM json_to_recordset(${Y}::json) AS x(
              year integer, project text, client text, amount_inr numeric, currency text, date_label text, matched boolean, payout boolean, project_num integer)`,
        sql`INSERT INTO earn_meta (key, value) VALUES ('import', ${M}::jsonb)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      ]);
      return json({ ok: true, projects: body.projects.length, payments: body.payments.length });
    }

    if (request.method === 'PATCH') {
      const body = await request.json().catch(() => null);
      await ensureTables(sql);
      return await editOne(sql, body);
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (err) {
    // details stay in Cloudflare's logs, not in the browser
    console.error('earnings error', err && err.message);
    return json({ error: 'Could not reach the database. Check DATABASE_URL and ADMIN_KEY in Cloudflare.' }, 500);
  }
}
