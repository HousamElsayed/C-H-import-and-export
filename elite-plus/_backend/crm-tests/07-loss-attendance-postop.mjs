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
  if (t === 'rpc/crm_appointment_update') { const a = M.appts.find((x) => x.id === body.p_id); if (body.p_action === 'reschedule') a.starts_at = body.p_start; if (body.p_action === 'complete') a.status = 'completed'; if (body.p_action === 'no_show') a.status = 'no_show'; return json({ status: 'scheduled' }); }
  if (t === 'postop_followups') return json(POSTOP);
  if (t === 'rpc/crm_loss_request') { const l = M.leads.find((x) => x.id === body.p_lead); Object.assign(l, { loss_status: 'pending', loss_reason: body.p_reason, loss_comment: body.p_comment, loss_requested_at: new Date().toISOString(), loss_requested_by: who }); return json({ ok: true }); }
  if (t === 'rpc/crm_loss_decide') { const l = M.leads.find((x) => x.id === body.p_lead); if (body.p_decision === 'confirm') Object.assign(l, { status: 'cold', loss_status: null }); else Object.assign(l, { loss_status: 'kept' }); Object.assign(l, { loss_decided_by: who, loss_decided_at: new Date().toISOString(), loss_note: body.p_note }); return json({ ok: true }); }
  if (t === 'rpc/crm_followup_done') { const f = POSTOP.find((x) => x.id === body.p_id); Object.assign(f, { done_at: new Date().toISOString(), done_name: 'Mariam Adel', note: body.p_note }); return json({ ok: true }); }
  if (t.startsWith('rpc/')) return json(null);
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
// ---------- data: loss approval, attendance, post-op follow-up ----------
const AHMED = '88888888-8888-4888-8888-888888888888';
M.staff.push({ user_id: AHMED, email: 'ahmed.personal@gmail.com', full_name: 'Dr. Ahmed Hegazy', role: 'admin', branch: null, active: true, must_change_password: false, personal_email_at: '2026-12-01T00:00:00Z', backup_email_at: '2026-12-01T00:00:00Z', can_schedule: true, can_see_previous: true });
M.staff.find((x) => x.user_id === M.DOC).can_schedule = false;
const H = 3600e3, DD = 864e5, iso = (t) => new Date(t).toISOString();
const ymdLocal = (t) => { const d = new Date(t + 2 * H); return d.toISOString().slice(0, 10); };
const mk = (id, o) => { const l = { ...M.leads[0], id, branch: 'egypt', assigned_to: M.EG || M.staff.find((s) => s.email === 'mariam@clinic.test').user_id, created_at: iso(Date.now() - 5 * DD), window_start: iso(Date.now() - 5 * DD), first_response_at: iso(Date.now() - 4 * DD), profile_at: iso(Date.now() - 4 * DD), review_status: null, next_follow_up: null, loss_status: null, noshow_at: null, photo_paths: [], answers: {}, ...o }; M.leads.push(l); return l; };
const LA = mk('a0000000-0000-4000-8000-0000000007a1', { name: 'Loss Candidate', status: 'contacted' });
const LB = mk('a0000000-0000-4000-8000-0000000007a2', { name: 'NoShow Person', status: 'booked', noshow_at: iso(Date.now() - 3 * H) });
const LK = mk('a0000000-0000-4000-8000-0000000007a3', { name: 'Kept Person', status: 'contacted', loss_status: 'kept', loss_decided_by: AHMED, loss_decided_at: iso(Date.now() - H), loss_note: 'Call again after the holiday' });
const LC = mk('a0000000-0000-4000-8000-0000000007a4', { name: 'Attend Person', status: 'booked', review_status: 'approved' });
const LD = mk('a0000000-0000-4000-8000-0000000007a5', { name: 'PostOp Patient', status: 'booked' });
const AP = { id: 'b0000000-0000-4000-8000-0000000007b1', lead_id: LC.id, branch: 'sheraton', kind: 'operation', block_id: null, starts_at: iso(Date.now() - 9 * H), ends_at: iso(Date.now() - H), service: 'hair-transplant', status: 'confirmed' };
M.appts.push(AP);
const opDay = ymdLocal(Date.now() - 9 * DD);
const POSTOP = [['1w', 7], ['1m', 30], ['3m', 91], ['6m', 182]].map(([cp, n], i) => ({ id: 'e0000000-0000-4000-8000-00000000000' + i, lead_id: LD.id, appointment_id: null, op_date: opDay, checkpoint: cp, due_on: ymdLocal(Date.now() + (n - 9) * DD), done_at: null, done_by: null, done_name: null, note: null }));
const EVENTS = [];

