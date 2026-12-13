import { WorkerEntrypoint } from 'cloudflare:workers';
import Anthropic from '@anthropic-ai/sdk';

// CRM API. Only /api/* reaches this code; everything else is the static app in public/.
//
// Who can do what:
// - Every request needs a valid Cloudflare Access login AND an active person on the Team list.
// - Admins see and change everything, and manage the Team list.
// - Salespeople see only the leads assigned to them, the accounts those leads belong to
//   (plus accounts they own), and the files and notes on those. They can add accounts and
//   leads (assigned to themselves), log notes, upload files, and edit their own profile.

const STAGES = ['New', 'Contacted', 'Meeting set', 'Proposal / SOW', 'Negotiating', 'Won', 'Lost'];
// The two lanes (target markets) are named by an admin on the Team page > Branding. loadSite() fills these in.
let SEGMENTS = ['Primary market', 'Secondary market'];
const ACTIVITY_KINDS = ['Note', 'Call', 'Email', 'Meeting'];
const FILE_KINDS = ['SOW', 'Proposal', 'Contract', 'Other'];
const MAX_FILE = 20 * 1024 * 1024;
const CONTRACT_KINDS = ['Assessment', 'Project', 'Fractional', 'Other'];
const CONTRACT_STATUSES = ['Draft', 'Signed', 'Active', 'Complete', 'Cancelled'];
const CREDIT_ROLES = ['Full cycle', 'Intro', 'Referral'];
// Chance a lead in each stage turns into signed work, for the weighted pipeline forecast.
const STAGE_ODDS = { New: 0.05, Contacted: 0.1, 'Meeting set': 0.25, 'Proposal / SOW': 0.5, Negotiating: 0.75 };
// Commission tier: the full-cycle rate goes up by TIER_EXTRA points on project fees collected above
// TIER_THRESHOLD in a quarter. Set these to match your own commission plan.
const TIER_THRESHOLD = 30000;
const TIER_EXTRA = 3;

const certCache = {};

// Branding and time zone come from the vars in wrangler.jsonc. setEnv runs at the start of every entry point.
let BRAND = { app: 'CRM', company: 'Your Company', url: '' };
let TZ = 'America/New_York';
// Settings an admin can change in the app (lanes, colors, logo), read once per request.
let SITE = {};
async function loadSite(env) {
  if (!env.DB) return;
  SITE = await getSettings(env);
  SEGMENTS = [SITE.lane_1, SITE.lane_2];
}
const HEX = /^#[0-9a-f]{6}$/i;
const DEFAULT_BRAND_COLOR = '#243B53';
const DEFAULT_ACCENT_COLOR = '#C2410C';
const MAX_LOGO = 1024 * 1024;

function setEnv(env) {
  BRAND = { app: env.APP_NAME || 'CRM', company: env.COMPANY_NAME || 'Your Company', url: String(env.APP_URL || '').replace(/\/+$/, '') };
  TZ = env.TIMEZONE || TZ;
}

// Optional: your other Workers (a budget dashboard, say) can read money totals through this, over a
// Cloudflare service binding. It isn't reachable from the internet, so it skips the login check.
export class Finance extends WorkerEntrypoint {
  async summary(year) { setEnv(this.env); return financeSummary(this.env, Number(year) || new Date().getFullYear()); }
}

// Optional: your public website's contact form can post here over a service binding (no Access login on that path).
// See SETUP.md, "Website contact form".
export class Inbound extends WorkerEntrypoint {
  async submit(data) {
    setEnv(this.env);
    try { await loadSite(this.env); return await inboundLead(this.env, data || {}); }
    catch (e) { if (e instanceof HttpError) return { ok: false, status: e.status, error: e.message }; console.error(e); return { ok: false, status: 500, error: 'Something went wrong.' }; }
  }
}

export default {
  async fetch(request, env) {
    setEnv(env);
    try {
      return await handle(request, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong on the server.' }, 500);
    }
  },
  // Every 15 minutes: log replies to intro emails, send due follow-ups, and the 6:30 AM summary.
  async scheduled(event, env, ctx) {
    setEnv(env);
    ctx.waitUntil(runCron(env));
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

async function handle(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
  if (!env.DB) fail(503, 'The database is not connected yet.');
  await loadSite(env);

  const email = await signedInEmail(request, env, url);
  const me = await loadMe(env, email);

  const parts = url.pathname.replace(/^\/api\/|\/+$/g, '').split('/');
  const [res, idRaw, sub] = parts;
  if (res === 'brand' && idRaw === 'logo' && !sub) return brandLogo(env, me, request);
  if (res === 'outlook') return outlookRoutes(env, me, request, url, idRaw);
  if (res === 'assistant' && request.method === 'POST' && !sub) {
    if (idRaw === 'plan') return json(await aiPlan(env, me, await body(request)));
    if (idRaw === 'apply') return json(await aiApply(env, me, await body(request)));
  }
  const id = idRaw ? Number(idRaw) : null;
  if (idRaw && !Number.isInteger(id)) fail(404, 'Not found');
  const m = request.method;

  if (res === 'me' && !idRaw) return json({ me, brand: { app: BRAND.app, company: BRAND.company, color: SITE.brand_color, accent: SITE.accent_color,
    logo: SITE.logo_version ? '/api/brand/logo?v=' + SITE.logo_version : '' }, stages: STAGES, segments: SEGMENTS, activityKinds: ACTIVITY_KINDS, fileKinds: FILE_KINDS,
    contractKinds: CONTRACT_KINDS, contractStatuses: CONTRACT_STATUSES, creditRoles: CREDIT_ROLES,
    aiReady: me.isAdmin && !!env.ANTHROPIC_API_KEY });
  if (res === 'summary' && m === 'GET') return json(await summary(env, me));

  if (res === 'users') {
    if (!id && m === 'GET') return json(await listUsers(env, me));
    if (!id && m === 'POST') return json(await createUser(env, me, await body(request)), 201);
    if (id && m === 'PUT') return json(await updateUser(env, me, id, await body(request)));
  }
  if (res === 'accounts') {
    if (!id && m === 'GET') return json(await listAccounts(env, me));
    if (!id && m === 'POST') return json(await createAccount(env, me, await body(request)), 201);
    if (id && m === 'GET') return json(await getAccount(env, me, id));
    if (id && m === 'PUT') return json(await updateAccount(env, me, id, await body(request)));
    if (id && m === 'DELETE') return json(await deleteAccount(env, me, id));
  }
  if (res === 'contacts') {
    if (!id && m === 'POST') return json(await saveContact(env, me, null, await body(request)), 201);
    if (id && m === 'PUT') return json(await saveContact(env, me, id, await body(request)));
    if (id && m === 'DELETE') return json(await deleteContact(env, me, id));
  }
  if (res === 'leads') {
    if (!id && m === 'GET') return json(await listLeads(env, me));
    if (!id && m === 'POST') return json(await createLead(env, me, await body(request)), 201);
    if (id && !sub && m === 'GET') return json(await getLead(env, me, id));
    if (id && !sub && m === 'PUT') return json(await updateLead(env, me, id, await body(request)));
    if (id && !sub && m === 'DELETE') return json(await deleteLead(env, me, id));
    if (id && sub === 'activities' && m === 'POST') return json(await addActivity(env, me, id, await body(request)), 201);
  }
  if (res === 'activities' && id && m === 'DELETE') return json(await deleteActivity(env, me, id));
  if (res === 'email-templates' && !id) {
    if (m === 'GET') return json(await emailTemplates(env));
    if (m === 'PUT') { requireAdmin(me); return json(await saveSettings(env, pick(await body(request), TEMPLATE_KEYS))); }
  }
  if (res === 'outreach' && !id && m === 'POST') return json(await logOutreach(env, me, await body(request)), 201);
  if (res === 'outreach' && id && sub === 'stop' && m === 'POST') return json(await stopOutreach(env, me, id));
  if (res === 'outreach' && id && sub === 'result' && m === 'PUT') return json(await outreachResult(env, me, id, await body(request)));
  if (res === 'outreach' && idRaw === undefined && m === 'GET') return json(await outreachStats(env, me));
  if (res === 'files') {
    if (!id && m === 'POST') return json(await uploadFile(env, me, request), 201);
    if (id && m === 'GET') return downloadFile(env, me, id, url);
    if (id && m === 'DELETE') return json(await deleteFile(env, me, id));
  }
  const moneyRes = await moneyRoutes(env, me, request, url, res, id, sub, m);
  if (moneyRes) return moneyRes;
  fail(404, 'Not found');
}

// ---------- auth ----------

async function signedInEmail(request, env, url) {
  // Local development only: `wrangler dev` on localhost with DEV_EMAIL in .dev.vars.
  if (env.DEV_EMAIL && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    return request.headers.get('x-dev-email') || env.DEV_EMAIL;
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) fail(503, 'Sign-in is not set up yet (Cloudflare Access settings are missing).');
  try {
    return (await verifyAccess(request, env)).toLowerCase();
  } catch (e) {
    fail(401, `Not signed in (${e.message}).`);
  }
}

async function loadMe(env, email) {
  let me = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (!me) {
    const admins = String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    if (!admins.includes(email)) fail(403, `${email} isn't on the ${BRAND.app} team list. Ask an admin to add you.`);
    me = await env.DB.prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'admin') RETURNING *")
      .bind(email, email.split('@')[0]).first();
  }
  if (!me.active) fail(403, `Your ${BRAND.app} access is turned off. Ask an admin if that is a mistake.`);
  if (!me.last_seen || Date.now() - Date.parse(me.last_seen + 'Z') > 3600_000) {
    await env.DB.prepare("UPDATE users SET last_seen = datetime('now') WHERE id = ?").bind(me.id).run();
  }
  me.isAdmin = me.role === 'admin';
  return me;
}

const requireAdmin = (me) => { if (!me.isAdmin) fail(403, 'Only an admin can do that.'); };

// SQL fragments for what a salesperson may see.
const LEAD_SCOPE = '(?1 = 1 OR l.owner_id = ?2)';
const ACCOUNT_SCOPE = '(?1 = 1 OR a.owner_id = ?2 OR EXISTS (SELECT 1 FROM leads x WHERE x.account_id = a.id AND x.owner_id = ?2))';
const scope = (me) => [me.isAdmin ? 1 : 0, me.id];

async function visibleAccount(env, me, id) {
  const a = await env.DB.prepare(`SELECT a.* FROM accounts a WHERE a.id = ?3 AND ${ACCOUNT_SCOPE}`).bind(...scope(me), id).first();
  if (!a) fail(404, 'Account not found.');
  return a;
}
async function visibleLead(env, me, id) {
  const l = await env.DB.prepare(`SELECT l.* FROM leads l WHERE l.id = ?3 AND ${LEAD_SCOPE}`).bind(...scope(me), id).first();
  if (!l) fail(404, 'Lead not found.');
  return l;
}
// Account-level edits: admins, or the salesperson who owns the account.
function canEditAccount(me, a) { return me.isAdmin || a.owner_id === me.id; }

// ---------- summary ----------

async function summary(env, me) {
  const s = scope(me);
  const byStage = await env.DB.prepare(
    `SELECT stage, COUNT(*) n, COALESCE(SUM(value),0) v FROM leads l WHERE ${LEAD_SCOPE} GROUP BY stage`
  ).bind(...s).all();
  const upcoming = await env.DB.prepare(
    `SELECT l.id, l.title, l.stage, l.next_step, l.next_date, a.name account, u.name owner
     FROM leads l JOIN accounts a ON a.id = l.account_id LEFT JOIN users u ON u.id = l.owner_id
     WHERE ${LEAD_SCOPE} AND l.next_date IS NOT NULL AND l.stage NOT IN ('Won','Lost')
     ORDER BY l.next_date LIMIT 12`
  ).bind(...s).all();
  return { byStage: byStage.results, upcoming: upcoming.results };
}

// ---------- users ----------

const USER_COLS = 'id, email, name, role, title, phone, linkedin, location, about, active, created_at, last_seen';

async function listUsers(env, me) {
  if (me.isAdmin) {
    const r = await env.DB.prepare(
      `SELECT ${USER_COLS}, (SELECT COUNT(*) FROM leads WHERE owner_id = users.id AND stage NOT IN ('Won','Lost')) open_leads
       FROM users ORDER BY active DESC, role, name`).all();
    return r.results;
  }
  // Salespeople see their own record plus admins' names and emails, so they know who to contact.
  const r = await env.DB.prepare(
    `SELECT ${USER_COLS} FROM users WHERE id = ? OR (role = 'admin' AND active = 1) ORDER BY role, name`).bind(me.id).all();
  return r.results.map((u) => (u.id === me.id ? u : { id: u.id, name: u.name, email: u.email, role: u.role, title: u.title, active: u.active }));
}

const PROFILE_FIELDS = ['name', 'title', 'phone', 'linkedin', 'location', 'about'];

async function createUser(env, me, b) {
  requireAdmin(me);
  const email = clean(b.email, 200)?.toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'Enter a valid email.');
  const name = clean(b.name, 120);
  if (!name) fail(400, 'Enter a name.');
  const role = b.role === 'admin' ? 'admin' : 'sales';
  const exists = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (exists) fail(409, 'That email is already on the team list.');
  return env.DB.prepare(
    `INSERT INTO users (email, name, role, title, phone, linkedin, location, about) VALUES (?,?,?,?,?,?,?,?) RETURNING ${USER_COLS}`
  ).bind(email, name, role, clean(b.title, 120), clean(b.phone, 40), clean(b.linkedin, 300), clean(b.location, 120), clean(b.about, 4000)).first();
}

async function updateUser(env, me, id, b) {
  if (!me.isAdmin && id !== me.id) fail(403, 'You can only edit your own profile.');
  const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!u) fail(404, 'Person not found.');
  const next = { ...u };
  for (const f of PROFILE_FIELDS) if (f in b) next[f] = clean(b[f], f === 'about' ? 4000 : 300);
  if (!next.name) fail(400, 'Name can’t be empty.');
  if (me.isAdmin) {
    if ('role' in b) next.role = b.role === 'admin' ? 'admin' : 'sales';
    if ('active' in b) next.active = b.active ? 1 : 0;
    if ('email' in b) {
      const email = clean(b.email, 200)?.toLowerCase();
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'Enter a valid email.');
      next.email = email;
    }
    if (id === me.id && (next.role !== 'admin' || !next.active)) fail(400, 'You can’t remove your own admin access.');
  }
  return env.DB.prepare(
    `UPDATE users SET email=?, name=?, role=?, title=?, phone=?, linkedin=?, location=?, about=?, active=? WHERE id=? RETURNING ${USER_COLS}`
  ).bind(next.email, next.name, next.role, next.title, next.phone, next.linkedin, next.location, next.about, next.active, id).first();
}

// ---------- accounts ----------

async function listAccounts(env, me) {
  const r = await env.DB.prepare(
    `SELECT a.id, a.name, a.segment, a.industry, a.city, a.owner_id, u.name owner, a.updated_at,
       (SELECT COUNT(*) FROM leads x WHERE x.account_id = a.id AND x.stage NOT IN ('Won','Lost') AND (?1 = 1 OR x.owner_id = ?2)) open_leads,
       (SELECT COUNT(*) FROM files f WHERE f.account_id = a.id) files
     FROM accounts a LEFT JOIN users u ON u.id = a.owner_id
     WHERE ${ACCOUNT_SCOPE} ORDER BY a.name COLLATE NOCASE`
  ).bind(...scope(me)).all();
  return r.results;
}

function accountFields(b, me, existing) {
  const f = {
    name: clean(b.name, 200),
    segment: SEGMENTS.includes(b.segment) ? b.segment : existing?.segment || SEGMENTS[0],
    industry: clean(b.industry, 120),
    website: clean(b.website, 300),
    city: clean(b.city, 120),
    size: clean(b.size, 60),
    about: 'about' in b ? clean(b.about, 4000) : existing?.about ?? null,
    notes: clean(b.notes, 20000),
    owner_id: existing ? existing.owner_id : me.id,
  };
  if (me.isAdmin && 'owner_id' in b) f.owner_id = b.owner_id ? Number(b.owner_id) : null;
  if (!f.name) fail(400, 'Enter the account name.');
  return f;
}

// Company names compared without punctuation or "Inc", "LLC", and the like.
const normName = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(inc|llc|co|corp|corporation|company|the)\b/g, '').replace(/\s+/g, ' ').trim();
async function findAccountByName(env, name) {
  const n = normName(name);
  return n ? (await env.DB.prepare('SELECT a.id, a.name, a.owner_id, a.segment FROM accounts a').all()).results.find((a) => normName(a.name) === n) : null;
}

async function createAccount(env, me, b) {
  const f = accountFields(b, me, null);
  // One record per company. A salesperson can't see accounts that aren't theirs, so tell them it's taken
  // instead of letting a duplicate in (first to log a lead gets credit).
  const dupe = await findAccountByName(env, f.name);
  if (dupe) {
    if (me.isAdmin) fail(409, `${dupe.name} is already in the CRM. Pick it from the list instead.`);
    const mine = await env.DB.prepare(`SELECT 1 FROM accounts a WHERE a.id = ?3 AND ${ACCOUNT_SCOPE}`).bind(...scope(me), dupe.id).first();
    fail(409, mine ? `${dupe.name} is already one of your accounts. Pick it from the list.`
      : `${dupe.name} is already in the CRM and belongs to someone else. Ask an admin if you have a new contact there.`);
  }
  if (f.owner_id) await assertUser(env, f.owner_id);
  return env.DB.prepare(
    'INSERT INTO accounts (name, segment, industry, website, city, size, about, notes, owner_id) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *'
  ).bind(f.name, f.segment, f.industry, f.website, f.city, f.size, f.about, f.notes, f.owner_id).first();
}

async function getAccount(env, me, id) {
  const a = await visibleAccount(env, me, id);
  const s = scope(me);
  const [owner, contacts, leads, files] = await Promise.all([
    a.owner_id ? env.DB.prepare('SELECT id, name FROM users WHERE id = ?').bind(a.owner_id).first() : null,
    env.DB.prepare('SELECT * FROM contacts WHERE account_id = ? ORDER BY name COLLATE NOCASE').bind(id).all(),
    env.DB.prepare(
      `SELECT l.id, l.title, l.stage, l.value, l.next_step, l.next_date, l.owner_id, u.name owner
       FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE l.account_id = ?3 AND ${LEAD_SCOPE} ORDER BY l.updated_at DESC`
    ).bind(...s, id).all(),
    filesFor(env, me, 'f.account_id = ?3', id),
  ]);
  return { ...a, owner: owner?.name || null, canEdit: canEditAccount(me, a), contacts: contacts.results, leads: leads.results, files };
}

