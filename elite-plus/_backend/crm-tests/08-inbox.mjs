// inbox checks: doctor schedule tab, block add/edit, egypt booking flow (kind → branch → day → slot), reschedule, team/import branch options.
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
var POSTOP = []; var EVENTS = [];  // used by the shared mock handlers
// ---------- data: three conversations (WhatsApp linked + unread, Instagram window closed, Messenger not linked, hostile name) ----------
const H = 3600e3, iso = (t) => new Date(t).toISOString();
const lead = M.leads.find((l) => l.branch === 'egypt' && l.status !== 'cold');
var CONVS = [
  { id: 'c0000000-0000-4000-8000-000000000001', channel: 'whatsapp', account_id: '7001', external_user_id: '201012345678', name: 'Mona WhatsApp', username: null, phone: '+201012345678', lead_id: lead.id, branch: 'egypt', assigned_to: null, status: 'open', last_message_at: iso(Date.now() - 5 * 60e3), last_inbound_at: iso(Date.now() - 5 * 60e3), last_preview: 'عايزة أحجز كشف', last_direction: 'in', unread: 2, created_at: iso(Date.now() - 2 * H) },
  { id: 'c0000000-0000-4000-8000-000000000002', channel: 'instagram', account_id: '17841', external_user_id: '9001', name: null, username: 'sara.ig', phone: null, lead_id: null, branch: 'egypt', assigned_to: null, status: 'open', last_message_at: iso(Date.now() - 30 * H), last_inbound_at: iso(Date.now() - 30 * H), last_preview: 'price?', last_direction: 'in', unread: 0, created_at: iso(Date.now() - 31 * H) },
  { id: 'c0000000-0000-4000-8000-000000000003', channel: 'messenger', account_id: '1001', external_user_id: '2001', name: '<img src=x onerror=alert(1)>Karim', username: null, phone: null, lead_id: null, branch: 'egypt', assigned_to: null, status: 'open', last_message_at: iso(Date.now() - 50 * 60e3), last_inbound_at: iso(Date.now() - 50 * 60e3), last_preview: 'hello', last_direction: 'in', unread: 1, created_at: iso(Date.now() - H) },
];
var MSGS = [
  { id: 'd0000000-0000-4000-8000-000000000001', conversation_id: CONVS[0].id, external_id: 'wamid.1', direction: 'in', kind: 'text', body: 'السلام عليكم', media_path: null, status: 'received', sent_by: null, sent_name: null, created_at: iso(Date.now() - 2 * H) },
  { id: 'd0000000-0000-4000-8000-000000000002', conversation_id: CONVS[0].id, external_id: 'wamid.2', direction: 'out', kind: 'text', body: 'أهلا بيكي', media_path: null, status: 'read', sent_by: null, sent_name: 'WhatsApp Business app', created_at: iso(Date.now() - 100 * 60e3) },
  { id: 'd0000000-0000-4000-8000-000000000003', conversation_id: CONVS[0].id, external_id: 'wamid.3', direction: 'in', kind: 'image', body: 'صورة الشعر', media_path: `${CONVS[0].id}/d3.jpg`, status: 'received', sent_by: null, sent_name: null, created_at: iso(Date.now() - 6 * 60e3) },
  { id: 'd0000000-0000-4000-8000-000000000004', conversation_id: CONVS[0].id, external_id: 'wamid.4', direction: 'in', kind: 'text', body: 'عايزة أحجز كشف', media_path: null, status: 'received', sent_by: null, sent_name: null, created_at: iso(Date.now() - 5 * 60e3) },
];
const SENT = []; const RPC = [];
// extra handlers (run before the shared mock)
async function inboxMock(route) {
  const req = route.request(); const u = new URL(req.url()); const p = u.pathname; const m = req.method();
  const body = (() => { try { return req.postDataJSON(); } catch { return null; } })();
  const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(data) });
  if (m === 'OPTIONS') return route.fallback();
  if (p === '/rest/v1/messages') { const id = (u.searchParams.get('conversation_id') || '').replace('eq.', ''); return json(MSGS.filter((x) => x.conversation_id === id)); }
  if (p === '/functions/v1/inbox-send') {
    SENT.push(body); const c = CONVS.find((x) => x.id === body.conversation_id);
    if (Date.now() - Date.parse(c.last_inbound_at) > 24 * H) return json({ error: 'WINDOW_CLOSED' }, 409);
    MSGS.push({ id: 'd0000000-0000-4000-8000-0000000001' + String(MSGS.length).padStart(2, '0'), conversation_id: c.id, external_id: null, direction: 'out', kind: body.media_path ? 'image' : 'text', body: body.text || null, media_path: body.media_path || null, status: 'sent', sent_by: M.ADMIN, sent_name: 'Housam Admin', created_at: new Date().toISOString() });
    return json({ ok: true });
  }
  if (p.startsWith('/rest/v1/rpc/crm_inbox_')) {
    RPC.push({ fn: p.split('/').pop(), body });
    const c = CONVS.find((x) => x.id === body.p_conversation);
    if (p.endsWith('crm_inbox_read')) c.unread = 0;
    if (p.endsWith('crm_inbox_assign')) c.assigned_to = body.p_user;
    if (p.endsWith('crm_inbox_link')) c.lead_id = body.p_lead;
    if (p.endsWith('crm_inbox_status')) c.status = body.p_status;
    return json(null);
  }
  if (p === '/storage/v1/object/sign/inbox-media') return json((body?.paths || []).map((x) => ({ path: x, signedURL: '/object/sign/inbox-media/' + x + '?token=t', signedUrl: SB + '/storage/v1/object/sign/inbox-media/' + x + '?token=t', error: null })));
  if (p.startsWith('/storage/v1/object/sign/inbox-media/')) return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
  return route.fallback();
}
const pageI = async (w, h, lang) => { const p2 = await page(w, h, lang); await p2.route(SB + '/**', inboxMock); return p2; };

