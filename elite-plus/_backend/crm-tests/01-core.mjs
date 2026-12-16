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
  if (t.startsWith('rpc/')) return json(null);
  if (t === 'postop_followups') return json([]);
  if (t === 'conversations') return json(typeof CONVS !== 'undefined' ? CONVS : []);
  return json({ message: 'unmocked ' + p }, 404);
}

M.leads[0].branch = 'turkey';  // keep one Türkiye lead to exercise the opening-hours booking flow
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

// ---------- desktop, Arabic ----------
let pg = await page(1366, 860, 'ar');
await pg.goto(BASE, { waitUntil: 'domcontentloaded' });
await pg.waitForSelector('#login');
await shot(pg, '01-login-ar');
await pg.fill('#em', 'admin@clinic.test'); await pg.fill('#pw', 'wrong'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('.auth__err'); check((await pg.textContent('.auth__err')).includes('غير صحيحة'), 'wrong password shows Arabic error');
await pg.fill('#em', 'admin@clinic.test'); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('.kpis'); await pg.waitForTimeout(300);
check(await pg.locator('.tab').count() === 12, 'admin sees 12 tabs (incl. Doctor schedule, Previous clients, Post-op)');
check((await pg.textContent('.tabs')).includes('العملاء') && (await pg.textContent('.tabs')).includes('الحملات الإعلانية') && !(await pg.textContent('.tabs')).includes('المسار'), 'renamed tabs: العملاء + الحملات الإعلانية');
check(await pg.locator('.kpi--alert').count() === 1, 'overdue KPI flagged (lead >60 min without reply)');
const convTile = await pg.locator('.kpi', { hasText: 'التحويل' }).textContent();
check(/33%/.test(convTile) && /1 من أصل 3/.test(convTile) && /نسبة الإغلاق 50%/.test(convTile), `conversion KPI = booked ÷ all requests 30–90d (33%), close rate 50%: "${convTile.replace(/\s+/g, ' ').trim()}"`);
const yusufRow = await pg.locator('tr', { hasText: 'Yusuf Demir' }).textContent();
check(/33%/.test(yusufRow), 'team table shows per-coordinator conversion (Yusuf 33%)');
await shot(pg, '02-overview-ar');

await pg.click('.tab[data-view=clients]'); await pg.waitForSelector('.board');
check(await pg.locator('.col').count() === 5, 'board shows 5 stage columns');
await shot(pg, '03-clients-ar');

await pg.click('.card:has-text("أحمد الراشد")'); await pg.waitForSelector('#drawer.open'); await pg.waitForSelector('.photo img'); await pg.waitForTimeout(350);
check(await pg.locator('.photo img').count() === 2, 'drawer shows 2 signed photo thumbnails');
check((await pg.textContent('.answers')).includes('Norwood 4'), 'answers rendered (Norwood 4)');
await shot(pg, '04-drawer-ar');

await pg.click('#logBtn'); await pg.waitForSelector('#ocf');
check(await pg.isDisabled('#osave'), 'save locked before choosing outcome');
await pg.click('[data-outcome=contacted]'); await pg.fill('#ocomment', 'تحدثت معه'); 
check(!(await pg.isDisabled('#osave')), 'contacted + comment + default follow-up → save enabled');
await pg.fill('#ofu', ''); await pg.dispatchEvent('#ofu', 'input');
check(await pg.isDisabled('#osave'), 'contacted without follow-up → save locked');
await pg.click('[data-outcome=lost]');
check(await pg.isDisabled('#osave'), 'lost without reason → save locked');
await pg.fill('#ocomment', 'ab');
await pg.click('[data-outcome=booked]'); await pg.waitForSelector('#oslots .slot, #oslots .empty');
const firstDate = await pg.inputValue('#odate');
const closedNow = (await pg.textContent('#oslots')).includes('مغلقة');
console.log('booking default date', firstDate, closedNow ? '(clinic closed that day)' : '');
// move to next Monday (Türkiye open) to book the full-day transplant
const monday = (() => { const d = new Date(firstDate + 'T12:00:00Z'); while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();
await pg.fill('#odate', monday); await pg.dispatchEvent('#odate', 'change');
await pg.waitForSelector('#oslots .slot'); await pg.waitForTimeout(200);
check(await pg.inputValue('#omin') === '480', 'hair transplant defaults to full day (480 min)');
const enabled = await pg.locator('#oslots .slot:not([disabled])').count();
check(enabled === 2, `full-day booking only offers starts that fit 8 free hours (got ${enabled})`);
await pg.locator('#oslots .slot:not([disabled])').first().click();
check(await pg.isDisabled('#osave'), 'slot chosen but comment too short → save locked');
await pg.fill('#ocomment', 'تم الحجز — زراعة DHI يوم كامل، العربون مستلم.');
await shot(pg, '05-outcome-booked-ar');
check(!(await pg.isDisabled('#osave')), 'booked + slot + comment → save enabled');
await pg.click('#osave'); await pg.waitForSelector('.modal-wrap', { state: 'detached' });
const rpc = calls.filter((c) => c.p.endsWith('rpc/crm_log_contact')).pop();
check(rpc && rpc.body.p_outcome === 'booked' && rpc.body.p_appt_minutes === 480 && /T06:00:00/.test(rpc.body.p_appt_start) && rpc.body.p_branch === 'turkey' && !rpc.body.p_kind, `RPC sent booked, 480 min, 09:00 Istanbul at Türkiye (${rpc?.body.p_appt_start})`);
await pg.waitForTimeout(400);
await shot(pg, '06-drawer-after-booking-ar');
await pg.click('#drx'); await pg.waitForTimeout(350);

await pg.click('.tab[data-view=calendar]'); await pg.waitForSelector('.cal table'); await pg.waitForTimeout(400);
check(await pg.locator('.cal td.closed').count() > 0, 'calendar shows closed day (Friday at the Egypt branches)');
check((await pg.$$eval('#calBranch option', (o) => o.map((x) => x.value))).join() === 'rehab,sheraton,turkey', 'admin calendar branches: Rehab, Sheraton, Türkiye (in that order)');
check(await pg.locator('.ap').count() >= 2, 'calendar shows appointment chips');
await shot(pg, '07-calendar-ar');
await pg.click('#sendDay'); await pg.waitForTimeout(300);
check((await pg.textContent('#toast')).includes('تيليجرام'), 'send schedule → Telegram-not-configured notice');

await pg.click('.tab[data-view=requests]'); await pg.waitForSelector('tr[data-lead]');
await pg.click('tr[data-lead]:has-text("Liam Murphy")'); await pg.waitForSelector('#drawer.open'); await pg.waitForTimeout(300);
check((await pg.textContent('#drawer')).includes('يظهر للمدير فقط'), 'Türkiye request: admin-only notice');
check((await pg.$$eval('#mvbr option', (o) => o.map((x) => x.value).filter(Boolean))).join() === 'egypt,turkey', 'admin can move a request to Egypt / Türkiye');
await pg.selectOption('#mvbr', 'egypt'); await pg.waitForTimeout(300);
const mv = calls.filter((c) => c.p.endsWith('rpc/crm_set_branch')).pop();
check(mv && mv.body.p_branch === 'egypt', 'move-to-branch calls crm_set_branch(egypt)');
await shot(pg, '06b-drawer-move-branch-ar');
await pg.click('#drx'); await pg.waitForTimeout(300);
await pg.click('.tab[data-view=campaigns]'); await pg.waitForSelector('table'); await shot(pg, '08-campaigns-ar');
await pg.click('#newCamp'); await pg.fill('#cn', 'Test'); await pg.fill('#ccode', 'tiktok_dec'); await pg.dispatchEvent('#ccode', 'input');
check((await pg.inputValue('#linkbox input')).includes('utm_campaign=tiktok_dec'), 'campaign tracking link generated');
await shot(pg, '09-campaign-modal-ar');
await pg.click('[data-close]');

await pg.click('.tab[data-view=team]'); await pg.waitForSelector('table');
await pg.click('#newStaff');
check(await pg.$eval('#sbr option[value=""]', (o) => o.disabled) && await pg.inputValue('#sbr') === 'egypt', 'new coordinator: "all branches" disabled, defaults to Egypt');
check((await pg.$$eval('#sbr option', (o) => o.map((x) => x.textContent))).join('|').includes('عيادة تركيا'), 'member branches include عيادة تركيا');
await pg.selectOption('#sr', 'admin');
check(!(await pg.$eval('#sbr option[value=""]', (o) => o.disabled)), 'admin role: "all branches" allowed');
await pg.selectOption('#sr', 'coordinator');
await pg.fill('#sn', 'Ali Kaya'); await pg.fill('#se', 'ali@clinic.test'); await pg.selectOption('#sbr', 'egypt');
await shot(pg, '10a-team-new-member-ar');
await pg.click('button[form=stf]'); await pg.waitForSelector('.temp-pw');
check((await pg.textContent('.temp-pw')).trim() === 'Tmp4kQ9xZp2Lm7', 'new staff → one-time temporary password shown');
await shot(pg, '10-team-temp-password-ar');
await pg.click('[data-close]');

await pg.click('.tab[data-view=settings]'); await pg.waitForSelector('form[data-clinic]'); await shot(pg, '11-settings-ar');
await pg.click('.tab[data-view=inbox]'); await shot(pg, '12-inbox-ar');
await pg.click('.tab[data-view=requests]'); await pg.waitForSelector('table'); await shot(pg, '13-requests-ar');

// ---------- switch to English ----------
await pg.click('#lang'); await pg.waitForTimeout(300);
check(await pg.evaluate(() => document.documentElement.dir) === 'ltr', 'language switch → LTR');
check((await pg.textContent('.tabs')).includes('Clients') && (await pg.textContent('.tabs')).includes('Ad Campaigns'), 'English tabs: Clients + Ad Campaigns');
await pg.click('.tab[data-view=overview]'); await pg.waitForSelector('.kpis'); await shot(pg, '14-overview-en');
await pg.click('.tab[data-view=clients]'); await pg.click('.card:has-text("Tobias")'); await pg.waitForSelector('#drawer.open'); await pg.waitForTimeout(350);
await shot(pg, '15-drawer-en');

// ---------- phone, Arabic ----------
const ph = await page(390, 844, 'ar');
await ph.goto(BASE, { waitUntil: 'domcontentloaded' }); await ph.waitForSelector('#login');
await ph.fill('#em', 'admin@clinic.test'); await ph.fill('#pw', 'Correct-pass-1'); await ph.click('#login button[type=submit]');
await ph.waitForSelector('.kpis'); await ph.waitForTimeout(300);
check(await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'phone: no horizontal page scroll');
await shot(ph, '16-phone-overview-ar');
await ph.click('.tab[data-view=clients]'); await ph.click('.card:has-text("فاطمة")'); await ph.waitForSelector('#drawer.open'); await ph.waitForTimeout(350);
await shot(ph, '17-phone-drawer-ar');
await ph.click('#logBtn'); await ph.click('[data-outcome=no_answer]'); await ph.waitForTimeout(150);
await shot(ph, '18-phone-outcome-ar');

console.log('\nRPC/API calls made:', calls.length, '· console/page errors:', errors.filter((e) => !e.startsWith('FAIL')).length);
errors.forEach((e) => console.log('  ' + e));
await browser.close();