async function updateAccount(env, me, id, b) {
  const a = await visibleAccount(env, me, id);
  if (!canEditAccount(me, a)) fail(403, 'Only an admin or the account owner can edit this account.');
  const f = accountFields(b, me, a);
  if (f.owner_id) await assertUser(env, f.owner_id);
  return env.DB.prepare(
    `UPDATE accounts SET name=?, segment=?, industry=?, website=?, city=?, size=?, about=?, notes=?, owner_id=?, updated_at=datetime('now') WHERE id=? RETURNING *`
  ).bind(f.name, f.segment, f.industry, f.website, f.city, f.size, f.about, f.notes, f.owner_id, id).first();
}

async function deleteAccount(env, me, id) {
  requireAdmin(me);
  await visibleAccount(env, me, id);
  const keys = await env.DB.prepare('SELECT storage_key FROM files WHERE account_id = ?').bind(id).all();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM activities WHERE lead_id IN (SELECT id FROM leads WHERE account_id = ?)').bind(id),
    env.DB.prepare('DELETE FROM files WHERE account_id = ?').bind(id),
    env.DB.prepare('DELETE FROM leads WHERE account_id = ?').bind(id),
    env.DB.prepare('DELETE FROM contacts WHERE account_id = ?').bind(id),
    env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(id),
  ]);
  if (env.FILES) await Promise.all(keys.results.map((k) => env.FILES.delete(k.storage_key)));
  return { ok: true };
}

// ---------- contacts ----------

async function saveContact(env, me, id, b) {
  let accountId = Number(b.account_id);
  if (id) {
    const c = await env.DB.prepare('SELECT * FROM contacts WHERE id = ?').bind(id).first();
    if (!c) fail(404, 'Contact not found.');
    accountId = c.account_id;
  }
  await visibleAccount(env, me, accountId);
  const f = [clean(b.name, 160), clean(b.title, 160), clean(b.email, 200), clean(b.phone, 60), clean(b.notes, 4000)];
  if (!f[0]) fail(400, 'Enter the contact’s name.');
  const dnc = String(b.do_not_contact) === '1' || b.do_not_contact === true ? 1 : 0;
  const guess = f[2] && (String(b.email_guess) === '1' || b.email_guess === true) ? 1 : 0;
  if (id) {
    const old = await env.DB.prepare('SELECT do_not_contact FROM contacts WHERE id = ?').bind(id).first();
    const c = await env.DB.prepare(`UPDATE contacts SET name=?, title=?, email=?, phone=?, notes=?, do_not_contact=?, email_guess=?,
        dnc_at = CASE WHEN ? = 1 THEN COALESCE(dnc_at, datetime('now')) END, dnc_reason = CASE WHEN ? = 1 THEN COALESCE(dnc_reason, ?) END
        WHERE id=? RETURNING *`).bind(...f, dnc, guess, dnc, dnc, `Marked by ${me.name}`, id).first();
    if (dnc && !old.do_not_contact) await stopContactOutreach(env, id, 'Marked do not contact');
    return c;
  }
  return env.DB.prepare(`INSERT INTO contacts (account_id, name, title, email, phone, notes, do_not_contact, email_guess, dnc_at, dnc_reason)
      VALUES (?,?,?,?,?,?,?,?, CASE WHEN ? = 1 THEN datetime('now') END, CASE WHEN ? = 1 THEN ? END) RETURNING *`)
    .bind(accountId, ...f, dnc, guess, dnc, dnc, `Marked by ${me.name}`).first();
}

async function deleteContact(env, me, id) {
  const c = await env.DB.prepare('SELECT * FROM contacts WHERE id = ?').bind(id).first();
  if (!c) fail(404, 'Contact not found.');
  const a = await visibleAccount(env, me, c.account_id);
  if (!canEditAccount(me, a)) fail(403, 'Only an admin or the account owner can remove contacts.');
  await env.DB.batch([
    env.DB.prepare('UPDATE leads SET contact_id = NULL WHERE contact_id = ?').bind(id),
    env.DB.prepare('DELETE FROM contacts WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

// ---------- leads ----------

async function listLeads(env, me) {
  const r = await env.DB.prepare(
    `SELECT l.id, l.title, l.stage, l.value, l.next_step, l.next_date, l.source, l.referred_by, l.updated_at, l.created_at,
       l.account_id, a.name account, a.segment, a.industry, a.city, a.size, a.website, a.about, substr(a.notes, 1, 1500) account_notes,
       l.owner_id, u.name owner, c.name contact
     FROM leads l JOIN accounts a ON a.id = l.account_id LEFT JOIN users u ON u.id = l.owner_id LEFT JOIN contacts c ON c.id = l.contact_id
     WHERE ${LEAD_SCOPE} ORDER BY l.next_date IS NULL, l.next_date, l.updated_at DESC`
  ).bind(...scope(me)).all();
  return r.results;
}

async function leadFields(env, me, b, existing) {
  const f = {
    title: clean(b.title, 200) ?? existing?.title,
    stage: STAGES.includes(b.stage) ? b.stage : existing?.stage || 'New',
    source: 'source' in b ? clean(b.source, 120) : existing?.source ?? null,
    referred_by: 'referred_by' in b ? clean(b.referred_by, 160) : existing?.referred_by ?? null,
    value: 'value' in b ? money(b.value) : existing?.value ?? null,
    next_step: 'next_step' in b ? clean(b.next_step, 300) : existing?.next_step ?? null,
    next_date: 'next_date' in b ? date(b.next_date) : existing?.next_date ?? null,
    notes: 'notes' in b ? clean(b.notes, 20000) : existing?.notes ?? null,
    contact_id: 'contact_id' in b ? (b.contact_id ? Number(b.contact_id) : null) : existing?.contact_id ?? null,
    owner_id: existing ? existing.owner_id : me.id,
  };
  if (me.isAdmin && 'owner_id' in b) f.owner_id = b.owner_id ? Number(b.owner_id) : null;
  if (!f.title) fail(400, 'Give the lead a short name.');
  if (f.owner_id) await assertUser(env, f.owner_id);
  return f;
}

async function createLead(env, me, b) {
  const accountId = Number(b.account_id);
  await visibleAccount(env, me, accountId);
  const f = await leadFields(env, me, b, null);
  await assertContact(env, f.contact_id, accountId);
  return env.DB.prepare(
    `INSERT INTO leads (account_id, title, stage, owner_id, contact_id, source, referred_by, value, next_step, next_date, notes, closed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?, CASE WHEN ? IN ('Won','Lost') THEN datetime('now') END) RETURNING *`
  ).bind(accountId, f.title, f.stage, f.owner_id, f.contact_id, f.source, f.referred_by, f.value, f.next_step, f.next_date, f.notes, f.stage).first();
}

async function getLead(env, me, id) {
  const l = await visibleLead(env, me, id);
  const [account, owner, contacts, acts, files] = await Promise.all([
    env.DB.prepare('SELECT id, name, segment, owner_id, industry, website, city, size, about, notes FROM accounts WHERE id = ?').bind(l.account_id).first(),
    l.owner_id ? env.DB.prepare('SELECT id, name, email FROM users WHERE id = ?').bind(l.owner_id).first() : null,
    env.DB.prepare('SELECT id, name, title, email, email_guess, phone, do_not_contact, dnc_reason FROM contacts WHERE account_id = ? ORDER BY name').bind(l.account_id).all(),
    env.DB.prepare(
      `SELECT ac.*, u.name author FROM activities ac LEFT JOIN users u ON u.id = ac.user_id WHERE ac.lead_id = ? ORDER BY ac.created_at DESC, ac.id DESC`
    ).bind(id).all(),
    filesFor(env, me, 'f.lead_id = ?3', id),
  ]);
  const contracts = me.isAdmin
    ? (await env.DB.prepare(`SELECT ${CONTRACT_LIST} FROM contracts k WHERE k.lead_id = ? ORDER BY k.created_at`).bind(id).all()).results
    : [];
  const outreach = (await env.DB.prepare(`SELECT o.id, o.contact_id, o.to_email, o.subject, o.step, o.followups, o.next_date, o.sent_at, o.last_sent_at,
      o.replied_at, o.stopped_at, o.stop_reason, o.last_error, o.outcome, o.booked_at, o.conversation_id IS NOT NULL threaded, c.name contact, u.name sender
      FROM outreach o JOIN contacts c ON c.id = o.contact_id LEFT JOIN users u ON u.id = o.user_id WHERE o.lead_id = ? ORDER BY o.sent_at DESC`).bind(id).all()).results;
  return { ...l, account, owner, contacts: contacts.results, activities: acts.results, files, contracts, outreach };
}

async function updateLead(env, me, id, b) {
  const l = await visibleLead(env, me, id);
  const f = await leadFields(env, me, b, l);
  await assertContact(env, f.contact_id, l.account_id);
  const stmts = [];
  if (f.stage !== l.stage) {
    stmts.push(env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, ?, 'Stage', ?)")
      .bind(id, me.id, `Moved from ${l.stage} to ${f.stage}`));
    // A meeting on a lead we emailed counts as a booked call for the most recent intro.
    if (f.stage === 'Meeting set') stmts.push(env.DB.prepare(`UPDATE outreach SET booked_at = COALESCE(booked_at, datetime('now')), next_date = NULL,
        stopped_at = CASE WHEN replied_at IS NULL AND stopped_at IS NULL THEN datetime('now') ELSE stopped_at END,
        stop_reason = CASE WHEN replied_at IS NULL AND stop_reason IS NULL THEN 'Call booked' ELSE stop_reason END
        WHERE id = (SELECT id FROM outreach WHERE lead_id = ? ORDER BY sent_at DESC LIMIT 1)`).bind(id));
  }
  if (f.owner_id !== l.owner_id) {
    const who = f.owner_id ? (await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(f.owner_id).first())?.name : 'nobody';
    stmts.push(env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, ?, 'Assigned', ?)")
      .bind(id, me.id, `Assigned to ${who}`));
  }
  stmts.push(env.DB.prepare(
    `UPDATE leads SET title=?, stage=?, owner_id=?, contact_id=?, source=?, referred_by=?, value=?, next_step=?, next_date=?, notes=?,
       updated_at=datetime('now'),
       closed_at = CASE WHEN ? IN ('Won','Lost') THEN COALESCE(closed_at, datetime('now')) ELSE NULL END
     WHERE id=?`
  ).bind(f.title, f.stage, f.owner_id, f.contact_id, f.source, f.referred_by, f.value, f.next_step, f.next_date, f.notes, f.stage, id));
  await env.DB.batch(stmts);
  return env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
}

async function deleteLead(env, me, id) {
  requireAdmin(me);
  await visibleLead(env, me, id);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM activities WHERE lead_id = ?').bind(id),
    env.DB.prepare('UPDATE files SET lead_id = NULL WHERE lead_id = ?').bind(id),
    env.DB.prepare('DELETE FROM leads WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

async function addActivity(env, me, leadId, b) {
  await visibleLead(env, me, leadId);
  const text = clean(b.body, 10000);
  if (!text) fail(400, 'Write something first.');
  const kind = ACTIVITY_KINDS.includes(b.kind) ? b.kind : 'Note';
  const row = await env.DB.prepare('INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?,?,?,?) RETURNING *')
    .bind(leadId, me.id, kind, text).first();
  await env.DB.prepare("UPDATE leads SET updated_at = datetime('now') WHERE id = ?").bind(leadId).run();
  return { ...row, author: me.name };
}

async function deleteActivity(env, me, id) {
  const a = await env.DB.prepare('SELECT * FROM activities WHERE id = ?').bind(id).first();
  if (!a) fail(404, 'Note not found.');
  await visibleLead(env, me, a.lead_id);
  if (!me.isAdmin && a.user_id !== me.id) fail(403, 'You can only remove your own notes.');
  if (['Stage', 'Assigned'].includes(a.kind) && !me.isAdmin) fail(403, 'History entries stay put.');
  await env.DB.prepare('DELETE FROM activities WHERE id = ?').bind(id).run();
  return { ok: true };
}

// ---------- AI updates (admins) ----------
//
// An admin types a plain-language update ("met with Dana at Acme, no work right now"). Claude reads it
// against a compact list of every account, lead, and contact and proposes changes. Nothing is saved by
// /plan: the app shows the proposed changes, and /apply saves only the ones the admin keeps checked, through
// the same functions the forms use. The API key is the Worker secret ANTHROPIC_API_KEY.

const AI_MODEL = 'claude-opus-5-5';
const AI_ACTIONS = ['add_note', 'update_lead', 'add_lead', 'update_contact', 'add_contact', 'update_account', 'add_account'];
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const AI_CHANGE_FIELDS = {
  action: { type: 'string', enum: AI_ACTIONS },
  why: { type: 'string', description: 'A few plain words on why, shown to the user next to the change.' },
  lead_id: nullable({ type: 'integer' }),
  account_id: nullable({ type: 'integer' }),
  contact_id: nullable({ type: 'integer' }),
  note_kind: nullable({ type: 'string', enum: ACTIVITY_KINDS }),
  note: nullable({ type: 'string' }),
  stage: nullable({ type: 'string', enum: STAGES }),
  next_step: nullable({ type: 'string', description: 'Empty string clears the next step.' }),
  next_date: nullable({ type: 'string', description: 'YYYY-MM-DD. Empty string clears it.' }),
  value: nullable({ type: 'number' }),
  lead_title: nullable({ type: 'string' }),
  person_name: nullable({ type: 'string' }),
  job_title: nullable({ type: 'string' }),
  email: nullable({ type: 'string' }),
  phone: nullable({ type: 'string' }),
  do_not_contact: nullable({ type: 'boolean' }),
  account_name: nullable({ type: 'string' }),
  segment: nullable({ type: 'string', description: 'One of the lane names listed in the CRM list.' }),
  industry: nullable({ type: 'string' }),
  city: nullable({ type: 'string' }),
  website: nullable({ type: 'string' }),
  about: nullable({ type: 'string' }),
};
const AI_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'changes'],
  properties: {
    reply: { type: 'string', description: 'One or two short sentences to the user.' },
    changes: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: Object.keys(AI_CHANGE_FIELDS), properties: AI_CHANGE_FIELDS },
    },
  },
};

const AI_RULES = `You keep a company's CRM up to date. The user, an admin at the company, types short plain-language notes after calls, meetings, and emails. Read the note, find the records it is about in the CRM list, and propose the smallest set of changes that records what happened. Nothing is saved until the user reviews your changes, so be accurate rather than thorough.

Actions (fill only the fields the action uses; leave every other field null):
- add_note: log an entry on a lead's history. lead_id, note_kind (Meeting, Call, Email, or Note), note.
- update_lead: lead_id plus any of stage, next_step, next_date, value, lead_title.
- add_lead: a new lead on an existing account. account_id, lead_title, and optionally stage, next_step, next_date, value.
- update_contact: contact_id plus any of job_title, email, phone, do_not_contact, and note (appended to the person's notes).
- add_contact: account_id, person_name, and optionally job_title, email, phone, note.
- update_account: account_id plus any of industry, city, website, about, segment, and note (appended to the account's research notes).
- add_account: a company that isn't in the CRM yet. account_name, segment, and optionally industry, city, website, about, lead_title, stage, next_step, next_date, person_name, job_title, email (the first contact), and note (logged on the new lead).

How to decide:
- Match names loosely ("acme corp" is Acme Corporation). Use only ids that appear in the CRM list.
- If the person isn't listed but their company is, add_contact. If the company isn't listed, add_account, and put the first contact inside it.
- If two or more records could match and you can't tell which, propose no changes and ask one short question in reply.
- Nearly every update gets an add_note on the company's lead (the open one if there are several). Write it as a short past-tense log entry in the user's plain voice, keep every fact they gave, and add nothing they didn't say. Name the person in it.
- Change a stage only when the note supports it. A meeting that is booked or that happened moves a New or Contacted lead to Meeting set. Someone with no work right now is not Lost: log the note and set a check-back next step about three months out unless the user gives a time. Use Lost only when the user says it's dead, they said no for good, or to stop. A lead already Won or Lost stays put unless the user says otherwise; if a Lost company now has work, propose add_lead.
- When the user mentions a follow-up or a date, set next_step (a few words, like "Check back with Dana") and next_date. Work out relative dates from today's date below. Dates are YYYY-MM-DD.
- Update a contact's title, email, or phone only when the note gives them. Set do_not_contact only if the user says they asked not to be contacted.
- Account and contact notes are for lasting facts (budget timing, who decides, preferences). Don't copy the meeting log there too.
- why: a few plain words, like "Not ready yet".
- reply: one or two short sentences to the user saying what you'll change, or your question. Plain words, no dashes used as punctuation.`;

async function aiContext(env) {
  const [a, l, c] = await Promise.all([
    env.DB.prepare('SELECT id, name, segment, industry, city, website, about, notes, owner_id FROM accounts ORDER BY name COLLATE NOCASE').all(),
    env.DB.prepare(`SELECT l.id, l.account_id, l.title, l.stage, l.value, l.next_step, l.next_date, l.contact_id, u.name owner
      FROM leads l LEFT JOIN users u ON u.id = l.owner_id ORDER BY l.id`).all(),
    env.DB.prepare('SELECT id, account_id, name, title, email, email_guess, phone, notes, do_not_contact FROM contacts ORDER BY name COLLATE NOCASE').all(),
  ]);
  const byId = (rows) => new Map(rows.map((r) => [r.id, r]));
  return { accounts: a.results, leads: l.results, contacts: c.results, A: byId(a.results), L: byId(l.results), C: byId(c.results) };
}

