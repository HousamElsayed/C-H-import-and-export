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
let who = M.ADMIN; let tgChecks = 0;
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
  if (p === '/functions/v1/crm-admin' && body?.action === 'set_my_email') {
    if (/@eliteplusclinic\.com$/.test(body.email)) return json({ error: 'PERSONAL_EMAIL_REQUIRED' }, 400);
    const me = M.staff.find((x) => x.user_id === who); me.email = body.email; return json({ ok: true, email: body.email });
  }
  if (p === '/functions/v1/crm-admin' && body?.action === 'erase_patient') { const i = M.leads.findIndex((x) => x.id === body.lead_id); M.leads.splice(i, 1); return json({ ok: true, records: 1, files: 2 }); }
  if (p === '/functions/v1/crm-daily' && body?.action === 'tg_link_start') return json({ url: 'https://t.me/EliteplusCrmBot?start=abc123', bot: 'EliteplusCrmBot' });
  if (p === '/functions/v1/crm-daily' && body?.action === 'tg_link_check') { tgChecks++; return json({ linked: tgChecks > 1 }); }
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
  if (t === 'rpc/crm_client_profile') {
    const l = M.leads.find((x) => x.id === body.p_lead); Object.assign(l, { category: body.p_category, service: body.p_service, age_range: body.p_age, gender: body.p_gender, preferred_month: body.p_month, answers: { ...(l.answers || {}), goal: body.p_goal, prior: body.p_prior, ...(body.p_stage ? { stage: body.p_stage } : {}) }, profile_at: new Date().toISOString(), status: ['new', 'contacted'].includes(l.status) ? 'qualified' : l.status, consent_given: true });
    return json({ ok: true });
  }
  if (t === 'rpc/crm_review_request') { const l = M.leads.find((x) => x.id === body.p_lead); Object.assign(l, { review_status: 'pending', review_requested_at: new Date().toISOString(), review_requested_by: who }); return json({ ok: true }); }
  if (t === 'rpc/crm_review_decide') { const l = M.leads.find((x) => x.id === body.p_lead); Object.assign(l, { review_status: body.p_decision, reviewed_at: new Date().toISOString(), reviewed_by: who, review_note: body.p_note }); return json({ ok: true }); }
  if (t === 'rpc/crm_previous_assign') { let n = 0; for (const id of body.p_leads) { const l = M.leads.find((x) => x.id === id); if (l && l.status === 'cold') { Object.assign(l, { status: 'new', assigned_to: body.p_user, window_start: new Date().toISOString(), cold_at: null }); n++; } } return json(n); }
  if (t === 'rpc/crm_lead_reactivate') { const l = M.leads.find((x) => x.id === body.p_lead); Object.assign(l, { status: 'contacted', window_start: new Date().toISOString(), cold_at: null }); return json({ ok: true }); }
  if (t === 'rpc/crm_create_lead') {
    const dup = M.leads.find((l) => l.phone === body.p_phone); if (dup) return json({ duplicate: true, id: dup.id, name: dup.name });
    const l = { ...M.leads[0], id: 'a0000000-0000-4000-8000-0000000009' + (10 + M.leads.length), name: body.p_name, phone: body.p_phone, source: body.p_source, service: body.p_service, branch: body.p_branch || 'egypt', status: 'new', created_at: new Date().toISOString(), answers: {}, photo_paths: [], campaign_id: null, attribution: {} };
    M.leads.unshift(l); return json({ duplicate: false, id: l.id });
  }
  if (t === 'clinic_hours') return json(M.hours);
  if (t === 'lead_events') return json(m === 'GET' ? EVENTS.filter((e) => u.searchParams.get('lead_id') === 'eq.' + e.lead_id) : undefined, m === 'GET' ? 200 : 201);
  if (['clinic_closures', 'lead_photos', 'lead_imports'].includes(t)) return json([]);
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
const browser = await chromium.launch();
async function page(w, h, lang = 'ar') {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, locale: lang === 'ar' ? 'ar-SA' : 'en-GB', timezoneId: 'Africa/Cairo' });
  await ctx.addInitScript((l) => { try { localStorage.setItem('crm-lang', l); } catch {} }, lang);
  const pg = await ctx.newPage();
  await pg.routeWebSocket(/realtime/, () => {});  // live updates: keep the socket local in tests
  pg.on('console', (msg) => { if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`); });
  pg.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  await pg.route(SB + '/**', mock);
  return pg;
}
const shot = (pg, name) => pg.screenshot({ path: OUT + name + '.png' });
const check = (c, label) => { console.log((c ? 'PASS ' : 'FAIL ') + label); if (!c) errors.push('FAIL ' + label); };
const login = async (pg, email) => { await pg.goto(BASE); await pg.waitForSelector('#login'); await pg.fill('#em', email); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]'); await pg.waitForSelector('.tabs'); };
const last = (name) => [...calls].reverse().find((c) => c.p.endsWith(name));


let pg;
// ---------- data for this suite ----------
const AHMED = '88888888-8888-4888-8888-888888888888';
M.staff.push({ user_id: AHMED, email: 'ahmed.personal@gmail.com', full_name: 'Dr. Ahmed Hegazy', role: 'admin', branch: null, active: true, must_change_password: false, personal_email_at: '2026-12-01T00:00:00Z', backup_email_at: '2026-12-01T00:00:00Z', can_schedule: true, can_see_previous: true, telegram_chat_id: null });
M.staff.find((x) => x.user_id === M.DOC).can_schedule = false;
const L0 = M.leads.find((l) => l.branch === 'egypt' && l.status === 'new');
Object.assign(L0, { name: 'Karim Lead', profile_at: null, review_status: null, answers: {}, category: null, service: null, window_start: new Date(Date.now() - 80 * 864e5).toISOString() });
const L1 = M.leads.find((l) => l.branch === 'egypt' && l.id !== L0.id && !['booked'].includes(l.status));
Object.assign(L1, { name: 'Omar Pending', status: 'qualified', profile_at: new Date().toISOString(), review_status: 'pending', review_requested_at: new Date(Date.now() - 3 * 3600e3).toISOString(), review_requested_by: M.staff.find((x) => x.full_name === 'Mariam Adel').user_id, window_start: new Date().toISOString() });
const L2 = M.leads.find((l) => ![L0.id, L1.id].includes(l.id) && l.branch === 'egypt');
const L3 = M.leads.find((l) => ![L0.id, L1.id, L2.id].includes(l.id) && l.branch === 'egypt');
Object.assign(L3, { name: 'Old Import', status: 'cold', source: 'import', assigned_to: null, cold_at: new Date(Date.now() - 864e5).toISOString(), answers: { import: { file: 'old-leads.xlsx' } } });
Object.assign(L2, { name: 'Cold Person', status: 'cold', cold_at: new Date(Date.now() - 5 * 864e5).toISOString(), window_start: new Date(Date.now() - 95 * 864e5).toISOString() });
const EVENTS = [1, 2, 3].map((i) => ({ id: 900 + i, lead_id: L0.id, created_at: new Date(Date.now() - i * 3600e3).toISOString(), author_name: 'Mariam Adel', kind: 'call', body: 'no answer ' + i, meta: { outcome: 'no_answer' } }));
const errorsBefore = () => errors.length;

// ---------- sales: lead → client profile → doctor ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${L0.id}"]`); await pg.waitForSelector('#profBtn');
check((await pg.textContent('#drawer')).includes('باقي 10 يوم'), '90-day window shows days left');
await pg.click('#logBtn'); await pg.waitForSelector('#ocf');
check(await pg.isDisabled('[data-outcome="no_answer"]'), '4th no-answer blocked after 3');
await pg.click('[data-outcome="booked"]'); await pg.waitForTimeout(300);
check(await pg.isDisabled('[data-kind="operation"]'), 'operation booking locked without approval');
await shot(pg, '70-outcome-limits-ar');
await pg.click('#ocf ~ .modal__f [data-close], .modal__f [data-close]'); await pg.waitForTimeout(200);
await pg.click('#profBtn'); await pg.waitForSelector('#prf');
await pg.click('[data-seg="category"] [data-v="transplant"]'); await pg.selectOption('#prsvc', 'hair-transplant');
await pg.click('[data-seg="goal"] [data-v="improve_appearance"]'); await pg.click('[data-seg="prior"] [data-v="no"]');
await pg.click('[data-seg="age"] [data-v="25–34"]'); await pg.click('[data-seg="gender"] [data-v="male"]');
await pg.click('[data-stage="norwood-4"]'); await pg.selectOption('#prmonth', { index: 2 });
await pg.uncheck('#prconsent'); await pg.click('#prsave'); await pg.waitForTimeout(200);
check((await pg.textContent('#prerr')).length > 5, 'consent required before saving');
await pg.check('#prconsent');
await shot(pg, '71-client-profile-ar');
await pg.click('#prsave'); await pg.waitForSelector('#revReq');
const pf = last('crm_client_profile');
check(pf?.body.p_service === 'hair-transplant' && pf.body.p_stage === 'norwood-4' && pf.body.p_age === '25–34' && pf.body.p_consent === true, 'profile payload ' + JSON.stringify(pf?.body));
await pg.click('#revReq'); await pg.waitForTimeout(400);
check(last('crm_review_request')?.body.p_lead === L0.id, 'case sent to doctor');
check((await pg.textContent('#drawer')).includes('بانتظار'), 'drawer shows waiting for doctor');
await shot(pg, '72-waiting-doctor-ar');
await pg.close();

// ---------- doctor (Dr. Ahmed): cases tab, decide ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'ahmed.personal@gmail.com');
const dtabs = await pg.$$eval('.tab', (b) => b.map((x) => x.dataset.view));
check(dtabs[0] === 'schedule' && dtabs[1] === 'cases', 'Dr. Ahmed: schedule then cases tabs ' + dtabs.join(','));
await pg.click('[data-view="cases"]'); await pg.waitForTimeout(300);
check((await pg.textContent('#badge-cases')) === '2', 'cases badge counts pending');
check(await pg.locator('#tgFromCases').count() === 1, 'Telegram connect hint shown');
await shot(pg, '73-cases-ar');
await pg.click(`[data-lead="${L1.id}"]`); await pg.waitForSelector('[data-decide]');
await pg.click('[data-decide="approved"]'); await pg.waitForTimeout(200);
check((await pg.textContent('#revErr')).length > 3, 'decision needs a note');
await pg.fill('#revNote', 'FUE ~3000 grafts, good donor area'); await pg.click('[data-decide="approved"]'); await pg.waitForTimeout(400);
const dc = last('crm_review_decide');
check(dc?.body.p_decision === 'approved' && dc.body.p_lead === L1.id, 'decision payload ' + JSON.stringify(dc?.body));
await shot(pg, '74-decided-ar');
await pg.click('#drx'); await pg.waitForTimeout(300);
await pg.click('#userBtn'); await pg.click('#tglink'); await pg.waitForSelector('#tgcheck');
await pg.click('#tgcheck'); await pg.waitForTimeout(300);
check((await pg.textContent('#tgerr')).length > 5, 'telegram: not linked until Start pressed');
await pg.click('#tgcheck'); await pg.waitForTimeout(400);
check(await pg.locator('#tgcheck').count() === 0, 'telegram linked');
await pg.close();

// ---------- sales sees the reply, books the operation; cold leads ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
check((await pg.textContent('#vbody')).includes('Omar Pending'), 'overview: doctor replies panel lists the approved case');
await shot(pg, '75-doctor-replies-ar');
await pg.click(`#vbody [data-lead="${L1.id}"]`); await pg.waitForSelector('#logBtn');
await pg.click('#logBtn'); await pg.click('[data-outcome="booked"]'); await pg.waitForTimeout(300);
check(!(await pg.isDisabled('[data-kind="operation"]')), 'operation unlocked after approval');
await pg.keyboard.press('Escape'); await pg.evaluate(() => document.querySelectorAll('.modal-wrap').forEach((x) => x.remove()));
await pg.click('#drx'); await pg.waitForTimeout(300);
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
check(!(await pg.textContent('#vbody')).includes('Cold Person'), 'previous client hidden from sales lists');
check(await pg.locator('[data-view="cold"]').count() === 0, 'sales has no Previous clients tab');
await pg.click('[data-view="clients"]'); await pg.click('#addBtn'); await pg.waitForSelector('#alf');
check(JSON.stringify(await pg.$$eval('[data-src]', (b) => b.map((x) => x.dataset.src))) === JSON.stringify(['whatsapp', 'instagram', 'facebook', 'phone', 'walk_in', 'referral', 'other']), 'new lead: all channels');
await pg.close();

// ---------- Dr. Ahmed: Previous clients → assign to sales ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'ahmed.personal@gmail.com');
await pg.click('[data-view="cold"]'); await pg.waitForSelector('table.prev');
check((await pg.textContent('.tab[data-view="cold"]')).includes('عملاء سابقين'), 'tab named «عملاء سابقين»');
check((await pg.textContent('#vbody')).includes('Old Import') && (await pg.textContent('#vbody')).includes('old-leads.xlsx'), 'imported old lead listed with its file');
await pg.click('#prevGo'); await pg.waitForTimeout(200);
check(!calls.some((c) => c.p.endsWith('crm_previous_assign')), 'assign needs a selection');
await pg.check(`[data-sel="${L2.id}"]`); await pg.check(`[data-sel="${L3.id}"]`);
check((await pg.textContent('#prevCount')).includes('2'), 'selection counter');
await pg.selectOption('#prevTo', M.staff.find((x) => x.full_name === 'Mariam Adel').user_id);
await shot(pg, '78-previous-clients-ar');
await pg.click('#prevGo'); await pg.waitForTimeout(500);
const pa = last('crm_previous_assign');
check(pa?.body.p_leads.length === 2 && pa.body.p_user === M.staff.find((x) => x.full_name === 'Mariam Adel').user_id, 'assign payload ' + JSON.stringify(pa?.body));
check(!(await pg.textContent('#vbody')).includes('Old Import'), 'assigned leads leave Previous clients');
await pg.close();
pg = await page(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
check((await pg.textContent('#vbody')).includes('Old Import'), 'Habiba sees the assigned lead as new');
await pg.close();

// ---------- idle sign-out ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.evaluate(() => localStorage.setItem('crm-last-active', String(Date.now() - 6 * 3600e3)));
await pg.reload(); await pg.waitForSelector('#login');
check(await pg.locator('#login').count() === 1 && await pg.locator('.auth__err').count() === 0, 'idle 6h → plain login screen, no message');
await login(pg, 'mariam@clinic.test');
check(await pg.locator('.tabs').count() === 1, 'can sign in again after idle sign-out');
await pg.close();

// ---------- admin: erase ----------
pg = await page(1366, 900, 'en');
await login(pg, 'admin@clinic.test');
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${L0.id}"]`); await pg.waitForSelector('#eraseBtn');
await pg.click('#eraseBtn'); await pg.waitForSelector('#erf');
await pg.fill('#erword', 'erase'); await pg.click('#ergo'); await pg.waitForTimeout(200);
check(!calls.some((c) => c.body?.action === 'erase_patient'), 'erase needs the exact confirmation word');
await pg.fill('#erword', 'ERASE'); await pg.click('#ergo'); await pg.waitForTimeout(500);
check(calls.some((c) => c.body?.action === 'erase_patient' && c.body.lead_id === L0.id), 'erase sent for the patient key');
await pg.close();

// ---------- quick add (Habiba) ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="clients"]'); await pg.waitForSelector('#qaf');
check((await pg.textContent('#addBtn')).includes('عميل جديد') && !(await pg.textContent('#addBtn')).includes('محتمل'), 'main button is «عميل جديد»');
await pg.fill('#qan', 'سلمى حسن'); await pg.fill('#qap', '٠١١٢٣٤٥٦٧٨٩'); await pg.press('#qap', 'Enter'); await pg.waitForTimeout(500);
const q1 = last('crm_create_lead');
check(q1?.body.p_phone === '+201123456789' && q1.body.p_source === 'whatsapp' && q1.body.p_name === 'سلمى حسن', 'quick add payload ' + JSON.stringify(q1?.body));
check((await pg.inputValue('#qan')) === '' && (await pg.textContent('#qalog')).includes('أُضيف'), 'box clears and logs the add');
await pg.fill('#qan', 'Again'); await pg.fill('#qap', '01123456789'); await pg.click('#qago'); await pg.waitForTimeout(500);
check((await pg.textContent('#qalog')).includes('مسجل من قبل'), 'duplicate shown in the log');
await pg.click('#qalist'); await pg.fill('#qat', 'منى علي - 010 2222 3333\nKarim, +20 100 444 5555\nبدون رقم\n01123456789 سلمى');
await pg.click('#qabulkgo'); await pg.waitForTimeout(1200);
const bulk = calls.filter((c) => c.p.endsWith('crm_create_lead')).slice(-3).map((c) => c.body.p_name + '|' + c.body.p_phone);
check(JSON.stringify(bulk) === JSON.stringify(['منى علي|+201022223333', 'Karim|+201004445555', 'سلمى|+201123456789']), 'bulk parse ' + JSON.stringify(bulk));
check((await pg.textContent('#qalog')).includes('لا يوجد رقم'), 'line without a number reported');
await shot(pg, '77-quick-add-ar');
await pg.close();

// ---------- phone ----------
pg = await page(390, 844, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${L1.id}"]`); await pg.waitForTimeout(500);
check(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'phone: drawer has no sideways scroll');
await shot(pg, '76-phone-client-ar');
await browser.close();
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'ALL OK');
