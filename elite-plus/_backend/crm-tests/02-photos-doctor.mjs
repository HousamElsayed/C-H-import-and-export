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

// ---------- photos as admin (Arabic) ----------
let pg = await page(1366, 900, 'ar');
await pg.goto(BASE, { waitUntil: 'domcontentloaded' }); await pg.waitForSelector('#login');
await pg.fill('#em', 'admin@clinic.test'); await pg.fill('#pw', 'Correct-pass-1'); await pg.click('#login button[type=submit]');
await pg.waitForSelector('.kpis');
check((await pg.textContent('.tabs')).includes('الصور'), 'admin sees Photos tab');
await pg.click('.tab[data-view=photos]'); await pg.waitForSelector('.pgrid'); await pg.waitForTimeout(500);
check((await pg.textContent('#vbody')).includes('متابعة 3 أشهر'), 'follow-up due: treated 125 days ago → 3-month photos due');
check(await pg.locator('.pcard').count() === 2, `library lists patients with photos/treatment (${await pg.locator('.pcard').count()})`);
check(await pg.locator('.pcard img[src^="https://"]').count() === 2, 'library thumbnails signed and loaded');
await shot(pg, '20-photos-library-ar');
// upload a follow-up photo from the due list
await pg.click('[data-upload]'); await pg.waitForSelector('#upf');
check(await pg.inputValue('#upk') === 'follow_up' && await pg.inputValue('#upm') === '3', 'upload pre-filled: follow-up, 3 months');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAZElEQVR4nO3PUQkAIBTAwBfbJGYyliH8OITBAtzm7PV1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY8dgEBNAlLmZdX4QAAAABJRU5ErkJggg==', 'base64');
await pg.setInputFiles('#upfiles', [{ name: 'followup.png', mimeType: 'image/png', buffer: png }]);
await pg.fill('#upc', 'متابعة 3 أشهر — كثافة جيدة');
await shot(pg, '21-upload-ar');
await pg.click('#upgo'); await pg.waitForSelector('#upf', { state: 'detached' }); await pg.waitForTimeout(400);
const upl = calls.find((c) => c.m === 'POST' && c.p.startsWith('/storage/v1/object/lead-photos/'));
check(upl && /\/crm\/\d+-[a-z0-9]+\.jpg$/.test(upl.p), `file uploaded under <lead>/crm/…jpg (re-encoded, metadata stripped): ${upl?.p.split('/').slice(-2).join('/')}`);
const row = calls.find((c) => c.m === 'POST' && c.p === '/rest/v1/lead_photos');
check(row && row.body.kind === 'follow_up' && row.body.follow_up_month === 3 && row.body.caption.includes('كثافة'), 'photo record saved (follow_up, month 3, caption)');
check(!(await pg.textContent('#vbody')).includes('متابعة 3 أشهر ·'), 'due item cleared after upload');
// gallery + compare
await pg.click('.pcard:has-text("عمر خليل")'); await pg.waitForSelector('.modal--wide .gitem'); await pg.waitForTimeout(300);
check(await pg.locator('.gitem').count() === 3, 'gallery shows before + after + follow-up');
await shot(pg, '22-gallery-ar');
await pg.click('#gCompare'); await pg.locator('.gitem').nth(0).click(); await pg.locator('.gitem').nth(2).click();
await pg.waitForSelector('.lb--compare'); await pg.waitForTimeout(250);
check(await pg.locator('.lb--compare img').count() === 2, 'compare shows two photos side by side');
await shot(pg, '23-compare-ar');
await pg.keyboard.press('Escape');
check(await pg.locator('.modal--wide').count() === 1, 'Esc closes compare only, gallery stays open');
await pg.locator('.gitem').nth(1).click(); await pg.waitForSelector('.lb:not(.lb--compare)');
check(await pg.locator('.lb [data-del]').count() === 1, 'admin sees delete in viewer');
await pg.click('.lb [data-next]'); await pg.waitForTimeout(100);
await shot(pg, '24-viewer-ar');
await pg.keyboard.press('Escape'); await pg.keyboard.press('Escape');

// ---------- doctor ----------
const dr = await page(1366, 900, 'ar');
await dr.goto(BASE, { waitUntil: 'domcontentloaded' }); await dr.waitForSelector('#login');
await dr.fill('#em', 'dr.ozkan@clinic.test'); await dr.fill('#pw', 'Correct-pass-1'); await dr.click('#login button[type=submit]');
await dr.waitForSelector('.tabs'); await dr.click('.tab[data-view=photos]'); await dr.waitForSelector('.pgrid'); await dr.waitForTimeout(300);
const drTabs = await dr.$$eval('.tab', (els) => els.map((e) => e.dataset.view));
check(JSON.stringify(drTabs) === JSON.stringify(['schedule', 'calendar', 'postop', 'photos', 'requests']), `doctor tabs = schedule, calendar, postop, photos, requests (${drTabs})`);
check(await dr.$eval('.tab[aria-current=page]', (e) => e.dataset.view) === 'photos', 'doctor on Photos');
await shot(dr, '25-doctor-photos-ar');
await dr.click('.tab[data-view=requests]'); await dr.waitForSelector('tr[data-lead]');
await dr.click('tr[data-lead]:has-text("أحمد الراشد")'); await dr.waitForSelector('#drawer.open'); await dr.waitForTimeout(400);
check(await dr.locator('#logBtn').count() === 0, 'doctor: no "log call outcome" button');
check(await dr.isDisabled('#own') && await dr.isDisabled('#camp'), 'doctor: owner + campaign locked');
check((await dr.textContent('#drawer')).includes('عرض الطبيب'), 'doctor notice shown');
await dr.fill('#note', 'Norwood 4 — منطقة مانحة جيدة، مناسب لـ DHI.'); await dr.click('#addNote'); await dr.waitForTimeout(300);
const med = calls.filter((c) => c.m === 'POST' && c.p === '/rest/v1/lead_events').pop();
check(med && med.body.kind === 'medical', 'doctor note saved as medical');
await shot(dr, '26-doctor-drawer-ar');
await dr.click('#drx'); await dr.waitForTimeout(300);
await dr.click('.tab[data-view=calendar]'); await dr.waitForSelector('.ap'); await dr.locator('.ap').first().click(); await dr.waitForSelector('.modal');
check(await dr.locator('[data-act]').count() === 0, 'doctor: appointment is view-only');

// ---------- phone gallery ----------
const ph = await page(390, 844, 'ar');
await ph.goto(BASE, { waitUntil: 'domcontentloaded' }); await ph.waitForSelector('#login');
await ph.fill('#em', 'dr.ozkan@clinic.test'); await ph.fill('#pw', 'Correct-pass-1'); await ph.click('#login button[type=submit]');
await ph.waitForSelector('.tabs'); await ph.click('.tab[data-view=photos]'); await ph.waitForSelector('.pcard'); await ph.waitForTimeout(400);
check(await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'phone: no horizontal scroll on Photos');
await shot(ph, '27-phone-photos-ar');
await ph.click('.pcard:has-text("عمر")'); await ph.waitForSelector('.gitem'); await ph.waitForTimeout(300);
await shot(ph, '28-phone-gallery-ar');

console.log('\ncalls:', calls.length, '· console/page errors:', errors.filter((e) => !e.startsWith('FAIL')).length);
errors.forEach((e) => console.log('  ' + e));
await browser.close();