function aiCrmText(ctx) {
  const leadsBy = groupBy(ctx.leads, (x) => x.account_id);
  const peopleBy = groupBy(ctx.contacts, (x) => x.account_id);
  const out = [];
  for (const a of ctx.accounts) {
    out.push(`account ${a.id}: ${a.name} (${[a.segment, a.industry, a.city].filter(Boolean).join(', ')})`);
    for (const l of leadsBy.get(a.id) || []) {
      const bits = [l.stage, l.next_step && `next: ${l.next_step}${l.next_date ? ` on ${l.next_date}` : ''}`, l.value && `$${l.value}`, l.owner && `owner ${l.owner}`];
      out.push(`  lead ${l.id}: ${l.title} [${bits.filter(Boolean).join('; ')}]`);
    }
    for (const p of peopleBy.get(a.id) || []) {
      const bits = [p.title, p.email && `${p.email}${p.email_guess ? ' (guessed)' : ''}`, p.do_not_contact && 'do not contact'];
      out.push(`  contact ${p.id}: ${p.name}${bits.some(Boolean) ? ` (${bits.filter(Boolean).join('; ')})` : ''}`);
    }
  }
  return out.join('\n');
}
function groupBy(rows, key) {
  const m = new Map();
  for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
}

function aiToday() {
  const iso = localToday();
  return { iso, dow: new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }) };
}

async function aiPlan(env, me, b) {
  requireAdmin(me);
  if (!env.ANTHROPIC_API_KEY) fail(503, 'The AI helper needs an Anthropic API key first. Add it in Cloudflare as a Worker secret named ANTHROPIC_API_KEY.');
  const messages = (Array.isArray(b.messages) ? b.messages : []).slice(-12)
    .map((m) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: clean(m?.content, 8000) }))
    .filter((m) => m.content);
  while (messages.length && messages[0].role !== 'user') messages.shift();
  if (!messages.length || messages.at(-1).role !== 'user') fail(400, 'Type an update first.');
  for (let i = 1; i < messages.length; i++) if (messages[i].role === messages[i - 1].role) fail(400, 'Start a new update and try again.');

  const ctx = await aiContext(env);
  const today = aiToday();
  // ANTHROPIC_BASE_URL is only for local testing against a stand-in server.
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, ...(env.DEV_EMAIL && env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}) });
  let r;
  try {
    r = await client.beta.messages.create({
      model: AI_MODEL,
      max_tokens: 16000,
      // If the model declines a request, the API retries it on the fallback model Anthropic recommends.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: AI_SCHEMA } },
      system: [
        { type: 'text', text: AI_RULES },
        { type: 'text', text: `Lanes (target markets): ${SEGMENTS.join(', ')}.\nCRM list (every account, with its leads and contacts):\n${aiCrmText(ctx)}`, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `The company is ${BRAND.company}. Today is ${today.dow}, ${today.iso} (${TZ} time). The person typing is ${me.name}.` },
      ],
      messages,
    });
  } catch (e) {
    console.error('AI plan failed', e?.status, e?.message);
    if (e?.status === 401 || e?.status === 403) fail(502, 'Anthropic turned down the API key. Check the ANTHROPIC_API_KEY secret in Cloudflare.');
    if (e?.status === 429 || e?.status === 529) fail(503, 'The AI helper is busy right now. Try again in a minute.');
    fail(502, 'The AI helper couldn’t be reached. Try again in a minute.');
  }
  if (r.stop_reason === 'refusal') fail(422, 'The AI helper wouldn’t handle that one. Try wording it differently.');
  if (r.stop_reason === 'max_tokens') fail(502, 'That update was too long for the AI helper. Try a shorter one.');
  const text = r.content.filter((x) => x.type === 'text').map((x) => x.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { fail(502, 'The AI helper sent back something unreadable. Try again.'); }
  const changes = (Array.isArray(out.changes) ? out.changes : []).slice(0, 20).map((c) => {
    try { return aiPreview(c, ctx); }
    catch (e) { if (!(e instanceof HttpError)) throw e; return { error: e.message, why: clean(c?.why, 200), action: c?.action }; }
  });
  return { reply: clean(out.reply, 1000) || '', changes, assistant: text };
}

async function aiApply(env, me, b) {
  requireAdmin(me);
  const list = (Array.isArray(b.changes) ? b.changes : []).slice(0, 20);
  if (!list.length) fail(400, 'Pick at least one change to save.');
  const today = localToday();
  const results = [];
  for (const raw of list) {
    try {
      const ctx = await aiContext(env); // fresh each time, so earlier changes in the list are visible
      const c = aiPreview(raw, ctx);
      const link = await aiSave(env, me, c, ctx, today);
      results.push({ ok: true, target: c.target, summary: c.lines.map((x) => x.label).join(', '), link });
    } catch (e) {
      if (!(e instanceof HttpError)) console.error('AI apply failed', e);
      results.push({ ok: false, target: clean(raw?.target, 200) || 'Change', error: e instanceof HttpError ? e.message : 'This one didn’t save.' });
    }
  }
  return { results };
}

// Checks one proposed change against the database and turns it into the exact change to make,
// with before and after lines for the review screen. Throws HttpError if it can't be made.
function aiPreview(c, ctx) {
  if (!c || typeof c !== 'object') fail(400, 'Not a change.');
  const action = AI_ACTIONS.includes(c.action) ? c.action : fail(400, 'Unknown kind of change.');
  const why = clean(c.why, 200);
  const str = (k, max) => (c[k] === null || c[k] === undefined ? undefined : String(c[k]).trim().slice(0, max));
  const has = (k) => c[k] !== null && c[k] !== undefined;
  const day = (k) => {
    const v = str(k, 10);
    if (v === undefined || v === '') return v;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) fail(400, `“${v}” isn’t a date.`);
    return v;
  };
  const emailOk = (v) => { if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) fail(400, `“${v}” isn’t an email address.`); return v; };
  const lead = has('lead_id') ? ctx.L.get(Number(c.lead_id)) : null;
  const account = has('account_id') ? ctx.A.get(Number(c.account_id)) : null;
  const person = has('contact_id') ? ctx.C.get(Number(c.contact_id)) : null;
  const acctName = (id) => ctx.A.get(id)?.name || 'Unknown company';
  const lines = [];
  const diff = (label, from, to) => { if ((from ?? '') !== (to ?? '')) lines.push({ label, from: from ?? '', to: to ?? '' }); };
  const fmt = (step, date) => [step, date && `by ${date}`].filter(Boolean).join(' ');
  const o = { action, why };

  if (action === 'add_note') {
    if (!lead) fail(400, 'That lead isn’t in the CRM.');
    o.lead_id = lead.id;
    o.note_kind = ACTIVITY_KINDS.includes(c.note_kind) ? c.note_kind : 'Note';
    o.note = str('note', 10000) || fail(400, 'The note is empty.');
    o.target = `${lead.title}`;
    lines.push({ label: `Log a ${o.note_kind.toLowerCase()}`, from: '', to: o.note });
  } else if (action === 'update_lead' || action === 'add_lead') {
    const isNew = action === 'add_lead';
    if (!isNew && !lead) fail(400, 'That lead isn’t in the CRM.');
    if (isNew && !account) fail(400, 'That company isn’t in the CRM.');
    const base = isNew ? { stage: 'New', title: '', next_step: null, next_date: null, value: null } : lead;
    if (isNew) { o.account_id = account.id; o.lead_title = str('lead_title', 200) || account.name; }
    else { o.lead_id = lead.id; if (has('lead_title') && str('lead_title', 200)) o.lead_title = str('lead_title', 200); }
    if (STAGES.includes(c.stage)) o.stage = c.stage;
    if (has('next_step')) o.next_step = str('next_step', 300);
    if (has('next_date')) o.next_date = day('next_date');
    if (has('value')) { const v = Math.round(Number(c.value)); if (!Number.isFinite(v) || v < 0) fail(400, 'The value should be a dollar amount.'); o.value = v; }
    o.target = isNew ? `New lead at ${account.name}` : lead.title;
    if (isNew) lines.push({ label: 'Lead name', from: '', to: o.lead_title });
    else if (o.lead_title) diff('Lead name', base.title, o.lead_title);
    if (o.stage) diff('Stage', isNew ? '' : base.stage, o.stage);
    if ('next_step' in o || 'next_date' in o) {
      const step = 'next_step' in o ? o.next_step : base.next_step;
      const date = 'next_date' in o ? o.next_date : base.next_date;
      diff('Next step', fmt(base.next_step, base.next_date), fmt(step, date) || '(none)');
    }
    if ('value' in o) diff('Value', base.value ? `$${base.value.toLocaleString('en-US')}` : '', `$${o.value.toLocaleString('en-US')}`);
    if (!lines.length) fail(400, 'Nothing would change on this lead.');
  } else if (action === 'update_contact') {
    if (!person) fail(400, 'That person isn’t in the CRM.');
    o.contact_id = person.id;
    o.target = `${person.name}, ${acctName(person.account_id)}`;
    if (has('job_title') && str('job_title', 160)) { o.job_title = str('job_title', 160); diff('Title', person.title, o.job_title); }
    if (has('email') && str('email', 200)) { o.email = emailOk(str('email', 200).toLowerCase()); diff('Email', person.email, o.email); }
    if (has('phone') && str('phone', 60)) { o.phone = str('phone', 60); diff('Phone', person.phone, o.phone); }
    if (typeof c.do_not_contact === 'boolean') { o.do_not_contact = c.do_not_contact; diff('Do not contact', person.do_not_contact ? 'Yes' : 'No', o.do_not_contact ? 'Yes' : 'No'); }
    if (has('note') && str('note', 2000)) { o.note = str('note', 2000); lines.push({ label: 'Add to their notes', from: '', to: o.note }); }
    if (!lines.length) fail(400, 'Nothing would change for this person.');
  } else if (action === 'add_contact') {
    if (!account) fail(400, 'That company isn’t in the CRM.');
    o.account_id = account.id;
    o.person_name = str('person_name', 160) || fail(400, 'The new contact needs a name.');
    const dupe = ctx.contacts.find((p) => p.account_id === account.id && normName(p.name) === normName(o.person_name));
    if (dupe) fail(400, `${dupe.name} is already a contact at ${account.name}.`);
    o.target = `New contact at ${account.name}`;
    lines.push({ label: 'Name', from: '', to: o.person_name });
    if (str('job_title', 160)) { o.job_title = str('job_title', 160); lines.push({ label: 'Title', from: '', to: o.job_title }); }
    if (str('email', 200)) { o.email = emailOk(str('email', 200).toLowerCase()); lines.push({ label: 'Email', from: '', to: o.email }); }
    if (str('phone', 60)) { o.phone = str('phone', 60); lines.push({ label: 'Phone', from: '', to: o.phone }); }
    if (str('note', 2000)) { o.note = str('note', 2000); lines.push({ label: 'Notes', from: '', to: o.note }); }
  } else if (action === 'update_account') {
    if (!account) fail(400, 'That company isn’t in the CRM.');
    o.account_id = account.id;
    o.target = account.name;
    for (const [k, label, max] of [['industry', 'Industry', 120], ['city', 'City', 120], ['website', 'Website', 300], ['about', 'What they do', 4000]]) {
      if (str(k, max)) { o[k] = str(k, max); diff(label, account[k], o[k]); }
    }
    if (SEGMENTS.includes(c.segment)) { o.segment = c.segment; diff('Lane', account.segment, o.segment); }
    if (str('note', 4000)) { o.note = str('note', 4000); lines.push({ label: 'Add to research notes', from: '', to: o.note }); }
    if (!lines.length) fail(400, 'Nothing would change on this company.');
  } else if (action === 'add_account') {
    o.account_name = str('account_name', 200) || fail(400, 'The new company needs a name.');
    const dupe = ctx.accounts.find((a) => normName(a.name) === normName(o.account_name));
    if (dupe) fail(400, `${dupe.name} is already in the CRM.`);
    o.segment = SEGMENTS.includes(c.segment) ? c.segment : SEGMENTS[0];
    o.target = `New company: ${o.account_name}`;
    lines.push({ label: 'Company', from: '', to: `${o.account_name} (${o.segment})` });
    for (const [k, label, max] of [['industry', 'Industry', 120], ['city', 'City', 120], ['website', 'Website', 300], ['about', 'What they do', 4000]]) {
      if (str(k, max)) { o[k] = str(k, max); lines.push({ label, from: '', to: o[k] }); }
    }
    o.lead_title = str('lead_title', 200) || o.account_name;
    o.stage = STAGES.includes(c.stage) ? c.stage : 'New';
    lines.push({ label: 'Lead', from: '', to: `${o.lead_title} (${o.stage})` });
    if (str('next_step', 300)) o.next_step = str('next_step', 300);
    if (str('next_date', 10)) o.next_date = day('next_date');
    if (o.next_step || o.next_date) lines.push({ label: 'Next step', from: '', to: fmt(o.next_step, o.next_date) });
    if (str('person_name', 160)) {
      o.person_name = str('person_name', 160);
      if (str('job_title', 160)) o.job_title = str('job_title', 160);
      if (str('email', 200)) o.email = emailOk(str('email', 200).toLowerCase());
      lines.push({ label: 'Contact', from: '', to: [o.person_name, o.job_title, o.email].filter(Boolean).join(', ') });
    }
    if (str('note', 10000)) { o.note = str('note', 10000); lines.push({ label: 'Log a note', from: '', to: o.note }); }
  }
  o.lines = lines;
  return o;
}

// Saves one checked change through the same functions the forms use. Returns a link to the record.
async function aiSave(env, me, c, ctx, today) {
  const appended = (old, note) => `${old ? old + '\n\n' : ''}${today}: ${note}`;
  switch (c.action) {
    case 'add_note':
      await addActivity(env, me, c.lead_id, { kind: c.note_kind, body: c.note });
      return `#/lead/${c.lead_id}`;
    case 'update_lead': {
      const b = {};
      if (c.lead_title) b.title = c.lead_title;
      if (c.stage) b.stage = c.stage;
      for (const k of ['next_step', 'next_date', 'value']) if (k in c) b[k] = c[k];
      await updateLead(env, me, c.lead_id, b);
      return `#/lead/${c.lead_id}`;
    }
    case 'add_lead': {
      const l = await createLead(env, me, { account_id: c.account_id, title: c.lead_title, stage: c.stage || 'New', next_step: c.next_step, next_date: c.next_date, value: c.value });
      return `#/lead/${l.id}`;
    }
    case 'update_contact': {
      const p = ctx.C.get(c.contact_id);
      await saveContact(env, me, p.id, {
        name: p.name, title: c.job_title ?? p.title, email: c.email ?? p.email, phone: c.phone ?? p.phone,
        notes: c.note ? appended(p.notes, c.note) : p.notes,
        do_not_contact: c.do_not_contact ?? !!p.do_not_contact,
        email_guess: c.email ? 0 : p.email_guess,
      });
      return `#/account/${p.account_id}`;
    }
    case 'add_contact':
      await saveContact(env, me, null, { account_id: c.account_id, name: c.person_name, title: c.job_title, email: c.email, phone: c.phone, notes: c.note });
      return `#/account/${c.account_id}`;
    case 'update_account': {
      const a = ctx.A.get(c.account_id);
      await updateAccount(env, me, a.id, {
        ...a, industry: c.industry ?? a.industry, city: c.city ?? a.city, website: c.website ?? a.website, about: c.about ?? a.about,
        segment: c.segment ?? a.segment, notes: c.note ? appended(a.notes, c.note) : a.notes,
      });
      return `#/account/${a.id}`;
    }
    case 'add_account': {
      const a = await createAccount(env, me, { name: c.account_name, segment: c.segment, industry: c.industry, city: c.city, website: c.website, about: c.about });
      const p = c.person_name ? await saveContact(env, me, null, { account_id: a.id, name: c.person_name, title: c.job_title, email: c.email }) : null;
      const l = await createLead(env, me, { account_id: a.id, title: c.lead_title, stage: c.stage, next_step: c.next_step, next_date: c.next_date, contact_id: p?.id });
      if (c.note) await addActivity(env, me, l.id, { kind: 'Note', body: c.note });
      return `#/lead/${l.id}`;
    }
  }
  fail(400, 'Unknown kind of change.');
}

// ---------- files ----------

// A file is visible if it's on a lead you can see, or it's an account-level file on an account
// you own (admins see all).
async function filesFor(env, me, where, id) {
  const r = await env.DB.prepare(
    `SELECT f.id, f.account_id, f.lead_id, f.kind, f.name, f.mime, f.size, f.note, f.created_at, u.name uploaded_by, f.uploaded_by uploaded_by_id,
       l.title lead_title
     FROM files f LEFT JOIN users u ON u.id = f.uploaded_by LEFT JOIN leads l ON l.id = f.lead_id JOIN accounts a ON a.id = f.account_id
     WHERE ${where} AND (?1 = 1 OR l.owner_id = ?2 OR (f.lead_id IS NULL AND a.owner_id = ?2) OR f.uploaded_by = ?2)
     ORDER BY f.created_at DESC`
  ).bind(...scope(me), id).all();
  return r.results;
}

async function visibleFile(env, me, id) {
  const rows = await filesFor(env, me, 'f.id = ?3', id);
  if (!rows.length) fail(404, 'File not found.');
  return env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
}

async function uploadFile(env, me, request) {
  if (!env.FILES) fail(503, 'File storage is not connected yet.');
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_FILE + 100_000) fail(413, 'Files can be up to 20 MB.');
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file === 'string') fail(400, 'Choose a file.');
  if (file.size > MAX_FILE) fail(413, 'Files can be up to 20 MB.');
  if (!file.size) fail(400, 'That file is empty.');
  let accountId = Number(form.get('account_id'));
  const leadId = form.get('lead_id') ? Number(form.get('lead_id')) : null;
  if (leadId) {
    const l = await visibleLead(env, me, leadId);
    accountId = l.account_id;
  } else {
    await visibleAccount(env, me, accountId);
  }
  const kind = FILE_KINDS.includes(form.get('kind')) ? form.get('kind') : 'Other';
  const name = (clean(file.name, 200) || 'file').replace(/[\\/\r\n"]/g, '_');
  const key = `file:${crypto.randomUUID()}`;
  await env.FILES.put(key, file.stream(), { metadata: { name, account: accountId } });
  try {
    return await env.DB.prepare(
      'INSERT INTO files (account_id, lead_id, kind, name, mime, size, note, storage_key, uploaded_by) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id, name, kind, size, created_at'
    ).bind(accountId, leadId, kind, name, clean(file.type, 120) || 'application/octet-stream', file.size, clean(form.get('note'), 500), key, me.id).first();
  } catch (e) {
    await env.FILES.delete(key);
    throw e;
  }
}

async function downloadFile(env, me, id, url) {
  if (!env.FILES) fail(503, 'File storage is not connected yet.');
  const f = await visibleFile(env, me, id);
  const obj = await env.FILES.get(f.storage_key, { type: 'stream' });
  if (!obj) fail(404, 'The file is missing from storage.');
  const inline = url.searchParams.get('view') === '1' && /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain)$/.test(f.mime || '');
  const ascii = f.name.replace(/[^\x20-\x7e]/g, '_');
  return new Response(obj, {
    headers: {
      'content-type': inline ? f.mime : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; sandbox",
    },
  });
}

