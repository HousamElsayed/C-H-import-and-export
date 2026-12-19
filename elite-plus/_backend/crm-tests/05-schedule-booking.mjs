// v2 checks: doctor schedule tab, block add/edit, egypt booking flow (kind → branch → day → slot), reschedule, team/import branch options.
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
let who = M.ADMIN; let MAILER = true;
async function mock(route) {
  const req = route.request(); const u = new URL(req.url()); const p = u.pathname; const m = req.method();
  const body = (() => { try { return req.postDataJSON(); } catch { return null; } })();
  const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: data === undefined ? '' : JSON.stringify(data) });
  if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
  calls.push({ m, p, body });
  if (p === '/auth/v1/token') { const s = M.staff.find((x) => x.email === body.email); who = s.user_id; return json({ access_token: jwt(who, body.email), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r', user: { id: who, email: body.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {} } }); }
  if (p === '/auth/v1/user') return json({ id: who, aud: 'authenticated', role: 'authenticated' });
  if (p === '/auth/v1/logout') return route.fulfill({ status: 204 });
  if (p.startsWith('/storage/')) return json([]);
  if (p === '/functions/v1/crm-daily' && body?.action === 'feedback') { FB.unshift({ id: 'f' + Date.now(), created_at: new Date().toISOString(), author_name: 'X', role: 'coordinator', page: body.page, body: body.body, done_at: null }); return json({ ok: true, sent: true }); }
  if (p === '/functions/v1/crm-admin' && body?.action === 'backup_start') {
    if (/@eliteplusclinic\.com$/.test(body.email)) return json({ error: 'PERSONAL_EMAIL_REQUIRED' }, 400);
    const me = M.staff.find((x) => x.user_id === who); me.backup_email = body.email; me.backup_email_at = null; return json({ ok: true, mailer: MAILER });
  }
  if (p === '/functions/v1/crm-admin' && body?.action === 'backup_confirm') {
    if (body.code !== '123456') return json({ error: 'BAD_CODE' }, 400);
    M.staff.find((x) => x.user_id === who).backup_email_at = new Date().toISOString(); return json({ ok: true });
  }
  if (p === '/functions/v1/crm-admin' && body?.action === 'recover_backup') return json({ ok: true });
  if (p.startsWith('/functions/')) return json({ ok: true });
  const t = p.replace('/rest/v1/', '');
  if (t === 'staff') return json(M.staff.filter((s) => u.searchParams.get('user_id') === 'eq.' + s.user_id));
  if (t === 'rpc/crm_staff_directory') return json(M.staff.map((x) => ({ ...x, email_verified: !!x.personal_email_at })));
  if (t === 'rpc/crm_email_verified') return json(false);
  if (p === '/auth/v1/otp') { calls.push({ m, p: 'otp', body }); return json({}); }
  if (t === 'leads') return json(M.leads);
  if (t === 'appointments') return json(u.searchParams.get('status') === 'eq.completed' ? [] : M.appts);
  if (t === 'availability_blocks') return json(M.blocks);
  if (t === 'clinics') return json(M.clinics);
  if (t === 'crm_feedback') return m === 'GET' ? json(FB) : json(undefined, 204);
  if (t === 'rpc/crm_create_lead') {
    const dup = M.leads.find((l) => l.phone === body.p_phone); if (dup) return json({ duplicate: true, id: dup.id, name: dup.name });
    const l = { ...M.leads[0], id: 'a0000000-0000-4000-8000-0000000009' + (10 + M.leads.length), name: body.p_name, phone: body.p_phone, source: body.p_source, service: body.p_service, branch: body.p_branch || 'egypt', status: 'new', created_at: new Date().toISOString(), answers: {}, photo_paths: [], campaign_id: null, attribution: {} };
    M.leads.unshift(l); return json({ duplicate: false, id: l.id });
  }
  if (t === 'clinic_hours') return json(M.hours);
  if (['clinic_closures', 'lead_photos', 'lead_events', 'lead_imports'].includes(t)) return json([]);
  if (t === 'campaigns') return json(M.campaigns);
  if (t === 'campaign_report') return json(M.report);
  if (t === 'rpc/crm_availability') return json(M.clinics.find((c) => c.branch === body.p_branch).scheduling === 'blocks' ? M.blockSlots(body.p_branch) : M.availability(body.p_branch, body.p_from, body.p_days));
  if (t === 'rpc/crm_block_slots') return json(M.blockSlots(body.p_branch, body.p_kind));
  if (t === 'rpc/crm_block_save') {
    if (body.p_kind === 'operation' && body.p_branch === 'rehab') return json({ code: 'P0001', message: 'OPERATION_LOCATION' }, 400);
    const row = { id: body.p_id || 'k' + Date.now() + '-0000-4000-8000-000000000000', branch: body.p_branch, kind: body.p_kind, starts_at: M.cairo(body.p_day, body.p_start), ends_at: M.cairo(body.p_day, body.p_end), slot_minutes: body.p_slot_minutes, capacity: body.p_capacity, note: body.p_note };
    const i = M.blocks.findIndex((b) => b.id === row.id); if (i >= 0) M.blocks[i] = row; else M.blocks.push(row);
    return json(row.id);
  }
  if (t === 'rpc/crm_block_delete') { const i = M.blocks.findIndex((b) => b.id === body.p_id); M.blocks.splice(i, 1); return json(null); }
  if (t === 'rpc/crm_blocks_copy_week') return json(3);
  if (t === 'rpc/crm_log_contact') {
    const l = M.leads.find((x) => x.id === body.p_lead); l.status = body.p_outcome;
    if (body.p_outcome === 'booked') { const s = M.blockSlots(body.p_branch, body.p_kind).find((x) => x.slot_start === body.p_appt_start); M.appts.push({ id: 'b0000000-0000-4000-8000-0000000009' + (10 + M.appts.length), lead_id: l.id, branch: body.p_branch, kind: body.p_kind, block_id: s?.block_id, starts_at: body.p_appt_start, ends_at: s?.slot_end, service: l.service, status: 'scheduled' }); }
    return json({ status: body.p_outcome });
  }
  if (t === 'rpc/crm_appointment_update') { const a = M.appts.find((x) => x.id === body.p_id); if (body.p_action === 'reschedule') a.starts_at = body.p_start; return json({ status: 'scheduled' }); }
  if (t.startsWith('rpc/')) return json(null);
  if (t === 'postop_followups') return json([]);
  if (t === 'conversations') return json(typeof CONVS !== 'undefined' ? CONVS : []);
  return json({ message: 'unmocked ' + p }, 404);
}
M.clinics.find((c) => c.branch === 'turkey').active = false;
const FB = [{ id: 'f1', created_at: new Date().toISOString(), author_name: 'Mariam Adel', role: 'coordinator', page: 'schedule', body: 'Thursday shows no operation times at Sheraton', done_at: null }];
M.leads.find((l) => l.branch === 'egypt' && l.status === 'new').review_status = 'approved';  // operations are bookable only after the doctor's approval
const browser = await chromium.launch();
async function page(w, h, lang = 'ar') {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, locale: lang === 'ar' ? 'ar-SA' : 'en-GB', timezoneId: 'Africa/Cairo' });
  await ctx.addInitScript((l) => { try { localStorage.setItem('crm-lang', l); } catch {} }, lang);
  const pg = await ctx.newPage();
  await pg.routeWebSocket(/realtime/, () => {});  // live updates: keep the socket local in tests
  // this suite tests the first-login steps: run them even while config.firstLoginSteps is paused
  await pg.route('**/assets/config.js*', async (r) => { const res = await r.fetch(); r.fulfill({ response: res, body: (await res.text()).replace('firstLoginSteps: false', 'firstLoginSteps: true') }); });
  pg.on('console', (msg) => { if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`); });
  pg.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  await pg.route(SB + '/**', mock);
  return pg;
}
const shot = (pg, name) => pg.screenshot({ path: OUT + name + '.png' });
const check = (c, label) => { console.log((c ? 'PASS ' : 'FAIL ') + label); if (!c) errors.push('FAIL ' + label); };
const login = async (pg, email) => { await pg.goto(BASE); await pg.waitForSelector('#login'); await pg.fill('#em', email); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]'); await pg.waitForSelector('.tabs'); };
const last = (name) => [...calls].reverse().find((c) => c.p.endsWith(name));

// ---------- doctor: schedule is the first tab ----------
let pg = await page(1366, 860, 'ar');
await login(pg, 'dr.ozkan@clinic.test');
const tabs = await pg.$$eval('.tab', (b) => b.map((x) => x.dataset.view));
check(tabs[0] === 'schedule', 'doctor first tab = schedule (' + tabs.join(',') + ')');
await pg.waitForSelector('.wk');
if (await pg.locator('.blk').count() < 2) { await pg.click('#schNext'); await pg.waitForTimeout(200); }  // blocks dated tomorrow can fall in next week (Sat start)
check(await pg.locator('.blk').count() >= 2, 'week shows blocks');
await shot(pg, '50-doctor-schedule-ar');
await pg.click('#schAdd'); await pg.waitForSelector('#blf');
await pg.click('[data-bkind="operation"]');
check(await pg.locator('[data-bloc="rehab"][disabled]').count() === 1, 'operation disables Rehab');
check(await pg.locator('#bslotf').isHidden(), 'operation hides slot length');
await pg.fill('#bday', M.ymdAdd(3)); await pg.fill('#bs', '09:00'); await pg.fill('#be', '15:00'); await pg.fill('#bcap', '1');
await shot(pg, '51-block-modal-op-ar');
await pg.click('#bsave'); await pg.waitForTimeout(400);
const sv = last('crm_block_save');
check(sv?.body.p_branch === 'sheraton' && sv.body.p_kind === 'operation' && sv.body.p_slot_minutes === null && sv.body.p_start === '09:00', 'block save payload ' + JSON.stringify(sv?.body));
await pg.click('[data-block="k0000000-0000-4000-8000-000000000001"]'); await pg.waitForSelector('#blf');
check(/1/.test(await pg.textContent('.modal__h p')), 'edit modal shows existing bookings notice');
await pg.click('[data-close]');
pg.once('dialog', (d) => d.accept());
await pg.click('#schCopy'); await pg.waitForTimeout(300);
check(last('crm_blocks_copy_week')?.body.p_group === 'egypt', 'copy week sends egypt group');
await pg.close();

// ---------- egypt coordinator: booking flow ----------
pg = await page(1366, 860, 'ar');
await login(pg, 'mariam@clinic.test');
const ctabs = await pg.$$eval('.tab', (b) => b.map((x) => x.dataset.view));
check(ctabs.includes('schedule') && !ctabs.includes('settings'), 'coordinator sees schedule tab');
await pg.click('[data-view="schedule"]'); await pg.waitForSelector('.wk');
check(await pg.locator('#schAdd').count() === 0 && await pg.locator('button.blk').count() === 0, 'coordinator schedule is read-only');
const egLead = M.leads.find((l) => l.branch === 'egypt' && l.status === 'new');
await pg.evaluate(() => { location.hash = ''; });
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${egLead.id}"]`); await pg.waitForSelector('#logBtn');
await pg.click('#logBtn'); await pg.waitForSelector('#ocf');
await pg.click('[data-outcome="booked"]'); await pg.waitForSelector('#odays .day');
check(await pg.locator('[data-kind]').count() === 2, 'kind selector shown');
check(await pg.locator('#ohours').isHidden(), 'duration/date hidden for schedule branches');
check((await pg.locator('#oslots .slot[disabled]').count()) >= 1, 'booked 10:00 slot disabled');
await shot(pg, '52-book-consult-rehab-ar');
await pg.click('[data-kind="operation"]'); await pg.waitForTimeout(300);
check(await pg.locator('[data-loc="rehab"][disabled]').count() === 1 && (await pg.getAttribute('[data-loc="sheraton"]', 'aria-pressed')) === 'true', 'operation → Sheraton only');
await pg.waitForSelector('#oslots .slot--wide');
await pg.click('#oslots .slot:not([disabled])');
await pg.fill('#ocomment', 'Booked operation');
await shot(pg, '53-book-operation-ar');
await pg.click('#osave'); await pg.waitForTimeout(500);
const lc = last('crm_log_contact');
check(lc?.body.p_kind === 'operation' && lc.body.p_branch === 'sheraton' && !('p_appt_minutes' in lc.body) && !!lc.body.p_appt_start, 'booking payload ' + JSON.stringify(lc?.body));
await pg.close();

// ---------- admin: reschedule block appointment, team / import options, settings ----------
pg = await page(1366, 860, 'en');
await login(pg, 'admin@clinic.test');
await pg.evaluate(() => {});
await pg.click('[data-view="calendar"]'); await pg.waitForTimeout(500);
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${M.leads[2].id}"]`); await pg.waitForSelector('#drawer [data-appt]');
check(await pg.locator('#mvbr option').count() === 1, 'move-branch options = Egypt only while Türkiye is off');
await pg.click('#drawer [data-appt="b0000000-0000-4000-8000-000000000050"]'); await pg.waitForSelector('#apf');
await pg.click('[data-act="reschedule"]'); await pg.waitForSelector('#adays .day');
check(await pg.locator('#amin').count() === 0, 'no duration select for block reschedule');
const own = await pg.locator('#aslots .slot').first();
check((await own.isDisabled()) === false, 'own slot counts as free when rescheduling');
await pg.locator('#aslots .slot').nth(2).click();
await pg.fill('#acom', 'Patient asked later');
await shot(pg, '54-reschedule-en');
await pg.click('#asave'); await pg.waitForTimeout(400);
const au = last('crm_appointment_update');
check(au?.body.p_start && !('p_minutes' in au.body), 'reschedule payload ' + JSON.stringify(au?.body));
await pg.keyboard.press('Escape');
await pg.click('[data-view="team"]'); await pg.waitForTimeout(300);
await pg.click('#vbody [data-staff] td:first-child').catch(() => {});
await pg.waitForTimeout(300);
const opts = await pg.$$eval('#sbr option', (o) => o.map((x) => x.value));
check(JSON.stringify(opts) === JSON.stringify(['', 'egypt']), 'team branch options (Türkiye off) ' + JSON.stringify(opts));
await pg.keyboard.press('Escape'); await pg.evaluate(() => document.querySelectorAll('.modal-wrap').forEach((x) => x.remove()));
await pg.click('[data-view="settings"]'); await pg.waitForTimeout(300);
check(await pg.locator('form[data-clinic]').count() === 0, 'settings: Türkiye hours hidden while Türkiye is off');
await pg.click('[data-view="schedule"]'); await pg.waitForSelector('.wk');
await shot(pg, '55-admin-schedule-en');
await pg.close();

// ---------- egypt launch: add client, report, Türkiye hidden ----------
pg = await page(1366, 860, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="clients"]'); await pg.waitForSelector('#addBtn');
await pg.click('#addBtn'); await pg.waitForSelector('#alf');
await pg.fill('#aln', 'سارة محمود'); await pg.fill('#alp', '٠١٠٩٨٧٦٥٤٣٢'); await pg.click('[data-src="phone"]'); await pg.selectOption('#als', 'prp-hair-treatment');
check(await pg.locator('#alb').count() === 0, 'sales: no team selector');
check(JSON.stringify(await pg.$$eval('[data-src]', (b) => b.map((x) => x.dataset.src))) === '["whatsapp","instagram","facebook","phone","walk_in","referral","other"]', 'sources: every channel');
await shot(pg, '60-add-client-ar');
await pg.click('#alsave'); await pg.waitForSelector('#drawer.open');
const cl = last('crm_create_lead');
check(cl?.body.p_phone === '+201098765432' && cl.body.p_source === 'phone' && cl.body.p_service === 'prp-hair-treatment', 'create payload ' + JSON.stringify(cl?.body));
check((await pg.textContent('.dr__nm')).includes('سارة محمود'), 'new client drawer opens');
await pg.click('#drx'); await pg.waitForTimeout(350);
await pg.click('#addBtn'); await pg.waitForSelector('#alf');
await pg.fill('#aln', 'Dup'); await pg.fill('#alp', '01098765432'); await pg.click('#alsave'); await pg.waitForSelector('#alopen');
check((await pg.textContent('#aldup')).includes('سارة'), 'duplicate warning names existing client');
await pg.click('#alopen'); await pg.waitForSelector('#drawer.open');
await pg.click('#drx'); await pg.waitForTimeout(350);
await pg.click('#userBtn'); await pg.click('#report'); await pg.waitForSelector('#rpf');
await pg.fill('#rpt', 'لا يظهر زر الحجز'); await pg.click('#rpsave'); await pg.waitForTimeout(400);
check(last('crm-daily')?.body.action === 'feedback' && last('crm-daily').body.page === 'clients', 'report sent with page');
await pg.close();
pg = await page(1366, 860, 'en');
await login(pg, 'admin@clinic.test');
check(!(await pg.$$eval('#fclinic option', (o) => o.map((x) => x.value))).includes('turkey'), 'admin filter hides Türkiye');
await pg.click('[data-view="calendar"]'); await pg.waitForTimeout(300);
check(!(await pg.$$eval('#calBranch option', (o) => o.map((x) => x.value))).includes('turkey'), 'calendar hides Türkiye');
await pg.click('[data-view="settings"]'); await pg.waitForSelector('.fb');
check(await pg.locator('form[data-clinic]').count() === 0 && await pg.locator('.fb [data-fb]').count() >= 1, 'settings: reports panel, no Türkiye hours');
await shot(pg, '61-settings-reports-en');
await pg.click('[data-view="clients"]'); await pg.click('#addBtn'); await pg.waitForSelector('#alf');
check(await pg.locator('#alb').count() === 0, 'admin: one live team → no team selector');
await pg.close();

// ---------- first login: backup personal email (clinic email stays the login) ----------
const hanife = M.staff.find((x) => x.user_id === M.NEWBIE);
pg = await page(1366, 860, 'ar');
await pg.goto(BASE); await pg.waitForSelector('#login'); await pg.fill('#em', 'hanife@eliteplusclinic.com'); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('#bkf');
check(await pg.locator('.tabs').count() === 0, 'backup-email step shown before the CRM (mailbox check off)');
await shot(pg, '62-backup-email-ar');
await pg.fill('#bkm', 'hanife@eliteplusclinic.com'); await pg.click('#bkf button[type=submit]'); await pg.waitForTimeout(300);
check((await pg.textContent('#bkerr')).length > 5, 'clinic address refused as backup: ' + await pg.textContent('#bkerr'));
await pg.fill('#bkm', 'Hanife.Personal@Gmail.com'); await pg.click('#bkf button[type=submit]'); await pg.waitForSelector('#bcf');
check(last('crm-admin')?.body?.email === 'hanife.personal@gmail.com', 'backup_start with the personal email (lower-cased)');
await shot(pg, '63-backup-code-ar');
await pg.fill('#bcode', '000000'); await pg.click('#bcf button[type=submit]'); await pg.waitForTimeout(300);
check((await pg.textContent('#bcerr')).length > 3, 'wrong code refused');
await pg.fill('#bcode', '123456'); await pg.click('#bcf button[type=submit]'); await pg.waitForSelector('.tabs');
check(!!hanife.backup_email_at, 'right code → backup confirmed, CRM opens');
await pg.close();

// mail service not configured yet: the address is saved and the CRM opens
Object.assign(hanife, { backup_email: null, backup_email_at: null }); MAILER = false;
pg = await page(1366, 860, 'ar');
await pg.goto(BASE); await pg.waitForSelector('#login'); await pg.fill('#em', 'hanife@eliteplusclinic.com'); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('#bkf'); await pg.fill('#bkm', 'hanife.p@gmail.com'); await pg.click('#bkf button[type=submit]'); await pg.waitForSelector('.tabs');
check(hanife.backup_email === 'hanife.p@gmail.com' && !hanife.backup_email_at, 'no mail server: backup saved unverified, no lock-out');
await pg.close();
MAILER = true; hanife.backup_email_at = new Date().toISOString();

// clinic mailbox check switched on (config.mailboxConfirm = true)
hanife.personal_email_at = null;
pg = await page(1366, 860, 'ar');
await pg.route('**/assets/config.js*', async (r) => { const res = await r.fetch(); const txt = (await res.text()).replace('mailboxConfirm: false', 'mailboxConfirm: true'); r.fulfill({ response: res, body: txt }); });
await pg.goto(BASE); await pg.waitForSelector('#login'); await pg.fill('#em', 'hanife@eliteplusclinic.com'); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('#essend');
check((await pg.textContent('.auth__card')).includes('hanife@eliteplusclinic.com'), 'mailbox step shows the clinic login email');
await pg.click('#essend'); await pg.waitForSelector('#esdone');
const otp = calls.filter((c) => c.p === 'otp').pop();
check(otp?.body.email === 'hanife@eliteplusclinic.com' && otp.body.create_user === false, 'one-time link to the clinic mailbox, no sign-up ' + JSON.stringify(otp?.body));
await pg.click('#esdone'); await pg.waitForTimeout(300);
check((await pg.textContent('#eserr')).length > 5, 'continue refused until link opened');
hanife.personal_email_at = new Date().toISOString();
await pg.click('#esdone'); await pg.waitForSelector('.tabs');
check(true, 'after the clinic mailbox is confirmed the CRM opens');
await pg.close();

// forgot password → backup email
pg = await page(1366, 860, 'ar');
await pg.goto(BASE); await pg.waitForSelector('#login'); await pg.click('#forgot').catch(() => {}); await pg.waitForSelector('#fg');
await pg.fill('#fem', 'hanife@eliteplusclinic.com'); await pg.click('#fgbackup'); await pg.waitForTimeout(400);
check(last('crm-admin')?.body?.action === 'recover_backup' && last('crm-admin').body.email === 'hanife@eliteplusclinic.com', 'reset link to backup email requested');
check(await pg.isVisible('#fgok'), 'neutral confirmation shown');
await shot(pg, '64-forgot-backup-ar');
await pg.close();

// ---------- team: schedule right ----------
pg = await page(1366, 860, 'en');
await login(pg, 'admin@clinic.test');
await pg.click('[data-view="team"]'); await pg.waitForSelector('[data-staff]');
check((await pg.textContent('#vbody')).includes('Doctor schedule'), 'team list marks the schedule editor');
await pg.click(`[data-staff="${M.staff.find((x) => x.role === 'coordinator').user_id}"] td:first-child`); await pg.waitForSelector('#ssch');
await pg.check('#ssch'); await pg.locator('.modal__f button[type=submit]').click();
await pg.waitForTimeout(400);
const up = [...calls].reverse().find((c) => c.p.endsWith('crm-admin') && c.body?.action === 'update');
check(up?.body.can_schedule === true, 'team update sends can_schedule ' + JSON.stringify(up?.body));
await pg.close();

// ---------- phone ----------
pg = await page(390, 844, 'ar');
await login(pg, 'dr.ozkan@clinic.test'); await pg.waitForSelector('.wk');
const sw = await pg.evaluate(() => document.documentElement.scrollWidth);
check(sw <= 392, 'phone: no page horizontal scroll (' + sw + ')');
await shot(pg, '56-phone-schedule-ar');
await browser.close();
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'ALL OK');