// ---------- sales (Mariam) ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.waitForTimeout(300);
const ov = await pg.textContent('#vbody');
check(ov.includes('لم يحضر — اتصال مطلوب الآن') && ov.includes('NoShow Person'), 'overview: no-show panel lists the patient');
check(ov.includes('تسجيل الحضور') && ov.includes('Attend Person'), 'overview: ended appointment waits for attendance');
check(ov.includes('الطبيب رفض الإغلاق') && ov.includes('Kept Person'), 'overview: doctor kept-lead panel');
check(ov.includes('متابعات بعد العملية مستحقة') && ov.includes('PostOp Patient'), 'overview: post-op due panel');
check(await pg.isVisible('#badge-postop'), 'post-op tab badge visible');
await shot(pg, '80-overview-attention-ar');

// post-op tab
await pg.click('[data-view="postop"]'); await pg.waitForTimeout(300);
const pt = await pg.textContent('#vbody');
check(pt.includes('بعد أسبوع') && pt.includes('بعد 6 أشهر') && pt.includes('متأخرة 2 يوم'), 'post-op tab: 4 checkpoints, first overdue 2 days');
await shot(pg, '81-postop-tab-ar');
await pg.click(`[data-podone="${POSTOP[0].id}"]`); await pg.waitForSelector('#pof');
check(await pg.isDisabled('#posave'), 'post-op done needs a note');
await pg.fill('#ponote', 'Healing well, no infection'); await pg.click('#posave'); await pg.waitForTimeout(400);
check(last('crm_followup_done')?.body?.p_id === POSTOP[0].id, 'crm_followup_done called for the checkpoint');
check(!(await pg.textContent('#vbody')).includes('متأخرة 2 يوم'), 'post-op: done checkpoint leaves the open list');

// loss request
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${LA.id}"]`); await pg.waitForSelector('#logBtn');
await pg.click('#logBtn'); await pg.waitForSelector('#ocf');
check((await pg.textContent('[data-outcome="lost"]')).includes('طلب إغلاق'), 'sales: lost button is a close request');
await pg.click('[data-outcome="lost"]');
check((await pg.textContent('#ochint')).includes('د. أحمد'), 'sales: hint says the doctor decides');
await pg.selectOption('#oreason', 'price'); await pg.fill('#ocomment', 'Says the price is too high, compared 2 clinics');
await shot(pg, '82-loss-request-ar');
await pg.click('#osave'); await pg.waitForTimeout(500);
const lr = last('crm_loss_request');
check(lr?.body?.p_reason === 'price' && lr.body.p_comment.startsWith('Says'), 'crm_loss_request called with reason + comment');
check(!calls.some((c) => c.p.endsWith('crm_log_contact') && c.body?.p_lead === LA.id), 'crm_log_contact not used for the sales loss');
check((await pg.textContent('#drawer')).includes('بانتظار قرار الطبيب'), 'drawer shows the pending close request');
await shot(pg, '83-loss-pending-drawer-ar');
await pg.click('#logBtn'); await pg.waitForSelector('#ocf');
check(await pg.isDisabled('[data-outcome="lost"]'), 'second close request blocked while pending');
await pg.click('[data-close]'); await pg.waitForTimeout(200);
await pg.click('#drx'); await pg.waitForTimeout(300);

// kept lead
await pg.click(`[data-lead="${LK.id}"]`); await pg.waitForTimeout(400);
check((await pg.textContent('#drawer')).includes('Call again after the holiday'), 'drawer shows the doctor’s keep note');
await pg.click('#drx'); await pg.waitForTimeout(300);

