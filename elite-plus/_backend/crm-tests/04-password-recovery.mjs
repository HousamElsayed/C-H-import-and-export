import { createRequire } from 'node:module';
const pkg = createRequire(import.meta.url)('playwright');  // resolved via NODE_PATH (global install)
import * as M from './mock.mjs';
const { chromium } = pkg;
const OUT = new URL('./out/', import.meta.url).pathname;
const FIX = new URL('./fixtures/', import.meta.url).pathname;
const BASE = process.env.CRM_BASE || 'http://localhost:8099/';
const SB = 'https://wrkotkzgdzlpbbsgcoug.supabase.co';
const calls = []; const errors = [];
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub, email) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, email, role: 'authenticated', aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

async function mock(route) {
  const req = route.request(); const u = new URL(req.url()); const p = u.pathname; const m = req.method();
  const body = (() => { try { return req.postDataJSON(); } catch { return null; } })();
  const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: data === undefined ? '' : JSON.stringify(data) });
  if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
  calls.push({ m, p, body });
  if (p === '/auth/v1/token') {
    if (body?.password !== 'Correct-pass-1') return json({ error: 'invalid_grant', error_description: 'Invalid login credentials', code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400);
    const uid = M.staff.find((x) => x.email === body.email)?.user_id || M.ADMIN;
    const user = { id: uid, email: body.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {} };
    return json({ access_token: jwt(uid, body.email), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r', user });
  }
  if (p === '/auth/v1/user') return json({ id: M.ADMIN, email: 'admin@clinic.test', aud: 'authenticated', role: 'authenticated' });
  if (p === '/auth/v1/logout') return route.fulfill({ status: 204 });
  if (p === '/auth/v1/recover') { globalThis.RECOVER = body; return json({}); }
  if (p.startsWith('/storage/v1/object/lead-photos/') && m === 'POST') return json({ Key: p.replace('/storage/v1/object/', ''), Id: 'x' });
  if (p.startsWith('/storage/v1/object/lead-photos') && m === 'DELETE') return json([]);
  if (p.startsWith('/storage/v1/object/sign/lead-photos') && m === 'POST') return json(body.paths.map((path) => ({ error: null, path, signedURL: `/object/sign/lead-photos/${path}?token=t` })));
  if (p.startsWith('/storage/v1/object/sign/')) return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#d9c7b3"/><circle cx="100" cy="90" r="55" fill="#b89b7e"/><text x="100" y="185" font-size="18" text-anchor="middle" fill="#073251">scalp photo</text></svg>` });
  if (p === '/functions/v1/crm-daily') return json({ sent: false, skipped: 'telegram_not_configured', messages: [] });
  if (p === '/functions/v1/crm-admin') return json(body.action === 'create' ? { user_id: '55555555-5555-4555-8555-555555555555', temp_password: 'Tmp4kQ9xZp2Lm7' } : { ok: true });
  const t = p.replace('/rest/v1/', '');
  if (t === 'staff') return json(M.staff.filter((s) => u.searchParams.get('user_id') === 'eq.' + s.user_id));
  if (t === 'rpc/crm_staff_directory') return json(M.staff);
  if (t === 'leads') return m === 'GET' ? json(M.leads) : json(undefined, 204);
  if (t === 'appointments') return json(u.searchParams.get('status') === 'eq.completed' ? M.treated : M.appts);
  if (t === 'lead_photos') {
    if (m === 'GET') return json(M.lphotos);
    if (m === 'POST') { const row = { id: 'p' + Date.now() + '-0000-4000-8000-000000000000', created_at: new Date().toISOString(), ...body }; M.lphotos.unshift(row); return json(row, 201); }
    return json(undefined, 204);
  }
  if (t === 'availability_blocks') return json(M.blocks || []);
  if (t === 'crm_feedback') return json([]);
  if (t === 'clinics') return m === 'GET' ? json(M.clinics) : json(undefined, 204);
  if (t === 'clinic_hours') return m === 'GET' ? json(M.hours) : json(undefined, m === 'POST' ? 201 : 204);
  if (t === 'clinic_closures') return m === 'GET' ? json([]) : json(undefined, 201);
  if (t === 'campaigns') return m === 'GET' ? json(M.campaigns) : json(undefined, 201);
  if (t === 'campaign_report') return json(M.report);
  if (t === 'lead_events') return m === 'GET' ? json(M.events.filter((e) => u.searchParams.get('lead_id') === 'eq.' + e.lead_id)) : json(undefined, 201);
  if (t === 'rpc/crm_availability') return json(M.availability(body.p_branch, body.p_from, body.p_days));
  if (t === 'rpc/crm_log_contact') {
    if (!body.p_comment || body.p_comment.trim().length < 3) return json({ code: 'P0001', message: 'COMMENT_REQUIRED' }, 400);
    if (body.p_outcome === 'booked' && !body.p_appt_start) return json({ code: 'P0001', message: 'APPOINTMENT_REQUIRED' }, 400);
    const l = M.leads.find((x) => x.id === body.p_lead); if (body.p_outcome !== 'no_answer') l.status = body.p_outcome;
    if (body.p_outcome === 'booked') M.appts.push({ id: 'b0000000-0000-4000-8000-0000000000' + (10 + M.appts.length), lead_id: l.id, branch: l.branch === 'unsure' ? body.p_branch : l.branch, starts_at: body.p_appt_start, ends_at: new Date(Date.parse(body.p_appt_start) + body.p_appt_minutes * 60e3).toISOString(), service: l.service, status: 'scheduled' });
    l.first_response_at = l.first_response_at || new Date().toISOString();
    M.events.unshift({ id: Date.now(), lead_id: l.id, created_at: new Date().toISOString(), author_name: 'Housam Admin', kind: 'call', body: body.p_comment, meta: { outcome: body.p_outcome, from: 'new', to: body.p_outcome, appointment_start: body.p_appt_start, branch: l.branch } });
    return json({ status: body.p_outcome, appointment_id: null });
  }
  if (t === 'rpc/crm_set_branch') return json({ branch: body.p_branch, assigned_to: null });
  if (t.startsWith('rpc/')) return json(null);
  if (t === 'postop_followups') return json([]);
  if (t === 'conversations') return json(typeof CONVS !== 'undefined' ? CONVS : []);
  return json({ message: 'unmocked ' + p }, 404);
}

const browser = await chromium.launch();
async function page(w, h, lang = 'ar') {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, locale: lang === 'ar' ? 'ar-SA' : 'en-GB', timezoneId: 'Europe/Istanbul' });
  await ctx.addInitScript((l) => { try { localStorage.setItem('crm-lang', l); } catch {} }, lang);
  const pg = await ctx.newPage();
  await pg.routeWebSocket(/realtime/, () => {});  // live updates: keep the socket local in tests
  pg.on('console', (msg) => { if (msg.type() === 'error') errors.push(`[console ${w}] ${msg.text()}`); });
  pg.on('pageerror', (e) => errors.push(`[pageerror ${w}] ${e.message}`));
  await pg.route(SB + '/**', mock);
  return pg;
}
const shot = (pg, name) => pg.screenshot({ path: OUT + name + '.png' });
const check = (cond, label) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) errors.push('FAIL ' + label); };