async function deleteFile(env, me, id) {
  const f = await visibleFile(env, me, id);
  if (!me.isAdmin && f.uploaded_by !== me.id) fail(403, 'Only an admin or the person who uploaded it can remove a file.');
  await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(id).run();
  if (env.FILES) await env.FILES.delete(f.storage_key);
  return { ok: true };
}

// ---------- money: contracts, invoices, payments, commissions ----------
//
// Admins manage all of it. Salespeople see only their own commissions (GET /api/commissions).

const CONTRACT_LIST = `k.*, (SELECT name FROM accounts WHERE id = k.account_id) account,
  (SELECT COALESCE(SUM(amount),0) FROM invoices WHERE contract_id = k.id AND void = 0) invoiced,
  (SELECT COALESCE(SUM(p.amount),0) FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.contract_id = k.id) collected`;
const INVOICE_LIST = `i.*, k.title contract, k.kind contract_kind, k.account_id, a.name account,
  (SELECT COALESCE(SUM(amount),0) FROM payments WHERE invoice_id = i.id) paid`;

async function moneyRoutes(env, me, request, url, res, id, sub, m) {
  if (res === 'commissions' && !id && m === 'GET') return json(await listCommissions(env, me));
  if (!['money', 'contracts', 'credits', 'milestones', 'invoices', 'payments', 'commissions', 'finance', 'settings', 'calendar'].includes(res)) return null;
  requireAdmin(me);
  if (res === 'money' && m === 'GET') return json(await moneyOverview(env));
  if (res === 'finance' && m === 'GET') return json(await financeSummary(env, Number(url.searchParams.get('year')) || new Date().getFullYear()));
  if (res === 'contracts') {
    if (!id && m === 'POST') return json(await saveContract(env, me, null, await body(request)), 201);
    if (id && !sub && m === 'GET') return json(await getContract(env, id));
    if (id && !sub && m === 'PUT') return json(await saveContract(env, me, id, await body(request)));
    if (id && !sub && m === 'DELETE') return json(await deleteContract(env, id));
    if (id && sub === 'credits' && m === 'POST') return json(await addCredit(env, id, await body(request)), 201);
    if (id && sub === 'milestones' && m === 'POST') return json(await saveMilestone(env, null, { ...(await body(request)), contract_id: id }), 201);
  }
  if (res === 'milestones' && id) {
    if (!sub && m === 'PUT') return json(await saveMilestone(env, id, await body(request)));
    if (!sub && m === 'DELETE') return json(await deleteMilestone(env, id));
    if (sub === 'invoice' && m === 'POST') return json(await invoiceMilestone(env, me, id, await body(request)), 201);
  }
  if (res === 'credits' && id && m === 'DELETE') {
    await env.DB.prepare('DELETE FROM contract_credits WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }
  if (res === 'settings' && !id) {
    if (m === 'GET') return json(await getSettings(env));
    if (m === 'PUT') return json(await saveSettings(env, await body(request)));
  }
  if (res === 'calendar' && m === 'GET') return json(await calendar(env, url.searchParams.get('from'), url.searchParams.get('to')));
  if (res === 'invoices') {
    if (id && sub === 'pdf' && m === 'GET') return json(await invoiceForPdf(env, id));
    if (!id && m === 'POST') return json(await saveInvoice(env, me, null, await body(request)), 201);
    if (id && m === 'PUT') return json(await saveInvoice(env, me, id, await body(request)));
    if (id && m === 'DELETE') return json(await deleteInvoice(env, id));
  }
  if (res === 'payments') {
    if (!id && m === 'POST') return json(await addPayment(env, me, await body(request)), 201);
    if (id && m === 'DELETE') return json(await deletePayment(env, id));
  }
  if (res === 'commissions') {
    if (!id && m === 'POST') return json(await addBonus(env, await body(request)), 201);
    if (id === null && sub === undefined && m === 'PUT') return json(await payCommissions(env, await body(request)));
    if (id && m === 'PUT') return json(await payCommissions(env, { ids: [id], ...(await body(request)) }));
    if (id && m === 'DELETE') return json(await deleteBonus(env, id));
  }
  fail(404, 'Not found');
}

function contractFields(b, existing) {
  const f = {
    title: 'title' in b ? clean(b.title, 200) : existing?.title,
    kind: CONTRACT_KINDS.includes(b.kind) ? b.kind : existing?.kind || 'Project',
    status: CONTRACT_STATUSES.includes(b.status) ? b.status : existing?.status || 'Signed',
    amount: 'amount' in b ? money(b.amount) : existing?.amount ?? null,
    monthly: 'monthly' in b ? money(b.monthly) : existing?.monthly ?? null,
    signed_date: 'signed_date' in b ? date(b.signed_date) : existing?.signed_date ?? null,
    start_date: 'start_date' in b ? date(b.start_date) : existing?.start_date ?? null,
    end_date: 'end_date' in b ? date(b.end_date) : existing?.end_date ?? null,
    file_id: 'file_id' in b ? (b.file_id ? Number(b.file_id) : null) : existing?.file_id ?? null,
    notes: 'notes' in b ? clean(b.notes, 10000) : existing?.notes ?? null,
    bill_to: 'bill_to' in b ? clean(b.bill_to, 1000) : existing?.bill_to ?? null,
    bill_email: 'bill_email' in b ? clean(b.bill_email, 300) : existing?.bill_email ?? null,
  };
  if (!f.title) fail(400, 'Give the contract a short name.');
  if (f.bill_email && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(f.bill_email)) fail(400, 'The billing email doesn’t look right.');
  if (f.kind === 'Fractional' ? !f.monthly : !f.amount) fail(400, f.kind === 'Fractional' ? 'Enter the monthly fee.' : 'Enter the contract amount.');
  return f;
}

async function saveContract(env, me, id, b) {
  const existing = id ? await env.DB.prepare('SELECT * FROM contracts WHERE id = ?').bind(id).first() : null;
  if (id && !existing) fail(404, 'Contract not found.');
  const f = contractFields(b, existing);
  let accountId = existing?.account_id;
  let leadId = existing?.lead_id ?? null;
  if (!id) {
    leadId = b.lead_id ? Number(b.lead_id) : null;
    if (leadId) {
      const l = await env.DB.prepare('SELECT * FROM leads WHERE id = ?').bind(leadId).first();
      if (!l) fail(400, 'That lead doesn’t exist.');
      accountId = l.account_id;
    } else {
      accountId = Number(b.account_id);
      if (!(await env.DB.prepare('SELECT id FROM accounts WHERE id = ?').bind(accountId).first())) fail(400, 'Pick an account.');
    }
  }
  if (f.file_id && !(await env.DB.prepare('SELECT id FROM files WHERE id = ? AND account_id = ?').bind(f.file_id, accountId).first())) {
    fail(400, 'That file belongs to a different account.');
  }
  let row;
  if (id) {
    row = await env.DB.prepare(
      `UPDATE contracts SET title=?, kind=?, status=?, amount=?, monthly=?, signed_date=?, start_date=?, end_date=?, file_id=?, notes=?,
         bill_to=?, bill_email=?, updated_at=datetime('now') WHERE id=? RETURNING *`
    ).bind(f.title, f.kind, f.status, f.amount, f.monthly, f.signed_date, f.start_date, f.end_date, f.file_id, f.notes, f.bill_to, f.bill_email, id).first();
  } else {
    row = await env.DB.prepare(
      `INSERT INTO contracts (account_id, lead_id, title, kind, status, amount, monthly, signed_date, start_date, end_date, file_id, notes, bill_to, bill_email, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`
    ).bind(accountId, leadId, f.title, f.kind, f.status, f.amount, f.monthly, f.signed_date, f.start_date, f.end_date, f.file_id, f.notes, f.bill_to, f.bill_email, me.id).first();
    // Starting credit: the lead's salesperson, if they aren't an admin.
    if (leadId && b.credit_owner !== false) {
      const owner = await env.DB.prepare(
        "SELECT u.id FROM leads l JOIN users u ON u.id = l.owner_id WHERE l.id = ? AND u.role = 'sales'").bind(leadId).first();
      if (owner) await addCredit(env, row.id, { user_id: owner.id, role: 'Full cycle' });
    }
  }
  return row;
}

function defaultCredit(kind, role) {
  if (role === 'Referral') return { rate: 5, months: 12 };
  if (role === 'Intro') return { rate: 5, months: kind === 'Fractional' ? 12 : null };
  return kind === 'Fractional' ? { rate: 10, months: 12 } : { rate: 15, months: null };
}

async function addCredit(env, contractId, b) {
  const k = await env.DB.prepare('SELECT * FROM contracts WHERE id = ?').bind(contractId).first();
  if (!k) fail(404, 'Contract not found.');
  const userId = Number(b.user_id);
  if (!(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first())) fail(400, 'Pick a person.');
  const role = CREDIT_ROLES.includes(b.role) ? b.role : 'Full cycle';
  const d = defaultCredit(k.kind, role);
  const rate = b.rate === undefined || b.rate === '' || b.rate === null ? d.rate : Number(b.rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 50) fail(400, 'Rate should be a percent between 0 and 50.');
  const months = b.months === undefined ? d.months : b.months === '' || b.months === null ? null : Math.round(Number(b.months));
  if (months !== null && (!Number.isFinite(months) || months < 1)) fail(400, 'Months should be blank or a whole number.');
  return env.DB.prepare('INSERT INTO contract_credits (contract_id, user_id, role, rate, months) VALUES (?,?,?,?,?) RETURNING *')
    .bind(contractId, userId, role, rate, months).first();
}

async function getContract(env, id) {
  const k = await env.DB.prepare(`SELECT ${CONTRACT_LIST} FROM contracts k WHERE k.id = ?`).bind(id).first();
  if (!k) fail(404, 'Contract not found.');
  const [credits, invoices, payments, commissions, files, lead, milestones] = await Promise.all([
    env.DB.prepare('SELECT c.*, u.name FROM contract_credits c JOIN users u ON u.id = c.user_id WHERE c.contract_id = ? ORDER BY c.id').bind(id).all(),
    env.DB.prepare(`SELECT ${INVOICE_LIST} FROM invoices i JOIN contracts k ON k.id = i.contract_id JOIN accounts a ON a.id = k.account_id
      WHERE i.contract_id = ? ORDER BY i.issue_date, i.id`).bind(id).all(),
    env.DB.prepare(`SELECT p.*, i.number invoice FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.contract_id = ?
      ORDER BY p.paid_date, p.id`).bind(id).all(),
    env.DB.prepare(`SELECT ${COMMISSION_LIST} WHERE c.contract_id = ? ORDER BY c.earned_date, c.id`).bind(id).all(),
    env.DB.prepare('SELECT id, name, kind FROM files WHERE account_id = ? ORDER BY created_at DESC').bind(k.account_id).all(),
    k.lead_id ? env.DB.prepare('SELECT id, title FROM leads WHERE id = ?').bind(k.lead_id).first() : null,
    env.DB.prepare(MILESTONE_LIST + ' WHERE m.contract_id = ? ORDER BY m.due_date IS NULL, m.due_date, m.id').bind(id).all(),
  ]);
  return { ...k, lead, credits: credits.results, invoices: invoices.results.map(invoiceStatus), payments: payments.results,
    commissions: commissions.results, files: files.results, milestones: milestones.results.map(milestoneStatus) };
}

async function deleteContract(env, id) {
  const paid = await env.DB.prepare('SELECT COUNT(*) n FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.contract_id = ?').bind(id).first();
  if (paid.n) fail(400, 'This contract has payments logged. Remove those first, or mark it Cancelled.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM commissions WHERE contract_id = ?').bind(id),
    env.DB.prepare('DELETE FROM milestones WHERE contract_id = ?').bind(id),
    env.DB.prepare('DELETE FROM invoices WHERE contract_id = ?').bind(id),
    env.DB.prepare('DELETE FROM contract_credits WHERE contract_id = ?').bind(id),
    env.DB.prepare('DELETE FROM contracts WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

function invoiceStatus(i) {
  const today = new Date().toISOString().slice(0, 10);
  const status = i.void ? 'Void' : i.paid >= i.amount ? 'Paid' : i.due_date && i.due_date < today ? 'Past due' : i.paid > 0 ? 'Part paid' : 'Open';
  return { ...i, status, balance: i.void ? 0 : Math.max(0, i.amount - i.paid) };
}

async function saveInvoice(env, me, id, b) {
  const existing = id ? await env.DB.prepare('SELECT * FROM invoices WHERE id = ?').bind(id).first() : null;
  if (id && !existing) fail(404, 'Invoice not found.');
  const contractId = existing ? existing.contract_id : Number(b.contract_id);
  if (!existing && !(await env.DB.prepare('SELECT id FROM contracts WHERE id = ?').bind(contractId).first())) fail(400, 'Pick a contract.');
  const f = {
    number: 'number' in b ? clean(b.number, 40) : existing?.number ?? null,
    issue_date: 'issue_date' in b ? date(b.issue_date) : existing?.issue_date,
    due_date: 'due_date' in b ? date(b.due_date) : existing?.due_date ?? null,
    amount: 'amount' in b ? money(b.amount) : existing?.amount,
    void: 'void' in b ? (b.void ? 1 : 0) : existing?.void ?? 0,
    notes: 'notes' in b ? clean(b.notes, 4000) : existing?.notes ?? null,
    description: 'description' in b ? clean(b.description, 500) : existing?.description ?? null,
  };
  if (!f.issue_date) fail(400, 'Enter the invoice date.');
  if (!f.amount) fail(400, 'Enter the invoice amount.');
  if (f.void && existing) {
    const p = await env.DB.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id = ?').bind(id).first();
    if (p.n) fail(400, 'This invoice has payments. Remove them before voiding it.');
  }
  if (!f.number) {
    const n = await env.DB.prepare('SELECT COALESCE(MAX(id), 0) n FROM invoices').first();
    f.number = 'SM-' + String(1001 + n.n);
  }
  const row = id
    ? await env.DB.prepare('UPDATE invoices SET number=?, issue_date=?, due_date=?, amount=?, void=?, notes=?, description=? WHERE id=? RETURNING *')
      .bind(f.number, f.issue_date, f.due_date, f.amount, f.void, f.notes, f.description, id).first()
    : await env.DB.prepare('INSERT INTO invoices (contract_id, number, issue_date, due_date, amount, void, notes, description, created_by) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *')
      .bind(contractId, f.number, f.issue_date, f.due_date, f.amount, f.void, f.notes, f.description, me.id).first();
  return row;
}

async function deleteInvoice(env, id) {
  const p = await env.DB.prepare('SELECT COUNT(*) n FROM payments WHERE invoice_id = ?').bind(id).first();
  if (p.n) fail(400, 'This invoice has payments. Remove them first.');
  await env.DB.batch([
    env.DB.prepare('UPDATE milestones SET invoice_id = NULL WHERE invoice_id = ?').bind(id),
    env.DB.prepare('DELETE FROM invoices WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

// ---------- invoice settings and PDF data ----------

const TEMPLATE_KEYS = ['email_lane1_subject', 'email_lane1_body', 'email_lane2_subject', 'email_lane2_body',
  'email_lane1_followup1_body', 'email_lane1_followup2_body', 'email_lane2_followup1_body', 'email_lane2_followup2_body', 'bookings_url'];
const SETTING_KEYS = { lane_1: 40, lane_2: 40, brand_color: 7, accent_color: 7, logo_version: 20, business_name: 200, business_email: 200, business_website: 200, address: 500, payment_instructions: 2000, invoice_footer: 500,
  email_lane1_subject: 200, email_lane1_body: 5000, email_lane2_subject: 200, email_lane2_body: 5000,
  email_lane1_followup1_body: 5000, email_lane1_followup2_body: 5000, email_lane2_followup1_body: 5000, email_lane2_followup2_body: 5000, bookings_url: 500 };
// Follow-up 1 goes out 4 business days after the intro; the last nudge 6 business days after that (about business day 10).
const FOLLOWUP1_BDAYS = 4;
const FOLLOWUP2_BDAYS = 6;
// "[signature]" on its own line is replaced with the sender's HTML signature when the CRM sends through Outlook.
const SIGNOFF = 'Thanks,\n[signature]';
const OPT_OUT_LINE = "Not the right person, or not interested? Let me know and I won't follow up.";
const SETTING_DEFAULTS = {
  lane_1: 'Primary market',
  lane_2: 'Secondary market',
  brand_color: DEFAULT_BRAND_COLOR,  // header, headings, and the invoice header
  accent_color: DEFAULT_ACCENT_COLOR, // buttons, links, and the invoice rule
  logo_version: '',                  // set when a logo is uploaded; the logo itself is in KV under brand:logo
  business_name: '',                 // empty means COMPANY_NAME from wrangler.jsonc
  business_email: '',
  business_website: '',
  address: '',
  payment_instructions: 'Please pay by ACH or check. Reply to this email for payment details.',
  invoice_footer: 'Thank you for your business.',
  // Starter emails. Rewrite them in your own words in the app: Team page > Email templates.
  email_lane1_subject: 'A quick question for {company}',
  email_lane1_body: `Hi {first_name},

I'm reaching out because we work with companies like {company} and I think we may be able to help.

In short, we help teams spend less time on the work that keeps coming back, so they can focus on the work that grows the business. If that's on your list this year, I'd be glad to share what's worked for others.

Would a 20-minute call be worth it? Here's my calendar if that's easier: {bookings_link}. If the timing's off, no worries.

${SIGNOFF}
{address}
${OPT_OUT_LINE}`,
  email_lane2_subject: 'A quick question for {company}',
  email_lane2_body: `Hi {first_name},

I'm reaching out because we work with organizations like {company} and I think we may be able to help your team.

If that sounds useful, reply and I'll set up a 30-minute walkthrough. Here's my calendar if that's easier: {bookings_link}.

${SIGNOFF}
{address}
If this isn't a fit, let me know and I won't follow up.`,
  // Lane 1 follow-ups (lane 2 has its own below). They go out as replies in the intro's thread.
  email_lane1_followup1_body: `Hi {first_name},

Just following up on my note. If it's worth a 20-minute chat, I'm happy to set one up. Here's my calendar if that's easier: {bookings_link}. If the timing's off, no worries at all.

${SIGNOFF}
{address}
${OPT_OUT_LINE}`,
  email_lane1_followup2_body: `Hi {first_name},

One last note from me. If this moves up your list at {company}, I'm glad to talk anytime. My calendar is here: {bookings_link}. Otherwise, I'll leave it there.

${SIGNOFF}
{address}`,
  email_lane2_followup1_body: `Hi {first_name},

Following up on my note. If a 20-minute call is easier, here's my calendar: {bookings_link}.

${SIGNOFF}
{address}
${OPT_OUT_LINE}`,
  email_lane2_followup2_body: `Hi {first_name},

I'll stop here so I'm not crowding your inbox. If this becomes a priority at {company}, reply anytime and we'll pick it up from there.

${SIGNOFF}
{address}`,
  bookings_url: '',
};

// Fills {first_name}, {company}, {address}, and {bookings_link}. Also accepts {First name}, {Company}, and {Bookings link}.
// With no Bookings link saved yet, the sentence that mentions it is left out rather than sent with a placeholder.
function fillTemplate(str, { name, company, address, bookings }) {
  let t = String(str || '');
  if (!bookings) t = t.replace(/[^.!?\n]*\{bookings[ _]?link\}[^.!?\n]*[.!?]?/gi, '').replace(/[ \t]+\n/g, '\n');
  return t
    .replace(/\{first[ _]?name\}/gi, String(name || '').trim().split(/\s+/)[0] || 'there')
    .replace(/\{company\}/gi, company || 'your team')
    .replace(/\{bookings[ _]?link\}/gi, bookings || '')
    .replace(/\{address\}\n?/gi, address ? address.replace(/\r?\n/g, ', ') + '\n' : '');
}

const pick = (b, keys) => Object.fromEntries(keys.filter((k) => k in b).map((k) => [k, b[k]]));
async function emailTemplates(env) {
  const st = await getSettings(env);
  return { ...pick(st, TEMPLATE_KEYS), address: st.address };
}
const addBusinessDays = (iso, n) => { let d = iso; while (n > 0) { d = addDays(d, 1); if (!isWeekend(d)) n--; } return d;
}

// ---------- Outlook: send from the signed-in person's own Microsoft 365 mailbox ----------
// Uses an Entra app registration (MS_CLIENT_ID, MS_TENANT_ID vars; MS_CLIENT_SECRET secret).
// Each person connects their own mailbox; the refresh token is kept in KV under outlook:<user id>.

// Mail.ReadWrite lets the CRM send intros as tracked messages, reply in the same thread for follow-ups, and spot replies.
const MS_SCOPES = 'offline_access openid email User.Read Mail.Send Mail.ReadWrite';
const MS_SCOPES_V1 = 'offline_access openid email User.Read Mail.Send'; // what connections made before Dec 4, 2026 consented to
const canTrack = (rec) => /\bMail\.ReadWrite\b/i.test(rec?.scope || '');
const msBase = (env) => `https://login.microsoftonline.com/${env.MS_TENANT_ID || 'organizations'}/oauth2/v2.0`;
const outlookReady = (env) => !!(env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.FILES);

async function outlookRoutes(env, me, request, url, action) {
  const m = request.method;
  const key = 'outlook:' + me.id;
  if (!action && m === 'GET') {
    const rec = env.FILES ? await env.FILES.get(key, 'json') : null;
    return json({ configured: outlookReady(env), connected: !!rec, email: rec?.email || null, tracking: canTrack(rec),
      digest: rec ? !(await env.DB.prepare('SELECT 1 FROM settings WHERE key = ?').bind('digest_off:' + me.id).first()) : false });
  }
  if (!action && m === 'DELETE') { await env.FILES.delete(key); return json({ ok: true }); }
  if (!outlookReady(env)) fail(503, 'Outlook sending isn’t set up yet. The Microsoft app details are missing.');
  if (action === 'signature') {
    if (m === 'GET') return json({ html: await signatureFor(env, me) });
    if (m === 'PUT') {
      const html = String((await body(request)).html ?? '').trim().slice(0, 20000);
      await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind('signature_html:' + me.id, html).run();
      return json({ html });
    }
  }
  if (action === 'digest' && m === 'PUT') {
    const on = !!(await body(request)).on;
    if (on) await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind('digest_off:' + me.id).run();
    else await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING").bind('digest_off:' + me.id).run();
    return json({ digest: on });
  }
  if (action === 'digest' && m === 'POST') {
    const rec = await env.FILES.get(key, 'json');
    if (!rec) fail(400, 'Connect your Outlook first.');
    const r = await sendDigest(env, me, rec, { force: true });
    return json({ ok: true, to: rec.email, ...r });
  }
  if (action === 'dns' && m === 'GET') return json(await mailDnsCheck(me.email.split('@')[1]));
  if (action === 'test-templates' && m === 'POST') {
    const rec = await env.FILES.get(key, 'json');
    if (!rec) fail(400, 'Connect your Outlook first.');
    return json({ ok: true, to: rec.email, sent: await sendTemplateTests(env, me) });
  }
  if (action === 'test' && m === 'POST') {
    // Sends a short test message to the connected mailbox itself, and nowhere else.
    const rec = await env.FILES.get(key, 'json');
    if (!rec) fail(400, 'Connect your Outlook first.');
    await sendOutlookMail(env, me, { to: rec.email, subject: `${BRAND.app} test email`,
      body: `This is a test from ${BRAND.app}. If you can read it, intro emails will send from this mailbox.\n\n[signature]` });
    return json({ ok: true, to: rec.email });
  }
  const redirect = url.origin + '/api/outlook/callback';
  if (action === 'connect' && m === 'GET') {
    const state = crypto.randomUUID();
    await env.FILES.put('oauthstate:' + state, String(me.id), { expirationTtl: 600 });
    const q = new URLSearchParams({ client_id: env.MS_CLIENT_ID, response_type: 'code', redirect_uri: redirect, response_mode: 'query',
      scope: MS_SCOPES, state, prompt: 'select_account', login_hint: me.email });
    return Response.redirect(`${msBase(env)}/authorize?${q}`, 302);
  }
  if (action === 'callback' && m === 'GET') {
    const back = (msg) => Response.redirect(`${url.origin}/?outlook=${encodeURIComponent(msg)}#/me`, 302);
    const state = url.searchParams.get('state') || '';
    const owner = await env.FILES.get('oauthstate:' + state);
    if (!owner || Number(owner) !== me.id) return back('That sign-in link expired. Try Connect Outlook again.');
    await env.FILES.delete('oauthstate:' + state);
    if (url.searchParams.get('error')) return back(url.searchParams.get('error_description')?.split('\n')[0] || 'Microsoft didn’t allow the connection.');
    const tok = await msToken(env, { grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirect });
    const who = await fetch('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName', { headers: { authorization: 'Bearer ' + tok.access_token } }).then((r) => r.json());
    const email = (who.mail || who.userPrincipalName || '').toLowerCase();
    await env.FILES.put(key, JSON.stringify({ email, refresh_token: tok.refresh_token, access_token: tok.access_token, scope: tok.scope || '',
      requested: MS_SCOPES, exp: Date.now() + (tok.expires_in - 120) * 1000 }));
    return back('connected');
  }
  fail(404, 'Not found');
}

async function msToken(env, params) {
  const r = await fetch(`${msBase(env)}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.MS_CLIENT_ID, client_secret: env.MS_CLIENT_SECRET, scope: MS_SCOPES, ...params }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) fail(502, 'Microsoft sign-in failed: ' + (d.error_description || d.error || r.status).toString().split('\n')[0]);
  return d;
}

async function outlookAccessToken(env, me) {
  const key = 'outlook:' + me.id;
  const rec = await env.FILES.get(key, 'json');
  if (!rec) fail(400, 'Connect your Outlook on My profile first.');
  if (rec.access_token && rec.exp > Date.now()) return rec;
  let tok;
  // Refresh with the scopes this connection was granted, so older connections keep working until they reconnect.
  try { tok = await msToken(env, { grant_type: 'refresh_token', refresh_token: rec.refresh_token, scope: rec.requested || MS_SCOPES_V1 }); }
  catch (e) { await env.FILES.delete(key); fail(400, 'Your Outlook connection expired. Connect it again on My profile.'); }
  const next = { ...rec, access_token: tok.access_token, refresh_token: tok.refresh_token || rec.refresh_token, scope: tok.scope || rec.scope || '',
    exp: Date.now() + (tok.expires_in - 120) * 1000 };
  await env.FILES.put(key, JSON.stringify(next));
  return next;
}

async function signatureFor(env, me) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('signature_html:' + me.id).first();
  return row?.value || '';
}

// Plain text in, simple HTML out, with the signature dropped in where "[signature]" sits (or at the end).
function emailHtml(text, signature) {
  const escH = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const parts = text.split(/^\[signature\][ \t]*$/m);
  // Web addresses become links (a trailing period or comma stays outside the link).
  const linkify = (h) => h.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}" style="color:${SITE.brand_color}">${u.length > 60 ? u.replace(/^https?:\/\//, '').split(/[/?]/)[0] : u}</a>`);
  const block = (t, style = '') => escH(t.trim()) ? `<div style="${style}">${linkify(escH(t.replace(/^\n+|\n+$/g, ''))).replace(/\n/g, '<br>')}</div>` : '';
  const sig = signature ? `<div style="margin:12px 0">${signature}</div>` : '';
  const inner = parts.length > 1 ? block(parts[0]) + sig + block(parts.slice(1).join('\n'), 'font-size:12px;color:#55625B') : block(text) + sig;
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#18231F">${inner}</div>`;
}

// Plain sendMail: nothing to track afterward. `html` skips the text-to-HTML step (used for the morning summary).
async function sendOutlookMail(env, me, { to, subject, body, html, replyTo }) {
  if (!outlookReady(env)) fail(503, 'Outlook sending isn’t set up yet.');
  const rec = await outlookAccessToken(env, me);
  const content = html || emailHtml(body, await signatureFor(env, me));
  const message = { subject, body: { contentType: 'HTML', content }, toRecipients: [{ emailAddress: { address: to } }] };
  if (replyTo) message.replyTo = [{ emailAddress: { address: replyTo } }];
  const r = await graph(rec, '/me/sendMail', { method: 'POST', body: { message, saveToSentItems: true } });
  if (r.status !== 202) fail(502, 'Outlook didn’t send it: ' + await graphError(r));
  return rec.email;
}

async function graph(rec, path, { method = 'GET', body } = {}) {
  return fetch(path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path, {
    method,
    // Immutable ids stay the same when a message moves from Drafts to Sent Items.
    headers: { authorization: 'Bearer ' + rec.access_token, 'content-type': 'application/json', prefer: 'IdType="ImmutableId"' },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function graphError(r) { const d = await r.json().catch(() => ({})); return d.error?.message || String(r.status); }
async function graphJson(rec, path, opts) {
  const r = await graph(rec, path, opts);
  if (!r.ok) throw new Error(`Outlook said: ${await graphError(r)}`);
  return r.status === 202 || r.status === 204 ? {} : r.json();
}

// Sends a new email and, when the connection allows it, remembers its id and thread so replies can be matched.
async function sendTracked(env, me, { to, subject, body }) {
  if (!outlookReady(env)) fail(503, 'Outlook sending isn’t set up yet.');
  const rec = await outlookAccessToken(env, me);
  if (!canTrack(rec)) return { from: await sendOutlookMail(env, me, { to, subject, body }), message_id: null, conversation_id: null };
  const content = emailHtml(body, await signatureFor(env, me));
  let draft;
  try {
    draft = await graphJson(rec, '/me/messages', { method: 'POST', body: { subject, body: { contentType: 'HTML', content }, toRecipients: [{ emailAddress: { address: to } }] } });
    await graphJson(rec, `/me/messages/${encodeURIComponent(draft.id)}/send`, { method: 'POST' });
  } catch (e) {
    if (draft?.id) await graph(rec, `/me/messages/${encodeURIComponent(draft.id)}`, { method: 'DELETE' }).catch(() => {});
    fail(502, 'Outlook didn’t send it. ' + e.message);
  }
  return { from: rec.email, message_id: draft.id, conversation_id: draft.conversationId || null };
}

// A follow-up goes out as a reply to the intro, so it lands in the same thread with the earlier note quoted below.
async function sendFollowUp(env, user, o, text) {
  const rec = await outlookAccessToken(env, user);
  const content = emailHtml(text, await signatureFor(env, user));
  if (canTrack(rec) && o.message_id) {
    let draft;
    try {
      draft = await graphJson(rec, `/me/messages/${encodeURIComponent(o.message_id)}/createReply`, { method: 'POST', body: {} });
      const quoted = draft.body?.content || '';
      const merged = /<body[^>]*>/i.test(quoted) ? quoted.replace(/<body[^>]*>/i, (t) => t + content) : content + quoted;
      await graphJson(rec, `/me/messages/${encodeURIComponent(draft.id)}`, { method: 'PATCH',
        body: { toRecipients: [{ emailAddress: { address: o.to_email } }], body: { contentType: 'HTML', content: merged } } });
      await graphJson(rec, `/me/messages/${encodeURIComponent(draft.id)}/send`, { method: 'POST' });
      return rec.email;
    } catch (e) {
      // The intro may have been deleted from Sent Items. Fall back to a fresh "Re:" email.
      if (draft?.id) await graph(rec, `/me/messages/${encodeURIComponent(draft.id)}`, { method: 'DELETE' }).catch(() => {});
      console.error('follow-up reply failed', o.id, e.message);
    }
  }
  return sendOutlookMail(env, user, { to: o.to_email, subject: /^re:/i.test(o.subject) ? o.subject : 'Re: ' + o.subject, body: text });
}

// An intro email went out (from Outlook): note it on the lead, move New to Contacted, and set a follow-up.
async function logOutreach(env, me, b) {
  const c = await env.DB.prepare('SELECT * FROM contacts WHERE id = ?').bind(Number(b.contact_id)).first();
  if (!c) fail(404, 'Contact not found.');
  if (c.do_not_contact) fail(400, `${c.name} is marked do not contact${c.dnc_reason ? ` (${c.dnc_reason})` : ''}. Edit the contact to change that.`);
  await visibleAccount(env, me, c.account_id);
  let lead;
  if (b.lead_id) lead = await visibleLead(env, me, Number(b.lead_id));
  else {
    const s = scope(me);
    lead = await env.DB.prepare(`SELECT l.* FROM leads l WHERE l.account_id = ?3 AND l.stage NOT IN ('Won','Lost') AND ${LEAD_SCOPE}
      ORDER BY l.updated_at DESC LIMIT 1`).bind(...s, c.account_id).first();
  }
  if (!lead) fail(400, 'There’s no open lead on this account to log the email on.');
  const subject = clean(b.subject, 200) || '(no subject)';
  let sent = null;
  const followups = b.followups === undefined ? 1 : (String(b.followups) === '1' || b.followups === true ? 1 : 0);
  if (b.send) {
    const to = clean(b.to, 300);
    const text = clean(b.body, 20000);
    if (!to || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) fail(400, 'The To address doesn’t look right.');
    if (!text) fail(400, 'Write the message first.');
    sent = await sendTracked(env, me, { to, subject, body: text });
    c.email = to;
  }
  const next = addBusinessDays(localToday(), FOLLOWUP1_BDAYS);
  const plan = sent && followups ? ` Follow-ups go out ${fmtDay(next)} and ${fmtDay(addBusinessDays(next, FOLLOWUP2_BDAYS))} if there's no reply.` : '';
  const stmts = [env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, ?, 'Email', ?)")
    .bind(lead.id, me.id, `${sent ? `Sent from ${sent.from}` : 'Opened in Outlook'}: intro email to ${c.name}${c.email ? ` (${c.email})` : ''}, "${subject}".${plan}`)];
  if (lead.stage === 'New') {
    stmts.push(env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, ?, 'Stage', 'Moved from New to Contacted')").bind(lead.id, me.id));
  }
  stmts.push(env.DB.prepare(`UPDATE leads SET stage = CASE WHEN stage = 'New' THEN 'Contacted' ELSE stage END,
      contact_id = COALESCE(contact_id, ?), next_step = CASE WHEN next_date IS NULL OR next_date < ? THEN ? ELSE next_step END,
      next_date = CASE WHEN next_date IS NULL OR next_date < ? THEN ? ELSE next_date END, updated_at = datetime('now') WHERE id = ?`)
    .bind(c.id, next, sent && followups ? `Follow-up email to ${c.name} goes out if no reply` : `Follow up with ${c.name} if no reply`, next, next, lead.id));
  if (sent) {
    // One open sequence per person: a fresh intro replaces any earlier one.
    stmts.push(env.DB.prepare(`UPDATE outreach SET stopped_at = datetime('now'), stop_reason = 'New intro sent', next_date = NULL
      WHERE contact_id = ? AND replied_at IS NULL AND stopped_at IS NULL`).bind(c.id));
    stmts.push(env.DB.prepare(`INSERT INTO outreach (lead_id, contact_id, user_id, to_email, subject, followups, next_date, message_id, conversation_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).bind(lead.id, c.id, me.id, c.email, subject, followups, followups ? next : null, sent.message_id, sent.conversation_id));
  }
  await env.DB.batch(stmts);
  return { ok: true, sent: !!sent, from: sent?.from || null, tracked: !!sent?.conversation_id, followups: !!(sent && followups), lead_id: lead.id, next_date: next };
}

async function stopOutreach(env, me, id) {
  const o = await env.DB.prepare('SELECT * FROM outreach WHERE id = ?').bind(id).first();
  if (!o) fail(404, 'Not found.');
  await visibleLead(env, me, o.lead_id);
  if (o.replied_at || o.stopped_at || !o.next_date) return { ok: true };
  const c = await env.DB.prepare('SELECT name FROM contacts WHERE id = ?').bind(o.contact_id).first();
  await env.DB.batch([
    env.DB.prepare(`UPDATE outreach SET stopped_at = datetime('now'), stop_reason = ?, next_date = NULL WHERE id = ?`).bind(`Stopped by ${me.name}`, id),
    env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, ?, 'Note', ?)").bind(o.lead_id, me.id, `Stopped follow-up emails to ${c?.name || o.to_email}.`),
  ]);
  return { ok: true };
}

const OUTCOMES = ['Positive', 'Not now', 'Not interested'];
async function outreachResult(env, me, id, b) {
  const o = await env.DB.prepare('SELECT * FROM outreach WHERE id = ?').bind(id).first();
  if (!o) fail(404, 'Not found.');
  await visibleLead(env, me, o.lead_id);
  const outcome = 'outcome' in b ? (b.outcome ? (OUTCOMES.includes(b.outcome) ? b.outcome : fail(400, 'Pick Positive, Not now, or Not interested.')) : null) : o.outcome;
  const booked = 'booked' in b ? (b.booked ? (o.booked_at || new Date().toISOString().slice(0, 19).replace('T', ' ')) : null) : o.booked_at;
  // A positive reply or a booked call counts as a reply, and either one ends the follow-ups.
  const replied = o.replied_at || ((outcome || booked) ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null);
  await env.DB.prepare('UPDATE outreach SET outcome = ?, booked_at = ?, replied_at = ?, next_date = CASE WHEN ? IS NOT NULL THEN NULL ELSE next_date END WHERE id = ?')
    .bind(outcome, booked, replied, replied, id).run();
  return { ok: true };
}

// Results for the Pipeline page: how many intros went out, and how many got replies, good replies, and calls.
async function outreachStats(env, me) {
  const q = (since) => env.DB.prepare(`SELECT COUNT(*) sequences, COALESCE(SUM(o.step),0) emails,
      SUM(o.replied_at IS NOT NULL) replies, SUM(o.outcome = 'Positive') positive, SUM(o.booked_at IS NOT NULL) booked,
      SUM(o.stop_reason = 'Bounced') bounced, SUM(c.do_not_contact = 1) opted_out
      FROM outreach o JOIN leads l ON l.id = o.lead_id JOIN contacts c ON c.id = o.contact_id
      WHERE ${LEAD_SCOPE} AND o.sent_at >= ?3`).bind(...scope(me), since).first();
  const d30 = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 19).replace('T', ' ');
  const [all, last30] = await Promise.all([q('2000-01-01'), q(d30)]);
  return { all, last30 };
}

async function stopContactOutreach(env, contactId, reason) {
  await env.DB.prepare(`UPDATE outreach SET stopped_at = datetime('now'), stop_reason = ?, next_date = NULL
    WHERE contact_id = ? AND replied_at IS NULL AND stopped_at IS NULL`).bind(reason, contactId).run();
}

async function getSettings(env) {
  const rows = (await env.DB.prepare('SELECT key, value FROM settings').all()).results;
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) if (r.key in SETTING_KEYS) out[r.key] = r.value ?? '';
  if (!out.business_name) out.business_name = BRAND.company;
  if (!out.lane_1) out.lane_1 = SETTING_DEFAULTS.lane_1;
  if (!out.lane_2) out.lane_2 = SETTING_DEFAULTS.lane_2;
  if (!HEX.test(out.brand_color)) out.brand_color = DEFAULT_BRAND_COLOR;
  if (!HEX.test(out.accent_color)) out.accent_color = DEFAULT_ACCENT_COLOR;
  return out;
}

async function saveSettings(env, b) {
  const stmts = [];
  if (b.bookings_url && !/^https:\/\/\S+$/i.test(String(b.bookings_url).trim())) fail(400, 'The Bookings link should start with https://');
  for (const k of ['brand_color', 'accent_color']) if (k in b && !HEX.test(String(b[k]).trim())) fail(400, 'Colors should look like #243B53.');
  delete b.logo_version; // only the logo upload sets this
  // Renaming a lane moves its accounts along with it.
  const old = await getSettings(env);
  for (const k of ['lane_1', 'lane_2']) {
    if (!(k in b)) continue;
    const v = String(b[k] ?? '').trim().slice(0, SETTING_KEYS[k]);
    if (!v) fail(400, 'Each lane needs a name.');
    b[k] = v;
  }
  if ((b.lane_1 ?? old.lane_1).toLowerCase() === (b.lane_2 ?? old.lane_2).toLowerCase()) fail(400, 'The two lanes need different names.');
  for (const k of ['lane_1', 'lane_2']) {
    if (k in b && b[k] !== old[k]) stmts.push(env.DB.prepare('UPDATE accounts SET segment = ? WHERE segment = ?').bind(b[k], old[k]));
  }
  for (const [k, max] of Object.entries(SETTING_KEYS)) {
    if (!(k in b)) continue;
    stmts.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(k, String(b[k] ?? '').trim().slice(0, max)));
  }
  if (stmts.length) await env.DB.batch(stmts);
  await loadSite(env);
  return getSettings(env);
}

// The logo, shown in the header and on invoices. Anyone signed in can see it; admins upload or remove it.
async function brandLogo(env, me, request) {
  const m = request.method;
  if (m === 'GET') {
    const { value, metadata } = await env.FILES.getWithMetadata('brand:logo', 'arrayBuffer');
    if (!value) fail(404, 'No logo yet.');
    return new Response(value, { headers: { 'content-type': metadata?.type || 'image/png', 'cache-control': 'private, max-age=31536000, immutable' } });
  }
  requireAdmin(me);
  if (m === 'DELETE') {
    await env.FILES.delete('brand:logo');
    await env.DB.prepare("DELETE FROM settings WHERE key = 'logo_version'").run();
    return json({ ok: true });
  }
  if (m === 'POST' || m === 'PUT') {
    const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg'].includes(type)) fail(400, 'The logo should be a PNG or JPG file.');
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength) fail(400, 'That file is empty.');
    if (bytes.byteLength > MAX_LOGO) fail(400, 'The logo should be under 1 MB.');
    const version = String(Date.now());
    await env.FILES.put('brand:logo', bytes, { metadata: { type } });
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('logo_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(version).run();
    return json({ ok: true, logo: '/api/brand/logo?v=' + version });
  }
  fail(405, 'Not allowed');
}

async function invoiceForPdf(env, id) {
  const inv = await env.DB.prepare(`SELECT ${INVOICE_LIST} FROM invoices i JOIN contracts k ON k.id = i.contract_id JOIN accounts a ON a.id = k.account_id
    WHERE i.id = ?`).bind(id).first();
  if (!inv) fail(404, 'Invoice not found.');
  const k = await env.DB.prepare('SELECT * FROM contracts WHERE id = ?').bind(inv.contract_id).first();
  return { invoice: invoiceStatus(inv), contract: k, settings: await getSettings(env) };
}

// ---------- payment calendar ----------
// Everything with a date that needs attention: invoices to send, payments due in, retainers to bill, commissions to pay out.

async function calendar(env, from, to) {
  const today = new Date().toISOString().slice(0, 10);
  from = date(from) || today.slice(0, 8) + '01';
  to = date(to) || addMonths(from, 3);
  if (to < from) fail(400, 'The end date is before the start date.');
  const events = [];
  const add = (e) => { if (e.date >= from && e.date <= to) events.push(e); };
  const [invs, miles, contracts, comms] = await Promise.all([
    env.DB.prepare(`SELECT ${INVOICE_LIST} FROM invoices i JOIN contracts k ON k.id = i.contract_id JOIN accounts a ON a.id = k.account_id
      WHERE i.void = 0`).all(),
    env.DB.prepare(MILESTONE_LIST + " WHERE (m.invoice_id IS NULL OR i.void = 1) AND k.status NOT IN ('Cancelled','Complete')").all(),
    env.DB.prepare(`SELECT k.*, a.name account FROM contracts k JOIN accounts a ON a.id = k.account_id
      WHERE k.kind = 'Fractional' AND k.monthly AND k.status IN ('Signed','Active')`).all(),
    env.DB.prepare(`SELECT c.user_id, u.name, c.earned_date, c.amount FROM commissions c JOIN users u ON u.id = c.user_id WHERE c.paid_date IS NULL`).all(),
  ]);
  // Money coming in: open invoice balances on their due date.
  for (const raw of invs.results) {
    const i = invoiceStatus(raw);
    if (!i.balance) continue;
    const due = i.due_date || i.issue_date;
    const e = { type: 'due', title: `${i.account} owes ${i.number}`, amount: i.balance, contract_id: i.contract_id, invoice_id: i.id,
      late: due < today, due };
    add({ ...e, date: due });
    if (due < from) add({ ...e, date: today }); // late from before this range: keep it in view today
  }
  // Invoices to send: milestones on their bill-on date (undated or late ones on today).
  for (const ms of miles.results) {
    const d = !ms.due_date || ms.due_date < today ? today : ms.due_date;
    add({ type: 'bill', title: `Invoice ${ms.account}: ${ms.title}`, amount: ms.amount, contract_id: ms.contract_id, milestone_id: ms.id,
      late: !!ms.due_date && ms.due_date < today, date: d });
  }
  // Fractional retainers: bill each month on the start date's day, unless that month already has an invoice.
  const billedMonths = new Set(invs.results.map((i) => i.contract_id + '|' + i.issue_date.slice(0, 7)));
  for (const k of contracts.results) {
    const start = k.start_date || k.signed_date;
    if (!start) continue;
    const day = Math.min(Number(start.slice(8, 10)), 28);
    for (let ym = start.slice(0, 7); ym <= to.slice(0, 7); ym = addMonths(ym + '-01', 1).slice(0, 7)) {
      if (k.end_date && ym > k.end_date.slice(0, 7)) break;
      if (ym < from.slice(0, 7) || billedMonths.has(k.id + '|' + ym)) continue;
      const d = `${ym}-${String(day).padStart(2, '0')}`;
      add({ type: 'bill', title: `Invoice ${k.account}: ${k.title}, ${monthName(ym)}`, amount: k.monthly, contract_id: k.id, late: d < today,
        date: d < today ? today : d, retainer: true });
    }
  }
  // Commissions: paid by the 15th of the month after the client pays.
  const payouts = {};
  for (const c of comms.results) {
    const d = addMonths(c.earned_date.slice(0, 8) + '01', 1).slice(0, 8) + '15';
    const key = c.user_id + '|' + d;
    payouts[key] ||= { type: 'commission', title: `Pay ${c.name} commission`, amount: 0, user_id: c.user_id, date: d < today ? today : d, late: d < today };
    payouts[key].amount += c.amount;
  }
  Object.values(payouts).forEach(add);
  const order = { due: 0, bill: 1, commission: 2 };
  events.sort((a, b) => a.date.localeCompare(b.date) || order[a.type] - order[b.type]);
  return { from, to, today, events };
}

const monthName = (ym) => new Date(ym + '-15T12:00:00Z').toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

// ---------- billing milestones ----------

const MILESTONE_LIST = `SELECT m.*, i.number invoice_number, i.void invoice_void, k.title contract, k.account_id, a.name account
  FROM milestones m JOIN contracts k ON k.id = m.contract_id JOIN accounts a ON a.id = k.account_id LEFT JOIN invoices i ON i.id = m.invoice_id`;

function milestoneStatus(m) {
  const today = new Date().toISOString().slice(0, 10);
  const billed = m.invoice_id && !m.invoice_void;
  return { ...m, status: billed ? 'Invoiced' : m.due_date && m.due_date < today ? 'Ready to bill' : 'Planned' };
}

async function saveMilestone(env, id, b) {
  const existing = id ? await env.DB.prepare('SELECT * FROM milestones WHERE id = ?').bind(id).first() : null;
  if (id && !existing) fail(404, 'Milestone not found.');
  const contractId = existing ? existing.contract_id : Number(b.contract_id);
  if (!existing && !(await env.DB.prepare('SELECT id FROM contracts WHERE id = ?').bind(contractId).first())) fail(404, 'Contract not found.');
  const f = {
    title: 'title' in b ? clean(b.title, 200) : existing?.title,
    due_date: 'due_date' in b ? date(b.due_date) : existing?.due_date ?? null,
    amount: 'amount' in b ? money(b.amount) : existing?.amount,
  };
  if (!f.title) fail(400, 'Name the milestone.');
  if (!f.amount) fail(400, 'Enter the milestone amount.');
  return id
    ? env.DB.prepare('UPDATE milestones SET title=?, due_date=?, amount=? WHERE id=? RETURNING *').bind(f.title, f.due_date, f.amount, id).first()
    : env.DB.prepare('INSERT INTO milestones (contract_id, title, due_date, amount) VALUES (?,?,?,?) RETURNING *')
      .bind(contractId, f.title, f.due_date, f.amount).first();
}

async function deleteMilestone(env, id) {
  await env.DB.prepare('DELETE FROM milestones WHERE id = ?').bind(id).run();
  return { ok: true };
}

// Record the invoice for a milestone and link the two.
async function invoiceMilestone(env, me, id, b) {
  const m = await env.DB.prepare('SELECT m.*, i.void invoice_void FROM milestones m LEFT JOIN invoices i ON i.id = m.invoice_id WHERE m.id = ?').bind(id).first();
  if (!m) fail(404, 'Milestone not found.');
  if (m.invoice_id && !m.invoice_void) fail(400, 'This milestone is already invoiced.');
  const inv = await saveInvoice(env, me, null, {
    contract_id: m.contract_id, number: b.number, issue_date: b.issue_date, due_date: b.due_date,
    amount: b.amount ?? m.amount, notes: b.notes, description: b.description ?? m.title,
  });
  await env.DB.prepare('UPDATE milestones SET invoice_id = ? WHERE id = ?').bind(inv.id, id).run();
  return inv;
}

const addMonths = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };

async function addPayment(env, me, b) {
  const inv = await env.DB.prepare('SELECT * FROM invoices WHERE id = ?').bind(Number(b.invoice_id)).first();
  if (!inv) fail(400, 'Pick an invoice.');
  if (inv.void) fail(400, 'That invoice is void.');
  const amount = money(b.amount);
  if (!amount) fail(400, 'Enter the amount received.');
  const paidDate = date(b.paid_date);
  if (!paidDate) fail(400, 'Enter the date it was received.');
  const k = await env.DB.prepare('SELECT * FROM contracts WHERE id = ?').bind(inv.contract_id).first();
  const pay = await env.DB.prepare('INSERT INTO payments (invoice_id, paid_date, amount, method, notes, created_by) VALUES (?,?,?,?,?,?) RETURNING *')
    .bind(inv.id, paidDate, amount, clean(b.method, 60), clean(b.notes, 2000), me.id).first();
  // Commission for each person with credit on the contract, if the payment falls inside their window.
  const credits = (await env.DB.prepare('SELECT * FROM contract_credits WHERE contract_id = ?').bind(k.id).all()).results;
  const first = await env.DB.prepare('SELECT MIN(p.paid_date) d FROM payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.contract_id = ?').bind(k.id).first();
  const windowStart = k.start_date || k.signed_date || first.d || paidDate;
  const stmts = [];
  for (const c of credits) {
    if (c.months && paidDate >= addMonths(windowStart, c.months)) continue;
    const amt = Math.round((amount * c.rate) / 100);
    if (!amt) continue;
    stmts.push(env.DB.prepare(
      "INSERT INTO commissions (user_id, payment_id, credit_id, contract_id, kind, earned_date, base, rate, amount) VALUES (?,?,?,?, 'Commission', ?,?,?,?)"
    ).bind(c.user_id, pay.id, c.id, k.id, paidDate, amount, c.rate, amt));
  }
  if (stmts.length) await env.DB.batch(stmts);
  if (k.status === 'Signed') await env.DB.prepare("UPDATE contracts SET status = 'Active', updated_at = datetime('now') WHERE id = ?").bind(k.id).run();
  return pay;
}

async function deletePayment(env, id) {
  const paid = await env.DB.prepare('SELECT COUNT(*) n FROM commissions WHERE payment_id = ? AND paid_date IS NOT NULL').bind(id).first();
  if (paid.n) fail(400, 'Commission on this payment was already paid out. Mark it unpaid first.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM commissions WHERE payment_id = ?').bind(id),
    env.DB.prepare('DELETE FROM payments WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

const COMMISSION_LIST = `c.*, u.name, k.title contract, a.name account, cr.role credit_role
  FROM commissions c JOIN users u ON u.id = c.user_id LEFT JOIN contracts k ON k.id = c.contract_id
  LEFT JOIN accounts a ON a.id = k.account_id LEFT JOIN contract_credits cr ON cr.id = c.credit_id`;

async function listCommissions(env, me) {
  const r = me.isAdmin
    ? await env.DB.prepare(`SELECT ${COMMISSION_LIST} ORDER BY c.earned_date DESC, c.id DESC`).all()
    : await env.DB.prepare(`SELECT ${COMMISSION_LIST} WHERE c.user_id = ? ORDER BY c.earned_date DESC, c.id DESC`).bind(me.id).all();
  return r.results;
}

async function addBonus(env, b) {
  const userId = Number(b.user_id);
  if (!(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first())) fail(400, 'Pick a person.');
  const amount = Math.round(Number(String(b.amount ?? '').replace(/[$,\s]/g, '')));
  if (!Number.isFinite(amount) || !amount) fail(400, 'Enter an amount (negative for a clawback).');
  const kind = b.kind === 'Adjustment' ? 'Adjustment' : 'Bonus';
  return env.DB.prepare('INSERT INTO commissions (user_id, kind, earned_date, amount, note, contract_id) VALUES (?,?,?,?,?,?) RETURNING *')
    .bind(userId, kind, date(b.earned_date) || new Date().toISOString().slice(0, 10), amount, clean(b.note, 500), b.contract_id ? Number(b.contract_id) : null).first();
}

async function payCommissions(env, b) {
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger);
  if (!ids.length) fail(400, 'Pick at least one commission.');
  const paid = b.paid_date === null ? null : date(b.paid_date) || new Date().toISOString().slice(0, 10);
  await env.DB.batch(ids.map((i) => env.DB.prepare('UPDATE commissions SET paid_date = ? WHERE id = ?').bind(paid, i)));
  return { ok: true, paid_date: paid };
}

async function deleteBonus(env, id) {
  const c = await env.DB.prepare('SELECT * FROM commissions WHERE id = ?').bind(id).first();
  if (!c) fail(404, 'Not found.');
  if (c.payment_id) fail(400, 'Commissions from payments go away when the payment is removed.');
  if (c.paid_date) fail(400, 'This was already paid out. Mark it unpaid first.');
  await env.DB.prepare('DELETE FROM commissions WHERE id = ?').bind(id).run();
  return { ok: true };
}

const quarterOf = (iso) => `${iso.slice(0, 4)} Q${Math.floor((Number(iso.slice(5, 7)) - 1) / 3) + 1}`;
const quarterEnd = (q) => { const [y, n] = [q.slice(0, 4), Number(q.slice(-1))]; return `${y}-${String(n * 3).padStart(2, '0')}-${n === 1 || n === 4 ? 31 : 30}`; };

async function moneyOverview(env) {
  const soon = addMonths(new Date().toISOString().slice(0, 10), 2);
  const [contracts, invoices, payments, commissions, users, milestones] = await Promise.all([
    env.DB.prepare(`SELECT ${CONTRACT_LIST} FROM contracts k ORDER BY CASE k.status WHEN 'Active' THEN 0 WHEN 'Signed' THEN 1 WHEN 'Draft' THEN 2 ELSE 3 END, k.signed_date DESC, k.id DESC`).all(),
    env.DB.prepare(`SELECT ${INVOICE_LIST} FROM invoices i JOIN contracts k ON k.id = i.contract_id JOIN accounts a ON a.id = k.account_id ORDER BY i.issue_date DESC, i.id DESC`).all(),
    env.DB.prepare(`SELECT p.*, i.number invoice, k.title contract, a.name account FROM payments p JOIN invoices i ON i.id = p.invoice_id
      JOIN contracts k ON k.id = i.contract_id JOIN accounts a ON a.id = k.account_id ORDER BY p.paid_date DESC, p.id DESC LIMIT 100`).all(),
    env.DB.prepare(`SELECT ${COMMISSION_LIST} ORDER BY c.earned_date DESC, c.id DESC`).all(),
    env.DB.prepare('SELECT id, name, role, active FROM users ORDER BY active DESC, name').all(),
    env.DB.prepare(MILESTONE_LIST + ` WHERE (m.invoice_id IS NULL OR i.void = 1) AND k.status NOT IN ('Cancelled','Complete')
      AND (m.due_date IS NULL OR m.due_date <= ?) ORDER BY m.due_date IS NULL, m.due_date, m.id`).bind(soon).all(),
  ]);
  // Quarterly check for the 18% rate: full-cycle project fees collected above $30K in a quarter.
  const tiers = {};
  for (const c of commissions.results) {
    if (c.kind !== 'Commission' || c.credit_role !== 'Full cycle') continue;
    const kind = contracts.results.find((k) => k.id === c.contract_id)?.kind;
    if (kind === 'Fractional') continue;
    const key = c.user_id + '|' + quarterOf(c.earned_date);
    tiers[key] ||= { user_id: c.user_id, name: c.name, quarter: quarterOf(c.earned_date), base: 0, recorded: 0 };
    tiers[key].base += c.base || 0;
  }
  for (const c of commissions.results) {
    if (c.kind === 'Bonus' && /18%/.test(c.note || '')) {
      const key = c.user_id + '|' + quarterOf(c.earned_date);
      if (tiers[key]) tiers[key].recorded += c.amount;
    }
  }
  const tierChecks = Object.values(tiers).filter((t) => t.base > TIER_THRESHOLD).map((t) => ({
    ...t, extra: Math.round(((t.base - TIER_THRESHOLD) * TIER_EXTRA) / 100), end: quarterEnd(t.quarter),
  }));
  return { contracts: contracts.results, invoices: invoices.results.map(invoiceStatus), payments: payments.results,
    commissions: commissions.results, users: users.results, tierChecks, tierThreshold: TIER_THRESHOLD, tierExtra: TIER_EXTRA,
    milestones: milestones.results.map(milestoneStatus) };
}

// Monthly money totals for one year, plus a forward look. Used by the Money tab and the budget dashboard.
async function financeSummary(env, year) {
  const y = String(year);
  const months = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, retainers: 0, projects: 0, collected: 0, invoiced: 0,
    commissionsEarned: 0, commissionsPaid: 0, signed: 0, forecastRetainers: 0, forecastProjects: 0 }));
  const mi = (iso) => Number(iso.slice(5, 7)) - 1;
  const [pays, invs, comms, contracts, leads, miles] = await Promise.all([
    env.DB.prepare(`SELECT p.paid_date d, p.amount, k.kind FROM payments p JOIN invoices i ON i.id = p.invoice_id JOIN contracts k ON k.id = i.contract_id
      WHERE substr(p.paid_date,1,4) = ?`).bind(y).all(),
    env.DB.prepare('SELECT issue_date d, amount FROM invoices WHERE void = 0 AND substr(issue_date,1,4) = ?').bind(y).all(),
    env.DB.prepare('SELECT earned_date, paid_date, amount FROM commissions WHERE substr(earned_date,1,4) = ? OR substr(paid_date,1,4) = ?').bind(y, y).all(),
    env.DB.prepare(`SELECT ${CONTRACT_LIST} FROM contracts k WHERE k.status NOT IN ('Draft','Cancelled')`).all(),
    env.DB.prepare("SELECT stage, value FROM leads WHERE stage NOT IN ('Won','Lost') AND value IS NOT NULL").all(),
    env.DB.prepare(`SELECT m.due_date, m.amount FROM milestones m JOIN contracts k ON k.id = m.contract_id LEFT JOIN invoices i ON i.id = m.invoice_id
      WHERE (m.invoice_id IS NULL OR i.void = 1) AND k.status NOT IN ('Draft','Cancelled','Complete')`).all(),
  ]);
  for (const p of pays.results) {
    const m = months[mi(p.d)];
    m[p.kind === 'Fractional' ? 'retainers' : 'projects'] += p.amount;
    m.collected += p.amount;
  }
  for (const i of invs.results) months[mi(i.d)].invoiced += i.amount;
  for (const c of comms.results) {
    if (c.earned_date?.startsWith(y)) months[mi(c.earned_date)].commissionsEarned += c.amount;
    if (c.paid_date?.startsWith(y)) months[mi(c.paid_date)].commissionsPaid += c.amount;
  }
  const today = new Date().toISOString().slice(0, 10);
  let unbilledProjects = 0;
  for (const k of contracts.results) {
    if (k.signed_date?.startsWith(y)) months[mi(k.signed_date)].signed += k.kind === 'Fractional' ? (k.monthly || 0) * 12 : k.amount || 0;
    if (k.status === 'Complete') continue;
    if (k.kind === 'Fractional' && k.monthly) {
      // Expected retainer income for each future month the contract covers.
      const start = (k.start_date || k.signed_date || today).slice(0, 7);
      const end = k.end_date ? k.end_date.slice(0, 7) : '9999-12';
      for (let i = 0; i < 12; i++) {
        const ym = `${y}-${String(i + 1).padStart(2, '0')}`;
        if (ym >= start && ym <= end && ym >= today.slice(0, 7)) months[i].forecastRetainers += k.monthly;
      }
    } else if (k.amount) {
      unbilledProjects += Math.max(0, k.amount - k.invoiced);
    }
  }
  // Milestones not yet invoiced, by the month you plan to bill them. Late ones count in the current month.
  let milestonesUnbilled = 0;
  for (const ms of miles.results) {
    milestonesUnbilled += ms.amount;
    const when = !ms.due_date || ms.due_date < today ? today : ms.due_date;
    if (when.startsWith(y)) months[mi(when)].forecastProjects += ms.amount;
  }
  const openInv = await env.DB.prepare(
    `SELECT i.amount, i.due_date, (SELECT COALESCE(SUM(amount),0) FROM payments WHERE invoice_id = i.id) paid FROM invoices i WHERE i.void = 0`).all();
  let openInvoices = 0, pastDue = 0;
  for (const i of openInv.results) {
    const bal = Math.max(0, i.amount - i.paid);
    openInvoices += bal;
    if (bal && i.due_date && i.due_date < today) pastDue += bal;
  }
  let pipelineTotal = 0, pipelineWeighted = 0;
  for (const l of leads.results) { pipelineTotal += l.value; pipelineWeighted += l.value * (STAGE_ODDS[l.stage] || 0); }
  const owed = await env.DB.prepare('SELECT COALESCE(SUM(amount),0) n FROM commissions WHERE paid_date IS NULL').first();
  return {
    year, asOf: today, months,
    forecast: { unbilledProjects, milestonesUnbilled, openInvoices, pastDue, pipelineTotal, pipelineWeighted: Math.round(pipelineWeighted), stageOdds: STAGE_ODDS },
    commissionsOwed: owed.n,
  };
}

// ---------- helpers ----------

async function assertUser(env, id) {
  const u = await env.DB.prepare('SELECT id FROM users WHERE id = ? AND active = 1').bind(id).first();
  if (!u) fail(400, 'That person isn’t an active team member.');
}
async function assertContact(env, contactId, accountId) {
  if (!contactId) return;
  const c = await env.DB.prepare('SELECT id FROM contacts WHERE id = ? AND account_id = ?').bind(contactId, accountId).first();
  if (!c) fail(400, 'That contact belongs to a different account.');
}

async function body(request) {
  const ct = request.headers.get('content-type') || '';
  if (!ct.includes('application/json')) fail(415, 'Send JSON.');
  const t = await request.text();
  if (t.length > 200_000) fail(413, 'Too large.');
  try { return JSON.parse(t) || {}; } catch { fail(400, 'Not valid data.'); }
}
function clean(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function money(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Math.round(Number(String(v).replace(/[$,\s]/g, '')));
  if (!Number.isFinite(n) || n < 0) fail(400, 'Value should be a dollar amount.');
  return n;
}
function date(v) {
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) fail(400, 'Dates look like 2026-12-04.');
  return v;
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

// Check the Cloudflare Access token and return the signed-in email.
async function verifyAccess(request, env) {
  const token =
    request.headers.get('cf-access-jwt-assertion') ||
    (request.headers.get('cookie') || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  if (!token) throw new Error('no token');
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('bad token');
  const header = JSON.parse(b64text(h));
  const payload = JSON.parse(b64text(p));
  if (header.alg !== 'RS256') throw new Error('bad alg');

  // ACCESS_TEAM_DOMAIN may list more than one team domain (comma-separated) while the team is renamed.
  const teams = env.ACCESS_TEAM_DOMAIN.split(',').map((t) => t.trim().replace(/\/+$/, '').replace(/^(?!https:\/\/)/, 'https://')).filter(Boolean);
  if (!teams.includes(payload.iss)) throw new Error('bad iss');
  // After a team rename the old domain stops serving certs, but the signing keys stay the same,
  // so look the key up on each listed team domain, newest first.
  let jwk;
  for (const t of [...teams].reverse()) {
    try { jwk = await findKey(t, header.kid); break; } catch {}
  }
  if (!jwk) throw new Error('unknown key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64bytes(s), new TextEncoder().encode(h + '.' + p));
  if (!ok) throw new Error('bad signature');

  const now = Date.now() / 1000;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) throw new Error('bad aud');
  if (!payload.exp || payload.exp < now) throw new Error('expired');
  if (!payload.email) throw new Error('no email');
  return payload.email;
}

async function findKey(team, kid) {
  const c = certCache[team];
  let k = c && Date.now() - c.at < 3600_000 && c.keys.find((x) => x.kid === kid);
  if (k) return k;
  const res = await fetch(team + '/cdn-cgi/access/certs');
  if (!res.ok) throw new Error('certs');
  certCache[team] = { at: Date.now(), keys: (await res.json()).keys || [] };
  k = certCache[team].keys.find((x) => x.kid === kid);
  if (!k) throw new Error('unknown key');
  return k;
}
function b64bytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function b64text(s) {
  return new TextDecoder().decode(b64bytes(s));
}

// ---------- dates in the CRM's time zone (TIMEZONE in wrangler.jsonc) ----------

function localParts(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday };
}
const localToday = () => localParts().date;
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const fmtDay = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const isWeekend = (iso) => [0, 6].includes(new Date(iso + 'T12:00:00Z').getUTCDay());
const nextWeekday = (iso) => { while (isWeekend(iso)) iso = addDays(iso, 1); return iso; };

// ---------- scheduled work (every 15 minutes) ----------

async function runCron(env) {
  if (!outlookReady(env)) return;
  await loadSite(env);
  const users = (await env.DB.prepare('SELECT * FROM users WHERE active = 1').all()).results;
  for (const u of users) {
    u.isAdmin = u.role === 'admin';
    const rec = await env.FILES.get('outlook:' + u.id, 'json');
    if (!rec) continue;
    for (const [name, job] of [['replies', checkReplies], ['follow-ups', sendDueFollowups], ['summary', sendDigest], ['template tests', templateTestRequest], ['dns check', dnsCheckRequest]]) {
      try { await job(env, u, rec); } catch (e) { console.error(`cron ${name} for user ${u.id}:`, e.message); }
    }
  }
}

const OPT_OUT = /\b(unsubscribe|remove me|take me off|opt(?:-| )?out|stop (?:emailing|contacting|sending)|do not (?:contact|email)|don'?t (?:contact|email) me)\b/i;
const AUTO_REPLY = /^(automatic reply|auto(?:matic)?[- ]?reply|autoreply|out of (?:the )?office|ooo\b|away from)/i;
const BOUNCE_FROM = /^(mailer-daemon|postmaster|microsoftexchange[0-9a-f]*)@/i;
const BOUNCE_SUBJ = /^(undeliverable|undelivered|delivery (?:status notification|has failed|failure)|mail delivery (?:failed|failure)|returned mail)/i;

// Reads mail that came in since the last check and matches it to open intro sequences.
async function checkReplies(env, u, rec) {
  if (!canTrack(rec)) return;
  const open = (await env.DB.prepare(`SELECT o.*, c.name contact FROM outreach o JOIN contacts c ON c.id = o.contact_id
    WHERE o.user_id = ? AND o.replied_at IS NULL AND o.sent_at > datetime('now', '-90 days')`).bind(u.id).all()).results;
  if (!open.length) return;
  const key = 'inboxsync:' + u.id;
  const since = (await env.FILES.get(key)) || open.reduce((m, o) => (o.sent_at < m ? o.sent_at : m), open[0].sent_at).replace(' ', 'T') + 'Z';
  const tok = await outlookAccessToken(env, u);
  // Our own sent copies share the thread with the intro and can carry an Exchange-style From instead of an address,
  // so skip anything in Sent Items or Drafts, and anything not from a real address.
  const skipFolders = new Set();
  for (const f of ['sentitems', 'drafts']) {
    try { const r = await graphJson(tok, `/me/mailFolders/${f}?$select=id`); if (r?.id) skipFolders.add(r.id); } catch (e) { /* folder lookup is a best effort */ }
  }
  const q = new URLSearchParams({ $filter: `receivedDateTime gt ${since}`, $orderby: 'receivedDateTime asc', $top: '50',
    $select: 'id,from,subject,conversationId,receivedDateTime,bodyPreview,parentFolderId,isDraft' });
  let next = `/me/messages?${q}`, latest = since, pages = 0;
  const today = localToday();
  while (next && pages++ < 5) {
    const page = await graphJson(tok, next);
    for (const msg of page.value || []) {
      if (msg.receivedDateTime > latest) latest = msg.receivedDateTime;
      const from = (msg.from?.emailAddress?.address || '').toLowerCase();
      if (!from || !from.includes('@') || from === (rec.email || '').toLowerCase()) continue;
      if (msg.isDraft || skipFolders.has(msg.parentFolderId)) continue;
      const subj = msg.subject || '';
      const preview = (msg.bodyPreview || '').replace(/\s+/g, ' ').trim();
      const live = open.filter((o) => !o.replied_at);
      // Bounces come from the mail system, not the person, so match by thread or by the address in the notice.
      if (BOUNCE_FROM.test(from) || BOUNCE_SUBJ.test(subj)) {
        const o = live.find((x) => x.conversation_id && x.conversation_id === msg.conversationId)
          || live.find((x) => preview.toLowerCase().includes(x.to_email.toLowerCase()));
        if (!o || o.stopped_at === 'bounced') continue;
        o.stopped_at = 'bounced';
        await env.DB.batch([
          env.DB.prepare(`UPDATE outreach SET stopped_at = datetime('now'), stop_reason = 'Bounced', next_date = NULL WHERE id = ?`).bind(o.id),
          env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, NULL, 'Email', ?)")
            .bind(o.lead_id, `Intro email to ${o.contact} (${o.to_email}) bounced. Check the address. Follow-ups stopped.`),
          env.DB.prepare("UPDATE leads SET next_step = ?, next_date = ?, updated_at = datetime('now') WHERE id = ? AND stage NOT IN ('Won','Lost')")
            .bind(`Find a working email for ${o.contact}`, today, o.lead_id),
        ]);
        continue;
      }
      const o = live.find((x) => x.conversation_id && x.conversation_id === msg.conversationId) || live.find((x) => x.to_email.toLowerCase() === from);
      if (!o) continue;
      if (AUTO_REPLY.test(subj)) {
        if (o.autoLogged) continue;
        o.autoLogged = true;
        await env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, NULL, 'Email', ?)")
          .bind(o.lead_id, `Auto-reply from ${o.contact}: "${subj.slice(0, 160)}". ${preview.slice(0, 240)}`).run();
        continue;
      }
      o.replied_at = msg.receivedDateTime;
      const optOut = OPT_OUT.test(subj + ' ' + preview);
      const stmts = [
        env.DB.prepare(`UPDATE outreach SET replied_at = ?, next_date = NULL WHERE contact_id = ? AND replied_at IS NULL`)
          .bind(msg.receivedDateTime.replace('T', ' ').replace(/\.\d+Z$|Z$/, ''), o.contact_id),
        env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, NULL, 'Email', ?)")
          .bind(o.lead_id, `Reply from ${o.contact} (${from}): "${subj.slice(0, 160)}"\n${preview.slice(0, 500)}`),
        env.DB.prepare("UPDATE leads SET next_step = ?, next_date = ?, updated_at = datetime('now') WHERE id = ? AND stage NOT IN ('Won','Lost')")
          .bind(optOut ? `${o.contact} asked not to be contacted` : `Reply to ${o.contact}`, today, o.lead_id),
        // A real reply proves a guessed address works.
        env.DB.prepare('UPDATE contacts SET email_guess = 0 WHERE id = ?').bind(o.contact_id),
      ];
      if (optOut) {
        stmts.push(env.DB.prepare(`UPDATE contacts SET do_not_contact = 1, dnc_at = datetime('now'), dnc_reason = 'Asked to be removed (email reply)' WHERE id = ?`).bind(o.contact_id));
        stmts.push(env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, NULL, 'Note', ?)")
          .bind(o.lead_id, `Marked ${o.contact} do not contact because the reply asked to be removed. Check the reply and undo it on the contact if that's wrong.`));
      }
      await env.DB.batch(stmts);
    }
    next = page['@odata.nextLink'] || null;
  }
  if (latest !== since) await env.FILES.put(key, latest);
}

function followupText(st, segment, n, who) {
  const lane2 = segment === st.lane_2;
  const tpl = lane2 ? (n === 1 ? st.email_lane2_followup1_body : st.email_lane2_followup2_body) : (n === 1 ? st.email_lane1_followup1_body : st.email_lane1_followup2_body);
  return fillTemplate(tpl, { ...who, address: st.address, bookings: st.bookings_url });
}

// Sends follow-up 1 and 2 on weekdays during working hours, in the same thread as the intro.
async function sendDueFollowups(env, u, rec, { force = false } = {}) {
  const now = localParts();
  if (!force && (isWeekend(now.date) || now.hour < 8 || now.hour >= 17)) return;
  const due = (await env.DB.prepare(`SELECT o.*, c.name contact, c.do_not_contact, c.email contact_email, l.stage, a.name company
    , a.segment FROM outreach o JOIN contacts c ON c.id = o.contact_id JOIN leads l ON l.id = o.lead_id JOIN accounts a ON a.id = l.account_id
    WHERE o.user_id = ? AND o.followups = 1 AND o.replied_at IS NULL AND o.stopped_at IS NULL AND o.next_date IS NOT NULL AND o.next_date <= ? AND o.step < 3
    ORDER BY o.next_date LIMIT 10`).bind(u.id, now.date).all()).results;
  if (!due.length) return;
  const st = await getSettings(env);
  for (const o of due) {
    const stop = o.do_not_contact ? 'Marked do not contact' : !['New', 'Contacted'].includes(o.stage) ? `Lead moved to ${o.stage}` : null;
    if (stop) { await env.DB.prepare(`UPDATE outreach SET stopped_at = datetime('now'), stop_reason = ?, next_date = NULL WHERE id = ?`).bind(stop, o.id).run(); continue; }
    const n = o.step; // 1 = first follow-up, 2 = last one
    const text = followupText(st, o.segment, n, { name: o.contact, company: o.company });
    let from;
    try { from = await sendFollowUp(env, u, o, text); }
    catch (e) {
      await env.DB.prepare('UPDATE outreach SET last_error = ?, next_date = ? WHERE id = ?').bind(String(e.message).slice(0, 300), nextWeekday(addDays(now.date, 1)), o.id).run();
      continue;
    }
    const after = n === 1 ? addBusinessDays(now.date, FOLLOWUP2_BDAYS) : null;
    await env.DB.batch([
      env.DB.prepare(`UPDATE outreach SET step = step + 1, last_sent_at = datetime('now'), last_error = NULL, next_date = ? WHERE id = ?`).bind(after, o.id),
      env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, ?, 'Email', ?)")
        .bind(o.lead_id, u.id, `Sent from ${from}: follow-up ${n} of 2 to ${o.contact} (${o.to_email}).${after ? ` The last one goes out ${fmtDay(after)} if there's no reply.` : ' That was the last automatic one.'}`),
      env.DB.prepare("UPDATE leads SET next_step = ?, next_date = ?, updated_at = datetime('now') WHERE id = ? AND stage NOT IN ('Won','Lost')")
        .bind(after ? `Last follow-up email to ${o.contact} goes out if no reply` : `No reply from ${o.contact} after 3 emails. Call, try someone else, or close it out`,
          after || addBusinessDays(now.date, 5), o.lead_id),
    ]);
  }
}

// A test of every outreach template, sent to the person's own mailbox. Each lane's follow-ups reply in its intro's thread,
// the way a prospect would see them. Sample person: the sender's own first name at a made-up company.
async function sendTemplateTests(env, u) {
  const rec = await outlookAccessToken(env, u);
  const st = await getSettings(env);
  const first = String(u.name || '').split(/\s+/)[0];
  const sent = [];
  for (const [segment, company] of [[st.lane_1, 'Example Company'], [st.lane_2, 'Example Organization']]) {
    const lane = segment;
    const who = { name: first, company };
    const lane2 = segment === st.lane_2;
    const subject = '[Test] ' + fillTemplate(lane2 ? st.email_lane2_subject : st.email_lane1_subject, who);
    const intro = fillTemplate(lane2 ? st.email_lane2_body : st.email_lane1_body, { ...who, address: st.address, bookings: st.bookings_url });
    const t = await sendTracked(env, u, { to: rec.email, subject, body: intro });
    sent.push(`${lane} intro`);
    const o = { message_id: t.message_id, to_email: rec.email, subject };
    for (const n of [1, 2]) { await sendFollowUp(env, u, o, followupText(st, segment, n, who)); sent.push(`${lane} follow-up ${n}`); }
  }
  return sent;
}
// Lets a test be queued without the app open (settings row "template_test:<user id>"), picked up by the next cron run.
async function templateTestRequest(env, u) {
  const k = 'template_test:' + u.id;
  if (!(await env.DB.prepare('SELECT 1 FROM settings WHERE key = ?').bind(k).first())) return;
  await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(k).run();
  await sendTemplateTests(env, u);
}

// Email authentication for the sending domain: SPF, DKIM (Microsoft 365 selectors), and DMARC, looked up over DNS-over-HTTPS.
async function mailDnsCheck(domain) {
  const q = async (name, type) => {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: 'application/dns-json' } });
    const d = await r.json();
    return (d.Answer || []).map((a) => String(a.data).replace(/^"|"$/g, '').replace(/" "/g, ''));
  };
  const [txt, dmarc, s1, s2, mx] = await Promise.all([q(domain, 'TXT'), q('_dmarc.' + domain, 'TXT'), q('selector1._domainkey.' + domain, 'CNAME'),
    q('selector2._domainkey.' + domain, 'CNAME'), q(domain, 'MX')]);
  const spf = txt.filter((t) => /^v=spf1/i.test(t));
  return {
    domain, checked_at: new Date().toISOString(), mx,
    spf: { ok: spf.length === 1 && /include:spf\.protection\.outlook\.com/i.test(spf[0]), records: spf },
    dkim: { ok: s1.length > 0 && s2.length > 0, selector1: s1, selector2: s2 },
    dmarc: { ok: dmarc.some((t) => /^v=DMARC1/i.test(t)), records: dmarc },
  };
}
async function dnsCheckRequest(env, u) {
  if (!(await env.DB.prepare("SELECT 1 FROM settings WHERE key = 'dns_check_request'").first())) return;
  await env.DB.prepare("DELETE FROM settings WHERE key = 'dns_check_request'").run();
  const r = await mailDnsCheck(u.email.split('@')[1]);
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('dns_check_result', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(r)).run();
}

// ---------- morning summary (6:30 AM local time, from and to the person's own mailbox) ----------

async function sendDigest(env, u, rec, { force = false } = {}) {
  const now = localParts();
  if (!force) {
    if (now.hour * 60 + now.minute < 6 * 60 + 30 || now.hour >= 11) return;
    if (await env.DB.prepare('SELECT 1 FROM settings WHERE key = ?').bind('digest_off:' + u.id).first()) return;
    if (await env.FILES.get(`digest:${u.id}:${now.date}`)) return;
    await env.FILES.put(`digest:${u.id}:${now.date}`, '1', { expirationTtl: 3 * 86400 });
  }
  const today = now.date;
  const sinceKey = 'digestsince:' + u.id;
  const since = (await env.FILES.get(sinceKey)) || new Date(Date.now() - 86400_000).toISOString().slice(0, 19).replace('T', ' ');
  const s = scope(u);
  const [replies, follow, steps, web] = await Promise.all([
    env.DB.prepare(`SELECT ac.body, l.id lead_id, l.title FROM activities ac JOIN leads l ON l.id = ac.lead_id
      WHERE ${LEAD_SCOPE} AND ac.user_id IS NULL AND ac.kind = 'Email' AND (ac.body LIKE 'Reply from %' OR ac.body LIKE '%bounced%') AND ac.created_at > ?3
      ORDER BY ac.created_at`).bind(...s, since).all(),
    env.DB.prepare(`SELECT o.lead_id, o.step, c.name contact, a.name company FROM outreach o JOIN contacts c ON c.id = o.contact_id
      JOIN leads l ON l.id = o.lead_id JOIN accounts a ON a.id = l.account_id
      WHERE o.user_id = ? AND o.followups = 1 AND o.replied_at IS NULL AND o.stopped_at IS NULL AND o.next_date <= ? AND o.step < 3`).bind(u.id, today).all(),
    env.DB.prepare(`SELECT l.id, l.title, l.next_step, l.next_date, a.name account FROM leads l JOIN accounts a ON a.id = l.account_id
      WHERE ${LEAD_SCOPE} AND l.next_date IS NOT NULL AND l.next_date <= ?3 AND l.stage NOT IN ('Won','Lost')
      ORDER BY l.next_date, l.id LIMIT 30`).bind(...s, today).all(),
    env.DB.prepare(`SELECT l.id, l.title, a.name account FROM leads l JOIN accounts a ON a.id = l.account_id
      WHERE ${LEAD_SCOPE} AND l.source = 'Website' AND l.created_at > ?3 ORDER BY l.created_at`).bind(...s, since).all(),
  ]);
  const followIds = new Set(follow.results.map((f) => f.lead_id));
  const stepList = steps.results.filter((l) => !followIds.has(l.id));
  let money = [];
  if (u.isAdmin) money = (await calendar(env, addDays(today, -365), addDays(today, 7))).events.filter((e) => e.type !== 'commission' || e.date <= addDays(today, 3));
  const base = BRAND.url + '/#';
  const h = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const usd = (n) => '$' + Number(n || 0).toLocaleString('en-US');
  const link = (path, text) => `<a href="${base}${path}" style="color:${SITE.brand_color}">${h(text)}</a>`;
  const sec = (title, items) => items.length ? `<h3 style="font-family:Georgia,serif;font-weight:normal;color:${SITE.brand_color};font-size:17px;margin:22px 0 6px">${h(title)}</h3>
    <ul style="margin:0;padding-left:18px">${items.map((i) => `<li style="margin:4px 0">${i}</li>`).join('')}</ul>` : '';
  const late = (d) => d < today ? ` <span style="color:#B23A48">(due ${h(fmtDay(d))})</span>` : '';
  const sections = [
    sec('Replies and bounces', replies.results.map((r) => `${link('/lead/' + r.lead_id, r.title)}: ${h(r.body.split('\n')[0])}${r.body.includes('\n') ? `<br><span style="color:#55625B">${h(r.body.split('\n').slice(1).join(' ').slice(0, 220))}</span>` : ''}`)),
    sec('New from the website', web.results.map((l) => link('/lead/' + l.id, l.title))),
    sec('Follow-up emails going out today', follow.results.map((f) => `${h(f.contact)} at ${link('/lead/' + f.lead_id, f.company)} (follow-up ${f.step} of 2). Open the lead to stop it.`)),
    sec('Next steps due', stepList.map((l) => `${link('/lead/' + l.id, l.next_step || l.title)} <span style="color:#55625B">${h(l.account)}</span>${late(l.next_date)}`)),
    sec('Invoices to send', money.filter((e) => e.type === 'bill' && e.date <= today).map((e) => `${link('/contract/' + e.contract_id, e.title)}, ${usd(e.amount)}${e.late ? ' <span style="color:#B23A48">(late)</span>' : ''}`)),
    sec('Payments due this week', money.filter((e) => e.type === 'due').map((e) => `${link('/contract/' + e.contract_id, e.title)}, ${usd(e.amount)}${e.late ? ` <span style="color:#B23A48">(past due since ${h(fmtDay(e.due))})</span>` : `, due ${h(fmtDay(e.due))}`}`)),
    sec('Commissions to pay', money.filter((e) => e.type === 'commission').map((e) => `${h(e.title)}, ${usd(e.amount)}${e.late ? ' <span style="color:#B23A48">(late)</span>' : `, by ${h(fmtDay(e.date))}`}`)),
  ].filter(Boolean);
  const counts = [
    replies.results.length && `${replies.results.length} ${replies.results.length === 1 ? 'reply' : 'replies'}`,
    web.results.length && `${web.results.length} from the website`,
    stepList.length && `${stepList.length} next ${stepList.length === 1 ? 'step' : 'steps'}`,
    follow.results.length && `${follow.results.length} follow-up${follow.results.length === 1 ? '' : 's'}`,
  ].filter(Boolean);
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#18231F;max-width:640px">
    <p style="margin:0 0 4px">Good morning, ${h(String(u.name || '').split(/\s+/)[0])}. Here's your day in ${h(BRAND.app)}.</p>
    ${sections.length ? sections.join('') : '<p>Nothing is due today.</p>'}
    <p style="margin-top:24px;font-size:12px;color:#55625B">${link('/', 'Open the CRM')}. Turn this email off on My profile.</p></div>`;
  const subject = `Today in the CRM: ${counts.length ? counts.join(', ') : 'nothing due'} (${fmtDay(today)})`;
  await sendOutlookMail(env, u, { to: rec.email, subject, html });
  if (!force) await env.FILES.put(sinceKey, new Date().toISOString().slice(0, 19).replace('T', ' '));
  return { subject, sections: sections.length };
}

// ---------- website contact form ----------

async function inboundLead(env, d) {
  const name = clean(d.name, 160), email = clean(d.email, 200)?.toLowerCase(), message = clean(d.message, 4000);
  let company = clean(d.company, 160);
  // The form can send a lane name, or lane: 2 for the second lane. Anything else lands in the first lane.
  const segment = SEGMENTS.includes(d.segment) ? d.segment : Number(d.lane) === 2 ? SEGMENTS[1] : SEGMENTS[0];
  if (!name) fail(400, 'Please add your name.');
  if (!email || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email)) fail(400, 'Please check your email address.');
  if (!message) fail(400, 'Please add a short message.');
  // Keep a flood of junk out: no more than 20 a day.
  const day = localToday();
  const n = Number(await env.FILES.get('inbound:' + day)) || 0;
  if (n >= 20) fail(429, 'We got a lot of messages today. Please try again tomorrow.');
  await env.FILES.put('inbound:' + day, String(n + 1), { expirationTtl: 2 * 86400 });

  const owner = await env.DB.prepare("SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1").first();
  if (!owner) fail(503, 'The contact form is not set up yet.');
  owner.isAdmin = true;
  if (!company) company = `${name} (${email.split('@')[1]})`;
  let account = await findAccountByName(env, company);
  if (!account) {
    account = await env.DB.prepare("INSERT INTO accounts (name, segment, owner_id, notes) VALUES (?, ?, ?, 'Came in through the website contact form.') RETURNING *")
      .bind(company, segment, owner.id).first();
  }
  let contact = await env.DB.prepare('SELECT * FROM contacts WHERE account_id = ? AND lower(email) = ?').bind(account.id, email).first();
  if (!contact) {
    contact = await env.DB.prepare("INSERT INTO contacts (account_id, name, email, title, notes) VALUES (?, ?, ?, ?, 'Wrote in through the website.') RETURNING *")
      .bind(account.id, name, email, clean(d.title, 160)).first();
  }
  let lead = await env.DB.prepare("SELECT * FROM leads WHERE account_id = ? AND stage NOT IN ('Won','Lost') ORDER BY updated_at DESC LIMIT 1").bind(account.id).first();
  const today = localToday();
  if (!lead) {
    lead = await env.DB.prepare(`INSERT INTO leads (account_id, title, stage, owner_id, contact_id, source, next_step, next_date)
      VALUES (?, ?, 'New', ?, ?, 'Website', ?, ?) RETURNING *`).bind(account.id, `${account.name} (website)`, account.owner_id || owner.id, contact.id,
      `Reply to ${name}'s website message`, today).first();
  } else {
    await env.DB.prepare("UPDATE leads SET next_step = ?, next_date = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(`Reply to ${name}'s website message`, today, lead.id).run();
  }
  // Someone who writes in has replied, in effect: stop any automatic follow-ups to them.
  await env.DB.batch([
    env.DB.prepare(`UPDATE outreach SET replied_at = datetime('now'), next_date = NULL WHERE contact_id = ? AND replied_at IS NULL`).bind(contact.id),
    env.DB.prepare("INSERT INTO activities (lead_id, user_id, kind, body) VALUES (?, NULL, 'Email', ?)")
      .bind(lead.id, `Website message from ${name} (${email})${d.company ? ` at ${company}` : ''}:\n${message}`),
  ]);
  // Let the first admin know right away, from and to their own mailbox, with Reply going to the person who wrote in.
  const rec = env.FILES ? await env.FILES.get('outlook:' + owner.id, 'json') : null;
  if (rec && outlookReady(env)) {
    const h = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#18231F">
      <p style="margin-top:0"><b>${h(name)}</b> (${h(email)})${d.company ? ` at <b>${h(company)}</b>` : ''} wrote in through the website:</p>
      <blockquote style="margin:0 0 14px;padding:8px 14px;border-left:3px solid ${SITE.accent_color};color:#18231F">${h(message).replace(/\n/g, '<br>')}</blockquote>
      <p style="font-size:12px;color:#55625B">Hit Reply to answer ${h(name.split(/\s+/)[0])} directly. It's logged on <a href="${BRAND.url}/#/lead/${lead.id}" style="color:${SITE.brand_color}">${h(lead.title)}</a> in the CRM.</p></div>`;
    try { await sendOutlookMail(env, owner, { to: rec.email, subject: `Website inquiry from ${name}${d.company ? `, ${company}` : ''}`, html, replyTo: email }); }
    catch (e) { console.error('inbound notify failed', e.message); }
  }
  return { ok: true };
}
