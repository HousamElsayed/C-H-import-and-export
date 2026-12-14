// Mock of the Supabase endpoints the CRM uses (shapes match PostgREST / GoTrue / Storage responses).
const now = Date.now(), H = 3600e3, D = 864e5, M = 60e3;
const ADMIN = '11111111-1111-4111-8111-111111111111', TR = '22222222-2222-4222-8222-222222222222', EG = '33333333-3333-4333-8333-333333333333', TR2 = '44444444-4444-4444-8444-444444444444';
export const staff = [
  { user_id: ADMIN, email: 'admin@clinic.test', full_name: 'Housam Admin', role: 'admin', branch: null, active: true, must_change_password: false },
  { user_id: TR, email: 'yusuf@clinic.test', full_name: 'Yusuf Demir', role: 'coordinator', branch: 'turkey', active: true },
  { user_id: TR2, email: 'lina@clinic.test', full_name: 'Lina Haddad', role: 'coordinator', branch: 'turkey', active: true },
  { user_id: EG, email: 'mariam@clinic.test', full_name: 'Mariam Adel', role: 'coordinator', branch: 'egypt', active: true },
];
const iso = (t) => new Date(t).toISOString();
const L = (id, o) => ({ id, created_at: iso(now - 2 * H), status: 'new', is_partial: false, lang: 'ar', name: 'X', country: 'SA', phone: '+966500000000', email: null, category: 'transplant', service: 'hair-transplant', answers: {}, age_range: '25-34', gender: 'male', preferred_month: '2027-01', photo_paths: [], consent_given: true, consent_version: 'v1', consent_at: iso(now - 2 * H), attribution: {}, page: '/ar/assessment/', assigned_to: TR, branch: 'turkey', next_follow_up: null, booked_at: null, treatment_date: null, revenue: null, revenue_currency: null, lost_reason: null, source: 'web', campaign_id: null, first_response_at: null, last_contact_at: null, contact_attempts: 0, estimated_value: null, ...o });
const C1 = 'c1c1c1c1-0000-4000-8000-000000000001', C2 = 'c2c2c2c2-0000-4000-8000-000000000002';
export const leads = [
  L('a0000000-0000-4000-8000-000000000001', { name: 'أحمد الراشد', country: 'SA', created_at: iso(now - 25 * M), attribution: { utm_source: 'instagram', utm_campaign: 'gulf_reels' }, campaign_id: C1, photo_paths: ['a0000000-0000-4000-8000-000000000001/1.jpg', 'a0000000-0000-4000-8000-000000000001/2.jpg'], answers: { goal: 'improve_appearance', prior: 'no', stage: 'norwood-4' } }),
  L('a0000000-0000-4000-8000-000000000002', { name: 'Tobias Becker', country: 'DE', lang: 'de', created_at: iso(now - 95 * M), assigned_to: TR2, attribution: { utm_source: 'google', utm_campaign: 'search_ht' }, campaign_id: C2 }),
  L('a0000000-0000-4000-8000-000000000003', { name: 'فاطمة حسن', country: 'EG', branch: 'egypt', service: 'prp-hair-treatment', category: 'treatment', gender: 'female', created_at: iso(now - 50 * M), assigned_to: EG, source: 'web' }),
  L('a0000000-0000-4000-8000-000000000004', { name: 'James Carter', country: 'GB', lang: 'en', status: 'contacted', service: 'beard-moustache-transplant', first_response_at: iso(now - 20 * H), last_contact_at: iso(now - 20 * H), contact_attempts: 1, created_at: iso(now - D), next_follow_up: iso(now - 2 * H), estimated_value: 1800 }),
  L('a0000000-0000-4000-8000-000000000005', { name: 'محمد بن سالم', country: 'AE', status: 'qualified', first_response_at: iso(now - 3 * D), created_at: iso(now - 3 * D - 3 * H), next_follow_up: iso(now + 5 * H), estimated_value: 2600, campaign_id: C1 }),
  L('a0000000-0000-4000-8000-000000000006', { name: 'عمر خليل', country: 'KW', status: 'booked', first_response_at: iso(now - 8 * D), booked_at: iso(now - 2 * D), created_at: iso(now - 9 * D), estimated_value: 2800, campaign_id: C1 }),
  L('a0000000-0000-4000-8000-000000000007', { name: 'Liam Murphy', country: 'GB', lang: 'en', status: 'lost', lost_reason: 'price', first_response_at: iso(now - 10 * D), created_at: iso(now - 11 * D), campaign_id: C2 }),
  L('a0000000-0000-4000-8000-000000000008', { name: 'نورة آل ثاني', country: 'QA', branch: 'unsure', created_at: iso(now - 10 * M), assigned_to: null }),
  L('a0000000-0000-4000-8000-000000000009', { name: 'Partial Visitor', country: 'NL', status: 'partial', is_partial: true, consent_given: false, created_at: iso(now - 5 * H), assigned_to: null }),
  L('a0000000-0000-4000-8000-000000000010', { name: 'سارة أورتيغا', country: 'ES', branch: 'egypt', status: 'booked', service: 'hair-mesotherapy', first_response_at: iso(now - 4 * D), booked_at: iso(now - D), created_at: iso(now - 5 * D), assigned_to: EG, estimated_value: 320 }),
];
// Istanbul = UTC+3 all year. Today 10:00 local = 07:00Z.
const ymd = (t, off = 3) => new Date(t + off * H).toISOString().slice(0, 10);
const atIst = (day, hh) => new Date(Date.parse(day + 'T00:00:00Z') + (hh - 3) * H).toISOString();
const today = ymd(now);
export const appts = [
  { id: 'b0000000-0000-4000-8000-000000000001', lead_id: leads[5].id, branch: 'turkey', starts_at: atIst(today, 9), ends_at: atIst(today, 17), service: 'hair-transplant', status: 'confirmed', notes: null },
  { id: 'b0000000-0000-4000-8000-000000000002', lead_id: leads[4].id, branch: 'turkey', starts_at: atIst(today, 10), ends_at: atIst(today, 11), service: 'prp-hair-treatment', status: 'scheduled', notes: null },
  { id: 'b0000000-0000-4000-8000-000000000003', lead_id: leads[9].id, branch: 'egypt', starts_at: new Date(Date.parse(today + 'T00:00:00Z') + 9 * H).toISOString(), ends_at: new Date(Date.parse(today + 'T00:00:00Z') + 10 * H).toISOString(), service: 'hair-mesotherapy', status: 'scheduled', notes: null },
];
export const clinics = [
  { branch: 'turkey', name_en: 'Istanbul, Türkiye', name_ar: 'إسطنبول، تركيا', timezone: 'Europe/Istanbul', slot_minutes: 60, capacity: 2 },
  { branch: 'egypt', name_en: 'Cairo, Egypt', name_ar: 'القاهرة، مصر', timezone: 'Africa/Cairo', slot_minutes: 60, capacity: 2 },
];
export const hours = [1, 2, 3, 4, 5, 6].map((d) => ({ branch: 'turkey', weekday: d, opens: '09:00:00', closes: '18:00:00' })).concat([0, 1, 2, 3, 4, 6].map((d) => ({ branch: 'egypt', weekday: d, opens: '09:00:00', closes: '18:00:00' })));
export const campaigns = [
  { id: C1, name: 'زراعة الشعر — الخليج (ريلز)', channel: 'instagram', utm_campaign: 'gulf_reels', branch: 'turkey', spend: 1850, currency: 'EUR', active: true, starts_on: null, ends_on: null, notes: null },
  { id: C2, name: 'Google Search — Hair transplant', channel: 'google', utm_campaign: 'search_ht', branch: null, spend: 1400, currency: 'EUR', active: true, starts_on: null, ends_on: null, notes: null },
];
export const report = [
  { ...campaigns[0], leads: 3, contacted: 2, qualified: 2, booked: 1, revenue: 2800 },
  { ...campaigns[1], leads: 2, contacted: 1, qualified: 0, booked: 0, revenue: 0 },
];
export const events = [
  { id: 1, lead_id: leads[3].id, created_at: iso(now - 20 * H), author_name: 'Yusuf Demir', kind: 'call', body: 'Spoke on WhatsApp call, asked about recovery time.', meta: { outcome: 'contacted', from: 'new', to: 'contacted', follow_up: iso(now - 2 * H) } },
];
export function availability(branch, from, days) {
  const c = clinics.find((x) => x.branch === branch); const off = branch === 'turkey' ? 3 : 2; const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.parse(from + 'T12:00:00Z') + i * D); const day = d.toISOString().slice(0, 10); const wd = d.getUTCDay();
    const h = hours.find((x) => x.branch === branch && x.weekday === wd); if (!h) continue;
    for (let hh = 9; hh < 18; hh++) {
      const s = Date.parse(day + 'T00:00:00Z') + (hh - off) * H, e = s + H;
      const booked = appts.filter((a) => a.branch === branch && ['scheduled', 'confirmed'].includes(a.status) && Date.parse(a.starts_at) < e && Date.parse(a.ends_at) > s).length;
      out.push({ slot_start: new Date(s).toISOString(), slot_end: new Date(e).toISOString(), capacity: c.capacity, booked });
    }
  }
  return out;
}
export { ADMIN, TR };
// --- photos & doctor additions ---
export const DOC = '66666666-6666-4666-8666-666666666666';
staff.push({ user_id: DOC, email: 'dr.ozkan@clinic.test', full_name: 'Dr. Emre Özkan', role: 'doctor', branch: 'turkey', active: true, must_change_password: false });
const omar = leads[5];
export const treated = [{ id: 'b0000000-0000-4000-8000-0000000000aa', lead_id: omar.id, branch: 'turkey', starts_at: new Date(now - 125 * D).toISOString() }];
export const lphotos = [
  { id: 'p0000000-0000-4000-8000-000000000001', lead_id: omar.id, path: omar.id + '/crm/before-1.jpg', kind: 'before', follow_up_month: null, taken_on: new Date(now - 125 * D).toISOString().slice(0, 10), caption: 'Day of surgery — hairline', uploaded_by: TR, uploaded_name: 'Yusuf Demir', created_at: new Date(now - 125 * D).toISOString() },
  { id: 'p0000000-0000-4000-8000-000000000002', lead_id: omar.id, path: omar.id + '/crm/after-1.jpg', kind: 'after', follow_up_month: null, taken_on: new Date(now - 124 * D).toISOString().slice(0, 10), caption: null, uploaded_by: TR, uploaded_name: 'Yusuf Demir', created_at: new Date(now - 124 * D).toISOString() },
];
// --- matured requests (30–90 days old) for the conversion KPI: 1 reserved, 1 lost, 1 still open → 33% conversion, 50% close rate
leads.push(L('a0000000-0000-4000-8000-000000000021', { name: 'Old Booked', status: 'booked', created_at: iso(now - 45 * D), first_response_at: iso(now - 45 * D), booked_at: iso(now - 40 * D), assigned_to: TR }));
leads.push(L('a0000000-0000-4000-8000-000000000022', { name: 'Old Lost', status: 'lost', lost_reason: 'price', created_at: iso(now - 50 * D), first_response_at: iso(now - 50 * D), assigned_to: TR }));
leads.push(L('a0000000-0000-4000-8000-000000000023', { name: 'Old Open', status: 'contacted', created_at: iso(now - 60 * D), first_response_at: iso(now - 60 * D), next_follow_up: iso(now + 2 * D), assigned_to: TR }));
// --- branch model: فرع الرحاب / فرع مساكن شيراتون (Cairo) + عيادة تركيا (Istanbul) ---
const BR = { turkey: 'rehab', egypt: 'sheraton' };
staff.forEach((s) => { if (s.branch) s.branch = BR[s.branch] || s.branch; });
leads.forEach((l) => { if (l.name === 'Liam Murphy') return; if (BR[l.branch]) l.branch = BR[l.branch]; });
appts.forEach((a) => { a.branch = BR[a.branch] || a.branch; });
treated.forEach((a) => { a.branch = BR[a.branch] || a.branch; });
campaigns.forEach((c) => { if (c.branch) c.branch = BR[c.branch]; });
report.forEach((c) => { if (c.branch) c.branch = BR[c.branch]; });
clinics.splice(0, clinics.length,
  { branch: 'rehab', name_en: 'Al Rehab branch, New Cairo', name_ar: 'فرع الرحاب', timezone: 'Africa/Cairo', slot_minutes: 60, capacity: 2, sort_order: 1 },
  { branch: 'sheraton', name_en: 'Masaken Sheraton branch, Heliopolis', name_ar: 'فرع مساكن شيراتون', timezone: 'Africa/Cairo', slot_minutes: 60, capacity: 2, sort_order: 2 },
  { branch: 'turkey', name_en: 'Türkiye clinic, Istanbul', name_ar: 'عيادة تركيا', timezone: 'Europe/Istanbul', slot_minutes: 60, capacity: 2, sort_order: 3 });