let pg = await page(1280, 860, 'en');
await pg.goto(BASE, { waitUntil: 'domcontentloaded' }); await pg.waitForSelector('#login');
check(await pg.isVisible('#forgot'), 'forgot link on login');
await pg.fill('#em', 'mariam@clinic.test'); await pg.click('#forgot'); await pg.waitForSelector('#fg');
check((await pg.inputValue('#fem')) === 'mariam@clinic.test', 'email carried over');
await pg.fill('#fem', 'bad'); await pg.click('#fg button[type=submit]'); check((await pg.textContent('#fgerr')).length > 3, 'bad email rejected');
await pg.fill('#fem', 'mariam@clinic.test'); await pg.click('#fg button[type=submit]'); await pg.waitForSelector('#fgok:not([hidden])');
console.log('recover body', JSON.stringify(globalThis.RECOVER));
check(globalThis.RECOVER?.email === 'mariam@clinic.test', 'recover API called with email');
const rq = calls.find((c) => c.p === '/auth/v1/recover'); 
await pg.screenshot({ path: OUT + '40-forgot-sent-en.png' });
await pg.click('#fgback'); await pg.waitForSelector('#login'); check(true, 'back to login');
// arrive from the email link (implicit flow hash)
const pg2 = await page(390, 844, 'ar');
const tok = jwt(M.staff.find((s) => s.email === 'mariam@clinic.test').user_id, 'mariam@clinic.test');
await pg2.goto(BASE + `#access_token=${tok}&expires_at=${Math.floor(Date.now() / 1000) + 3600}&expires_in=3600&refresh_token=r&token_type=bearer&type=recovery`);
await pg2.waitForSelector('#pwf', { timeout: 8000 });
const h1 = await pg2.textContent('.auth__card h1'); console.log('recovery title:', h1);
check(h1.includes('تعيين كلمة مرور جديدة'), 'recovery screen shown');
await pg2.screenshot({ path: OUT + '41-recovery-ar.png' });
await pg2.fill('#p1', 'NewPassw0rd1'); await pg2.fill('#p2', 'NewPassw0rd1'); await pg2.click('#pwf button[type=submit]');
await pg2.waitForTimeout(1500);
check(!pg2.url().includes('type=recovery'), 'URL cleaned: ' + pg2.url());
check(calls.some((c) => c.p === '/auth/v1/user' && c.m === 'PUT' && c.body?.password === 'NewPassw0rd1'), 'password updated via API');
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'NO ERRORS');
await browser.close();