// ---------- owner: inbox works ----------
pg = await pageI(1366, 900, 'ar');
await login(pg, 'admin@clinic.test');
check(await pg.isVisible('#badge-inbox') && (await pg.textContent('#badge-inbox')).trim() === '2', 'inbox tab badge = 2 unread conversations');
await pg.click('[data-view="inbox"]'); await pg.waitForSelector('#ibItems [data-conv]');
check(await pg.locator('#ibItems [data-conv]').count() === 3, 'three conversations listed');
check(await pg.locator('#ibItems .chb--wa').count() === 1 && await pg.locator('#ibItems .chb--ig').count() === 1 && await pg.locator('#ibItems .chb--fb').count() === 1, 'channel icons');
check(await pg.locator('#ibItems img').count() === 0 && (await pg.textContent('#ibItems')).includes('<img src=x'), 'hostile name shown as text, not HTML');
await pg.click('[data-ibf="whatsapp"]'); await pg.waitForTimeout(100);
check(await pg.locator('#ibItems [data-conv]').count() === 1, 'filter: WhatsApp only');
await pg.click('[data-ibf="all"]');
await pg.click(`[data-conv="${CONVS[0].id}"]`); await pg.waitForSelector('#ibMsgs .ibm');
check(await pg.locator('#ibMsgs .ibm').count() === 4 && await pg.locator('#ibMsgs .ibm--out').count() === 1, 'thread: 3 in + 1 out');
check(await pg.locator('#ibMsgs .ibm__st--read').count() === 1, 'read ticks on our reply');
check(await pg.locator('#ibMsgs img.ibm__img').count() === 1, 'patient photo shown from private storage');
await pg.waitForTimeout(400);
check(RPC.some((r) => r.fn === 'crm_inbox_read' && r.body.p_conversation === CONVS[0].id), 'opening marks it read');
check((await pg.textContent('#ibCompose')).includes('باقي'), '24-hour timer shown');
check((await pg.textContent('#ibThread')).includes(lead.name), 'linked client shown in the header');
await shot(pg, '90-inbox-thread-ar');
await pg.fill('#ibText', 'أهلا يا منى، تقدري تيجي يوم السبت؟'); await pg.click('#ibSend'); await pg.waitForTimeout(500);
check(SENT.length === 1 && SENT[0].conversation_id === CONVS[0].id && SENT[0].text.startsWith('أهلا'), 'reply sent through inbox-send');
check((await pg.textContent('#ibMsgs')).includes('تقدري تيجي'), 'reply appears in the thread');
check((await pg.inputValue('#ibText')) === '', 'composer cleared');
await pg.selectOption('#ibOwner', M.EG || (M.staff.find((s) => s.email === 'mariam@clinic.test').user_id)); await pg.waitForTimeout(200);
check(RPC.some((r) => r.fn === 'crm_inbox_assign'), 'assign a staff member');