hours.splice(0, hours.length,
  ...['rehab', 'sheraton'].flatMap((b) => [0, 1, 2, 3, 4, 6].map((d) => ({ branch: b, weekday: d, opens: '09:00:00', closes: '18:00:00' }))),
  ...[1, 2, 3, 4, 5, 6].map((d) => ({ branch: 'turkey', weekday: d, opens: '09:00:00', closes: '18:00:00' })));
// --- v2: sales groups (egypt / turkey) + doctor schedule blocks at Rehab & Sheraton ---
const G = { rehab: 'egypt', sheraton: 'egypt' };
staff.forEach((s) => { if (G[s.branch]) s.branch = G[s.branch]; });
staff.find((s) => s.user_id === DOC).branch = 'egypt';
leads.forEach((l) => { if (G[l.branch]) l.branch = G[l.branch]; });
campaigns.forEach((c) => { if (G[c.branch]) c.branch = G[c.branch]; });
clinics.forEach((c) => { c.scheduling = c.branch === 'turkey' ? 'hours' : 'blocks'; });
const cairo = (ymd, hm) => new Date(Date.parse(ymd + 'T' + hm + ':00Z') - 2 * 3600e3).toISOString();  // Africa/Cairo = UTC+2 (winter)
const ymdAdd = (n) => new Date(Date.parse(new Date().toISOString().slice(0, 10) + 'T12:00:00Z') + n * D).toISOString().slice(0, 10);
export const blocks = [
  { id: 'k0000000-0000-4000-8000-000000000001', branch: 'rehab', kind: 'consultation', starts_at: cairo(ymdAdd(1), '10:00'), ends_at: cairo(ymdAdd(1), '13:00'), slot_minutes: 30, capacity: 1, note: null },
  { id: 'k0000000-0000-4000-8000-000000000002', branch: 'sheraton', kind: 'operation', starts_at: cairo(ymdAdd(2), '09:00'), ends_at: cairo(ymdAdd(2), '17:00'), slot_minutes: null, capacity: 2, note: 'FUE' },
  { id: 'k0000000-0000-4000-8000-000000000003', branch: 'sheraton', kind: 'consultation', starts_at: cairo(ymdAdd(2), '18:00'), ends_at: cairo(ymdAdd(2), '20:00'), slot_minutes: 20, capacity: 2, note: null },
];
appts.push({ id: 'b0000000-0000-4000-8000-000000000050', lead_id: leads[2].id, branch: 'rehab', kind: 'consultation', block_id: blocks[0].id, starts_at: cairo(ymdAdd(1), '10:00'), ends_at: cairo(ymdAdd(1), '10:30'), service: 'prp-hair-treatment', status: 'scheduled', notes: null });
export function blockSlots(branch, kind) {
  const out = [];
  for (const b of blocks.filter((x) => x.branch === branch && (!kind || x.kind === kind))) {
    const booked = (st) => appts.filter((a) => a.block_id === b.id && a.starts_at === st && ['scheduled', 'confirmed'].includes(a.status)).length;
    if (b.kind === 'operation') out.push({ slot_start: b.starts_at, slot_end: b.ends_at, capacity: b.capacity, booked: appts.filter((a) => a.block_id === b.id && ['scheduled', 'confirmed'].includes(a.status)).length, block_id: b.id, kind: b.kind });
    else for (let t = Date.parse(b.starts_at); t + b.slot_minutes * 60e3 <= Date.parse(b.ends_at); t += b.slot_minutes * 60e3) {
      const st = new Date(t).toISOString(); out.push({ slot_start: st, slot_end: new Date(t + b.slot_minutes * 60e3).toISOString(), capacity: b.capacity, booked: booked(st), block_id: b.id, kind: b.kind });
    }
  }
  return out.sort((a, b) => a.slot_start.localeCompare(b.slot_start));
}
export { cairo, ymdAdd };
// --- v3: per-person access + confirmed personal email ---
staff.forEach((s) => { s.personal_email_at = '2026-12-01T00:00:00Z'; s.can_schedule = s.user_id === DOC; });
export const NEWBIE = '77777777-7777-4777-8777-777777777777';
staff.push({ user_id: NEWBIE, email: 'hanife@eliteplusclinic.com', full_name: 'Hanife', role: 'admin', branch: null, active: true, must_change_password: false, personal_email_at: null, can_schedule: false });

// --- v4: previous clients visible to the clinic admin
staff.forEach((s) => { s.can_see_previous = s.role === 'admin' && s.email === 'admin@clinic.test'; });

// --- v5: owner account (only owners erase patients / manage admins)
staff.forEach((s) => { s.is_owner = s.email === 'admin@clinic.test'; });

// --- v6: verified backup emails (everyone except the first-login test account)
staff.forEach((s) => { if (s.user_id !== NEWBIE) { s.backup_email = 'backup@example.com'; s.backup_email_at = '2026-12-01T00:00:00Z'; } });