// attendance
await pg.click('[data-view="overview"]'); await pg.waitForTimeout(300);
await pg.click(`#vbody [data-appt="${AP.id}"]`); await pg.waitForSelector('#apf');
check((await pg.textContent('[data-act="complete"]')).includes('تم الحضور'), 'appointment: "showed up" action');
await pg.click('[data-act="complete"]'); await pg.fill('#acom', 'Operation done, 3200 grafts');
await pg.click('#asave'); await pg.waitForTimeout(400);
check(last('crm_appointment_update')?.body?.p_action === 'complete', 'attendance saved as complete');
check((await pg.textContent('body')).includes('متابعة ما بعد العملية'), 'toast: post-op follow-up started');
const fut = M.appts.find((a) => a.id === 'b0000000-0000-4000-8000-000000000050');
await pg.click('[data-view="calendar"]'); await pg.waitForTimeout(300);
await pg.evaluate((id) => { const b = document.createElement('button'); b.dataset.appt = id; b.id = 'tmpA'; document.querySelector('#vbody').appendChild(b); }, fut.id);
await pg.evaluate(() => document.querySelector('#tmpA').click()).catch(() => {});
await pg.waitForTimeout(300);
if (!(await pg.$('#apf'))) { await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300); await pg.click(`[data-lead="${fut.lead_id}"]`); await pg.waitForTimeout(400); await pg.click(`#drawer [data-appt="${fut.id}"]`); await pg.waitForSelector('#apf'); }
check(!(await pg.$('[data-act="complete"]')) && !(await pg.$('[data-act="no_show"]')), 'future appointment: no attendance buttons');
check((await pg.textContent('#apf')).includes('بعد بداية الموعد'), 'future appointment: hint shown');
await pg.close();

// ---------- doctor (Dr. Ahmed: admin + can_schedule) ----------
pg = await page(1366, 900, 'ar');
await login(pg, 'ahmed.personal@gmail.com');
await pg.click('[data-view="cases"]'); await pg.waitForTimeout(300);
check(await pg.isVisible('#badge-cases'), 'doctor: cases badge counts the close request');
check((await pg.textContent('#vbody')).includes('طلبات الإغلاق') && (await pg.textContent('#vbody')).includes('Loss Candidate'), 'doctor: close requests list');
await pg.click(`#vbody [data-lead="${LA.id}"]`); await pg.waitForSelector('[data-loss="confirm"]');
await pg.click('[data-loss="confirm"]');
check((await pg.textContent('#lossErr')).length > 3, 'doctor: decision needs a note');
await pg.fill('#lossNote', 'Discussed with Habiba — price, not a fit now');
await shot(pg, '84-doctor-loss-decision-ar');
await pg.click('[data-loss="confirm"]'); await pg.waitForTimeout(400);
const ld = last('crm_loss_decide');
check(ld?.body?.p_decision === 'confirm' && ld.body.p_note.startsWith('Discussed'), 'crm_loss_decide confirm sent');
await pg.click('#drx'); await pg.waitForTimeout(300);
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
const other = M.leads.find((l) => l.branch === 'egypt' && ['new', 'contacted', 'qualified'].includes(l.status) && !l.loss_status && l.id !== LA.id);
await pg.click(`[data-lead="${other.id}"]`); await pg.waitForSelector('#logBtn');
await pg.click('#logBtn'); await pg.waitForSelector('#ocf');
check(!(await pg.textContent('[data-outcome="lost"]')).includes('طلب'), 'doctor: lost is a direct close');
await pg.click('[data-outcome="lost"]');
check((await pg.textContent('#ochint')).includes('العملاء السابقين'), 'doctor: hint says it moves to previous clients');
await pg.close();

// ---------- English + phone ----------
pg = await page(390, 844, 'en');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="postop"]'); await pg.waitForTimeout(300);
check((await pg.textContent('#main')).includes('Post-op follow-up'), 'en: post-op tab');
check(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'phone: post-op tab has no sideways scroll');
await shot(pg, '85-phone-postop-en');
await browser.close();
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'ALL OK');