// Instagram: window closed
await pg.click(`[data-conv="${CONVS[1].id}"]`); await pg.waitForSelector('#ibMsgs');
await pg.waitForTimeout(200);
check(!(await pg.$('#ibText')) && (await pg.textContent('#ibCompose')).includes('24'), 'after 24 h: no composer, rule explained');

// Messenger: link to an existing client, then create a new one
await pg.click(`[data-conv="${CONVS[2].id}"]`); await pg.waitForSelector('#ibLink');
await pg.click('#ibLink'); await pg.waitForSelector('#clList');
await pg.fill('#clq', lead.name.slice(0, 3)); await pg.waitForTimeout(100);
await pg.click(`#clList [data-cl="${lead.id}"]`); await pg.waitForTimeout(400);
check(RPC.some((r) => r.fn === 'crm_inbox_link' && r.body.p_lead === lead.id), 'linked to an existing client');
await pg.click(`[data-conv="${CONVS[1].id}"]`); await pg.waitForSelector('#ibLink');
await pg.click('#ibLink'); await pg.waitForSelector('#clNew');
await pg.fill('#cln', 'Sara Instagram'); await pg.fill('#clp', '01155554444'); await pg.click('#clNew button[type=submit]'); await pg.waitForTimeout(500);
const cl = last('crm_create_lead');
check(cl?.body?.p_source === 'instagram' && cl.body.p_phone === '+201155554444', 'new client created from Instagram (source instagram, phone normalised)');
await shot(pg, '91-inbox-list-ar');

// client drawer → open chat
await pg.click('[data-view="clients"]'); await pg.waitForTimeout(300);
await pg.click(`[data-lead="${lead.id}"]`); await pg.waitForSelector('#chatBtn');
await pg.click('#chatBtn'); await pg.waitForSelector('#ibMsgs .ibm');
check((await pg.textContent('#ibThread')).includes('Mona WhatsApp'), 'client file → open chat');
await pg.close();

// ---------- staff while the inbox is still off (C.inbox false, not owner) ----------
pg = await pageI(1366, 900, 'ar');
await login(pg, 'mariam@clinic.test');
await pg.click('[data-view="inbox"]'); await pg.waitForTimeout(300);
check(await pg.locator('.soon').count() === 1 && await pg.locator('#ibItems').count() === 0, 'staff: inbox hidden until Meta approval');
await pg.close();

// ---------- phone ----------
pg = await pageI(390, 844, 'en');
await login(pg, 'admin@clinic.test');
await pg.click('[data-view="inbox"]'); await pg.waitForSelector('#ibItems [data-conv]');
check(!(await pg.isVisible('#ibThread')), 'phone: list first');
await pg.click(`[data-conv="${CONVS[0].id}"]`); await pg.waitForSelector('#ibMsgs .ibm');
check(!(await pg.isVisible('.ibx__list')) && await pg.isVisible('#ibBack'), 'phone: thread with back button');
check(await pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'phone: no sideways scroll');
await shot(pg, '92-phone-inbox-en');
await pg.click('#ibBack'); await pg.waitForTimeout(150);
check(await pg.isVisible('.ibx__list'), 'phone: back to the list');
await browser.close();
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'ALL OK');
