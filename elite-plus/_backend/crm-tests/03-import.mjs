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
  if (t === 'lead_imports') return json(globalThis.IMPS || []);
  if (t === 'rpc/crm_import_leads') {
    globalThis.SENT = (globalThis.SENT || []).concat(body.p_rows);
    const dup = [], bad = []; let ins = 0;
    body.p_rows.forEach((r, i) => { if (M.leads.some((l) => l.phone === r.phone)) dup.push({ row: i + 1, phone: r.phone }); else if (!/^\+[1-9][0-9]{7,14}$/.test(r.phone)) bad.push({ row: i + 1, reason: 'PHONE' }); else { ins++; M.leads.push({ ...M.leads[0], id: 'c' + String(M.leads.length).padStart(7, '0') + '-0000-4000-8000-000000000000', name: r.name, phone: r.phone, status: r.status, source: 'import', branch: body.p_branch, answers: { import: { batch: 'bb', row: r.n, file: body.p_file, extra: r.extra } } }); } });
    globalThis.IMPS = [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', created_at: new Date().toISOString(), created_by: M.ADMIN, by_name: 'Housam Admin', branch: body.p_branch, file_name: body.p_file, rows_total: body.p_rows.length, inserted: ins, duplicates: dup.length, invalid: bad.length, undone_at: null }];
    return json({ batch: 'aaaaaaaa-0000-4000-8000-000000000001', inserted: ins, duplicates: dup, invalid: bad });
  }
  if (t === 'rpc/crm_import_undo') return json({ deleted: 3, kept: 1 });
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


const DIR = FIX;
M.leads[0].phone = '+201055556666';   // pretend "نور" already exists in the CRM
let pg = await page(1366, 900, 'ar');
await pg.goto(BASE, { waitUntil: 'domcontentloaded' });
await pg.waitForSelector('#login');
await pg.fill('#em', 'admin@clinic.test'); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('.nav, nav'); await pg.waitForTimeout(600);
await pg.click('[data-view="clients"]').catch(async () => { await pg.click('text=العملاء'); });
await pg.waitForSelector('#impBtn'); await shot(pg, '30-clients-import-btn-ar');
await pg.click('#impBtn'); await pg.waitForSelector('#ifile');
check(await pg.$eval('#ibr', (e) => !e.disabled), 'admin can choose branch');
await pg.selectOption('#ibr', 'egypt');
await shot(pg, '31-import-step1-ar');
// wrong formats
await pg.setInputFiles('#ifile', DIR + 'fake.xls'); await pg.waitForTimeout(300);
check((await pg.textContent('#ierr')).includes('.xls'), 'old .xls rejected with message: ' + await pg.textContent('#ierr'));
await pg.setInputFiles('#ifile', DIR + 'old-leads.xlsx'); await pg.waitForSelector('.imp-map');
const map = await pg.$$eval('[data-f]', (s) => Object.fromEntries(s.map((x) => [x.dataset.f, x.options[x.selectedIndex].text.split(' — ')[0]])));
console.log('auto map:', JSON.stringify(map));
check(map.name === 'اسم العميل' && map.phone === 'رقم الموبايل' && map.service === 'الخدمة المطلوبة' && map.status === 'حالة العميل' && map.created === 'تاريخ التسجيل' && map.notes === 'ملاحظات', 'auto-mapped Arabic headers');
const sum = await pg.textContent('.imp-sum'); console.log('summary:', sum);
check(sum.includes('6 جاهز') && sum.includes('3 لن'), 'ready 6 / skipped 3');
const rowsTxt = await pg.$$eval('.imp-t tbody tr', (rs) => rs.map((r) => r.innerText.replace(/\s+/g, ' ')));
rowsTxt.forEach((r) => console.log('  ', r));
await shot(pg, '32-import-preview-ar');
await pg.click('#igo'); await pg.waitForSelector('.imp-done');
const sent = globalThis.SENT; console.log('sent:', JSON.stringify(sent.map((r) => [r.n, r.name, r.phone, r.status, r.created, r.country, r.extra])));
const by = Object.fromEntries(sent.map((r) => [r.name, r]));
check(by['أحمد علي'].phone === '+201012345678' && by['أحمد علي'].status === 'booked' && by['أحمد علي'].created === '2025-03-10', 'row1 phone/status/date-cell');
check(by['سارة حسن'].phone === '+201123456789' && by['سارة حسن'].status === 'qualified' && by['سارة حسن'].created === '2025-04-15', 'row2 lost leading zero + text d/m/y');
check(by['Ayşe Yılmaz'].phone === '+905321234567' && by['Ayşe Yılmaz'].country === 'TR' && by['Ayşe Yılmaz'].status === 'contacted', 'turkish mobile');
check(by['فاطمة'].phone === '+966501234567' && by['فاطمة'].country === 'SA' && by['فاطمة'].status === 'lost', 'saudi intl + not interested=lost');
check(by['عمر'].phone === '+201011112222' && Object.values(by['عمر'].extra).includes('+201133334444') && by['عمر'].status === 'contacted', 'two phones → second kept');
check(by['أحمد علي'].extra['المصدر'] === 'فيسبوك' && by['أحمد علي'].extra['م'] === '1', 'unmapped columns kept as extra');
check(by['نور'].status === 'new', 'default stage');
check(!('خالد' in by) && !('محمد' in by), 'dup-in-file and bad phone not sent');
const done = await pg.textContent('#impb'); console.log('done:', done.replace(/\s+/g, ' '));
check(done.includes('5') && done.includes('موجود بالفعل'), 'result shows 5 added, 1 existing');
await shot(pg, '33-import-done-ar');
const [dl] = await Promise.all([pg.waitForEvent('download'), pg.click('#ibad')]);

const p = await dl.path(); const txt = (await import('fs')).readFileSync(p, 'utf8'); console.log('problems csv:\n' + txt);
check(txt.includes('الاسم ناقص') && txt.includes('رقم غير صالح') && txt.includes('مكرر داخل الملف') && txt.includes('موجود بالفعل'), 'problem CSV has all 4 reasons');
await pg.click('[data-close]'); await pg.waitForTimeout(400);
const cards = await pg.$$eval('.card .nm', (e) => e.map((x) => x.textContent));
check(cards.includes('أحمد علي') && cards.includes('Ayşe Yılmaz'), 'imported leads on board');
// open imported lead
await pg.click('.card:has-text("أحمد علي")'); await pg.waitForTimeout(500);
const dr = await pg.textContent('.dr, #drawer, aside'); check(dr.includes('بيانات من ملف الاستيراد') && dr.includes('فيسبوك') && !dr.includes('{"batch"'), 'drawer shows import data');
await shot(pg, '34-import-drawer-ar');
await pg.keyboard.press('Escape');
// history + undo
await pg.click('#impBtn'); await pg.waitForSelector('[data-undo]');
await shot(pg, '35-import-history-ar');
pg.once('dialog', (d) => d.accept()); await pg.click('[data-undo]'); await pg.waitForTimeout(400);
check((await pg.textContent('#toast')).includes('حُذف 3'), 'undo toast');
// CSV windows-1256
await pg.click('#impBtn'); await pg.waitForSelector('#ifile');
await pg.setInputFiles('#ifile', DIR + 'old-leads-1256.csv'); await pg.waitForSelector('.imp-map');
const t2 = await pg.$$eval('.imp-t tbody tr', (rs) => rs.map((r) => r.innerText.replace(/\s+/g, ' ')));
console.log('csv1256:', t2); check(t2[0].includes('منى سمير') && t2[0].includes('+201200000001'), 'cp1256 CSV decoded');
await pg.click('[data-close]');
// coordinator: branch fixed; doctor: no button
const ctxPg = await page(390, 844, 'en');
await ctxPg.goto(BASE, { waitUntil: 'domcontentloaded' }); await ctxPg.waitForSelector('#login');
const coord = M.staff.find((s) => s.role === 'coordinator');
await ctxPg.fill('#em', coord.email); await ctxPg.fill('#pw', 'Correct-pass-1'); await ctxPg.click('#login button[type=submit]');
await ctxPg.waitForTimeout(900);
await ctxPg.evaluate(() => document.querySelector('[data-view="clients"]')?.click()); await ctxPg.waitForTimeout(300);
await ctxPg.click('#impBtn'); await ctxPg.waitForSelector('#ifile');
check(await ctxPg.$eval('#ibr', (e) => e.disabled && e.value), 'coordinator branch locked: ' + await ctxPg.$eval('#ibr', (e) => e.value));
await ctxPg.setInputFiles('#ifile', DIR + 'old-leads.xlsx'); await ctxPg.waitForSelector('.imp-map');
await ctxPg.screenshot({ path: OUT + '36-import-phone-en.png' });
const hs = await ctxPg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1); check(hs, 'no horizontal page scroll on phone');
console.log('coordinator branch', coord.branch);
const docS = M.staff.find((s) => s.role === 'doctor');
if (docS) {
  const d = await page(1200, 800, 'ar'); await d.goto(BASE); await d.waitForSelector('#login');
  await d.fill('#em', docS.email); await d.fill('#pw', 'Correct-pass-1'); await d.click('#login button[type=submit]'); await d.waitForTimeout(900);
  await d.evaluate(() => document.querySelector('[data-view="clients"]')?.click()); await d.waitForTimeout(300);
  check(!(await d.$('#impBtn')), 'doctor has no import button');
}
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'NO ERRORS');
await browser.close();
