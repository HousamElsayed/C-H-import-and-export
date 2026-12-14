// Supabase Edge Function: POST /functions/v1/crm-daily
//   {action:'daily', branch?, day?}  → today's (or day's) reservations per clinic, sent to the admin Telegram chat(s)
//   {action:'sla'}                   → alert for new requests with no response after SLA_MINUTES (default 60)
//   {action:'tg_chats'} / {action:'tg_test', chats:[…]} → setup helpers (cron secret only)
//   {action:'feedback', body, page}  → a staff member's problem report: stored in crm_feedback and sent to the admin chat(s)
//   {action:'review_alert', lead_id} → (database, cron secret) a case waits for the doctor: Telegram to the reviewers
//   {action:'loss_alert', lead_id}   → (database, cron secret) sales asks to close a lead as lost: Telegram to the doctor
//   {action:'tg_link_start'} / {action:'tg_link_check'} → any staff: link their own Telegram (bot /start code) for alerts
// Called by pg_cron (header x-cron-secret = Vault secret 'crm_cron_secret') or by an active admin from the CRM ("send now").
// Privacy: messages carry first name + initial, service and time only — never phone numbers or health answers.
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_ADMIN_CHAT_ID (comma-separated), ROUTING_JSON / TELEGRAM_CHAT_ID (SLA alerts
// per clinic, same format as the leads function), CRM_TG_LANG ('ar' | 'en', default 'ar'), SLA_MINUTES,
// DAILY_BRANCHES (comma-separated clinics in the automatic daily schedule; default: all).
// Deploy with verify_jwt = false (cron secret or staff session checked below).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const ORIGINS = (env('CRM_ALLOWED_ORIGINS') || env('ALLOWED_ORIGINS')).split(',').map((s) => s.trim()).filter(Boolean);
const LANG = env('CRM_TG_LANG') === 'en' ? 'en' : 'ar';
const SLA_MIN = Math.max(15, Number(env('SLA_MINUTES')) || 60);
const DAILY = env('DAILY_BRANCHES').split(',').map((s) => s.trim()).filter(Boolean);

const T = {
  ar: {
    day: 'جدول اليوم', none: 'لا توجد مواعيد محجوزة اليوم.', count: (n: number) => `${n} ${n === 1 ? 'موعد' : 'مواعيد'}`,
    st: { scheduled: 'محجوز', confirmed: 'مؤكد ✅' } as Record<string, string>,
    sla: (m: number) => `⏰ طلبات بلا رد منذ أكثر من ${m} دقيقة:`, assigned: 'المسؤول', unassigned: 'غير مُسنَد',
    clinic: { rehab: '🇪🇬 فرع الرحاب', sheraton: '🇪🇬 فرع مساكن شيراتون', turkey: '🇹🇷 عيادة تركيا', egypt: '🇪🇬 مصر — لم يُحدد الفرع', unsure: 'لم تُحدد العيادة' } as Record<string, string>,
  },
  en: {
    day: "Today's schedule", none: 'No reservations today.', count: (n: number) => `${n} appointment${n === 1 ? '' : 's'}`,
    st: { scheduled: 'reserved', confirmed: 'confirmed ✅' } as Record<string, string>,
    sla: (m: number) => `⏰ Requests with no response for over ${m} min:`, assigned: 'Owner', unassigned: 'unassigned',
    clinic: { rehab: '🇪🇬 Al Rehab branch', sheraton: '🇪🇬 Masaken Sheraton branch', turkey: '🇹🇷 Türkiye clinic', egypt: '🇪🇬 Egypt — branch not chosen', unsure: 'Clinic not chosen' } as Record<string, string>,
  },
}[LANG];
const SERVICE: Record<string, [string, string]> = {
  'hair-transplant': ['زراعة الشعر', 'Hair transplant'],
  'beard-moustache-transplant': ['زراعة اللحية والشارب', 'Beard & moustache'],
  'scar-hair-transplant': ['زراعة الشعر في الندبات', 'Scar hair transplant'],
  'g-cell-hair-therapy': ['علاج G-Cell', 'G-Cell therapy'],
  'stem-cell-hair-therapy': ['الخلايا الجذعية', 'Stem cell therapy'],
  'regenera-activa': ['ريجينيرا أكتيفا', 'Regenera Activa'],
  'prp-hair-treatment': ['البلازما PRP', 'PRP'],
  'hair-mesotherapy': ['الميزوثيرابي', 'Mesotherapy'],
};
const svc = (s: string | null) => (s && SERVICE[s] ? SERVICE[s][LANG === 'ar' ? 0 : 1] : s ?? '—');
const short = (name: string) => { const p = name.trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };
const localDate = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const localTime = (d: Date, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
const longDate = (d: Date, tz: string) => new Intl.DateTimeFormat(LANG === 'ar' ? 'ar-u-nu-latn' : 'en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d);

function headers(origin: string | null) {
  const ok = origin && ORIGINS.includes(origin);
  return { 'Access-Control-Allow-Origin': ok ? origin! : 'null', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-supabase-api-version', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' };
}
const json = (h: Record<string, string>, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...h, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function telegram(chatIds: string[], text: string) {
  const token = env('TELEGRAM_BOT_TOKEN');
  if (!token || !chatIds.length) return false;
  for (const chat_id of chatIds) {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id, text, disable_web_page_preview: true }),
    });
    if (!r.ok) throw new Error(`telegram ${r.status}`);
  }
  return true;
}
const adminChats = () => env('TELEGRAM_ADMIN_CHAT_ID').split(',').map((s) => s.trim()).filter(Boolean);
function branchChat(branch: string) {
  try { const r = JSON.parse(env('ROUTING_JSON') || '{}'); if (r[branch]?.telegramChatId) return [String(r[branch].telegramChatId)]; } catch { /* ignore */ }
  return adminChats().length ? adminChats() : (env('TELEGRAM_CHAT_ID') ? [env('TELEGRAM_CHAT_ID')] : []);
}

async function daily(onlyBranch?: string, day?: string) {
  const { data: clinics } = await db.from('clinics').select('branch, timezone, active').order('sort_order');
  const now = new Date();
  const from = new Date(now.getTime() - 40 * 3600e3).toISOString();
  const to = new Date(now.getTime() + 40 * 3600e3 + (day ? 400 * 86400e3 : 0)).toISOString();
  const messages: { branch: string; text: string; count: number }[] = [];
  for (const c of clinics ?? []) {
    if (onlyBranch && c.branch !== onlyBranch) continue;
    if (!onlyBranch && (c.active === false || (DAILY.length && !DAILY.includes(c.branch)))) continue;
    const target = day ?? localDate(now, c.timezone);
    const { data: appts, error } = await db.from('appointments')
      .select('starts_at, ends_at, status, service, leads(name, service)')
      .eq('branch', c.branch).in('status', ['scheduled', 'confirmed'])
      .gte('starts_at', day ? new Date(Date.parse(`${day}T00:00:00Z`) - 86400e3).toISOString() : from).lt('starts_at', day ? new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86400e3).toISOString() : to)
      .order('starts_at');
    if (error) throw error;
    const list = (appts ?? []).filter((a) => localDate(new Date(a.starts_at), c.timezone) === target);
    const head = `📅 ${T.day} — ${T.clinic[c.branch]}\n${longDate(new Date(`${target}T12:00:00Z`), 'UTC')}\n${list.length ? T.count(list.length) : T.none}`;
    const lines = list.map((a) => {
      const lead = (a as unknown as { leads: { name: string; service: string | null } | null }).leads;
      return `• ${localTime(new Date(a.starts_at), c.timezone)}–${localTime(new Date(a.ends_at), c.timezone)} · ${short(lead?.name ?? '—')} · ${svc(a.service ?? lead?.service ?? null)} · ${T.st[a.status] ?? a.status}`;
    });
    messages.push({ branch: c.branch, text: [head, ...lines].join('\n'), count: list.length });
  }
  return messages;
}

async function sla() {
  const now = Date.now();
  const { data: leads, error } = await db.from('leads')
    .select('id, name, branch, service, assigned_to, created_at')
    .eq('status', 'new').eq('is_partial', false).is('first_response_at', null).is('sla_alerted_at', null)
    .lt('created_at', new Date(now - SLA_MIN * 60e3).toISOString())
    .gt('created_at', new Date(now - 3 * 86400e3).toISOString())
    .limit(50);
  if (error) throw error;
  if (!leads?.length) return { alerted: 0 };
  const { data: staff } = await db.from('staff').select('user_id, full_name, email');
  const who = (id: string | null) => { const s = staff?.find((x) => x.user_id === id); return s ? (s.full_name || s.email) : T.unassigned; };
  const byBranch = new Map<string, typeof leads>();
  for (const l of leads) byBranch.set(l.branch, [...(byBranch.get(l.branch) ?? []), l]);
  let alerted = 0;
  for (const [branch, list] of byBranch) {
    const text = [T.sla(SLA_MIN), ...list.map((l) => `• ${short(l.name)} · ${svc(l.service)} · ${T.clinic[branch] ?? branch} · ${T.assigned}: ${who(l.assigned_to)} · ${Math.round((now - Date.parse(l.created_at)) / 60e3)}′`)].join('\n');
    const sent = await telegram(branchChat(branch), text);
    if (sent) {
      await db.from('leads').update({ sla_alerted_at: new Date().toISOString() }).in('id', list.map((l) => l.id));
      alerted += list.length;
    }
  }
  return { alerted, telegram: Boolean(env('TELEGRAM_BOT_TOKEN')) };
}

Deno.serve(async (req) => {
  const h = headers(req.headers.get('origin'));
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json(h, 405, { error: 'METHOD' });

  // The cron secret lives only in Vault; the database tells us whether the presented value matches.
  const presented = req.headers.get('x-cron-secret') ?? '';
  const fromCron = presented.length >= 24 &&
    (await db.rpc('crm_secret_ok', { p_name: 'crm_cron_secret', p_value: presented })).data === true;
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }
  let staff: { user_id: string; role: string; full_name: string | null; email: string | null } | null = null;
  if (!fromCron) {
    const origin = req.headers.get('origin');
    if (origin && !ORIGINS.includes(origin)) return json(h, 403, { error: 'ORIGIN' });
    const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data } = token ? await db.auth.getUser(token) : { data: { user: null } };
    if (!data.user) return json(h, 401, { error: 'UNAUTHENTICATED' });
    const { data: me } = await db.from('staff').select('user_id, role, active, full_name, email').eq('user_id', data.user.id).maybeSingle();
    // Any active staff member may report a problem; everything else is admin-only.
    if (!me?.active || (me.role !== 'admin' && !['feedback', 'tg_link_start', 'tg_link_check'].includes(String(body.action)))) return json(h, 403, { error: 'FORBIDDEN' });
    staff = me;
  }

  try {
    if (body.action === 'feedback') {
      if (!staff) return json(h, 403, { error: 'STAFF_ONLY' });
      const text = String(body.body ?? '').trim().slice(0, 2000);
      if (text.length < 3) return json(h, 400, { error: 'COMMENT_REQUIRED' });
      const since = new Date(Date.now() - 3600e3).toISOString();
      const { count: recent } = await db.from('crm_feedback').select('id', { count: 'exact', head: true }).eq('author', staff.user_id).gte('created_at', since);
      if ((recent ?? 0) >= 10) return json(h, 429, { error: 'RATE_LIMITED' });
      const page = String(body.page ?? '').replace(/[^a-z_-]/gi, '').slice(0, 60) || null;
      const name = staff.full_name || staff.email || '—';
      const { error } = await db.from('crm_feedback').insert({ author: staff.user_id, author_name: name, role: staff.role, page, body: text });
      if (error) return json(h, 500, { error: 'FAILED' });
      const role = ({ admin: LANG === 'ar' ? 'مدير' : 'admin', coordinator: LANG === 'ar' ? 'مبيعات' : 'sales', doctor: LANG === 'ar' ? 'طبيب' : 'doctor' } as Record<string, string>)[staff.role] ?? staff.role;
      const head = LANG === 'ar' ? `🛠 بلاغ مشكلة في الـCRM — ${name} (${role})` : `🛠 CRM problem report — ${name} (${role})`;
      const sent = await telegram(adminChats(), `${head}${page ? ` · ${page}` : ''}\n\n${text}`).catch(() => false);
      return json(h, 200, { ok: true, sent });
    }
    // A case waits for the doctor's approval: short alert (first name + initial, service, who sent it) — no medical details.
    if (body.action === 'review_alert') {
      if (!fromCron) return json(h, 403, { error: 'CRON_ONLY' });
      const id = String(body.lead_id ?? '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json(h, 400, { error: 'BAD_LEAD' });
      const { data: l } = await db.from('leads').select('name, service, review_status, review_requested_by').eq('id', id).maybeSingle();
      if (!l || l.review_status !== 'pending') return json(h, 200, { sent: false, skipped: 'not_pending' });
      const { data: reviewers } = await db.from('staff').select('telegram_chat_id').eq('active', true).eq('can_schedule', true).not('telegram_chat_id', 'is', null);
      const { data: by } = await db.from('staff').select('full_name, email').eq('user_id', l.review_requested_by).maybeSingle();
      const chats = (reviewers ?? []).map((r) => String(r.telegram_chat_id));
      const text = LANG === 'ar'
        ? `🩺 حالة جديدة تنتظر موافقتك (عملية)\n${short(l.name)} · ${svc(l.service)}\nأرسلها: ${by?.full_name || by?.email || '—'}\n\nافتح الـCRM ← «مراجعة الحالات»:\nhttps://crm.eliteplusclinic.com/`
        : `🩺 New case waiting for your approval (operation)\n${short(l.name)} · ${svc(l.service)}\nSent by: ${by?.full_name || by?.email || '—'}\n\nOpen the CRM → "Cases to review":\nhttps://crm.eliteplusclinic.com/`;
      const sent = chats.length ? await telegram(chats, text).catch(() => false) : false;
      return json(h, 200, { sent, reviewers: chats.length });
    }
    // Sales asks to close a lead as lost: the doctor decides. Reason + who asked; the comment stays in the CRM.
    if (body.action === 'loss_alert') {
      if (!fromCron) return json(h, 403, { error: 'CRON_ONLY' });
      const id = String(body.lead_id ?? '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json(h, 400, { error: 'BAD_LEAD' });
      const { data: l } = await db.from('leads').select('name, service, loss_status, loss_reason, loss_requested_by').eq('id', id).maybeSingle();
      if (!l || l.loss_status !== 'pending') return json(h, 200, { sent: false, skipped: 'not_pending' });
      const { data: reviewers } = await db.from('staff').select('telegram_chat_id').eq('active', true).eq('can_schedule', true).not('telegram_chat_id', 'is', null);
      const { data: by } = await db.from('staff').select('full_name, email').eq('user_id', l.loss_requested_by).maybeSingle();
      const REASON: Record<string, [string, string]> = { price: ['السعر', 'Price'], other_clinic: ['اختار عيادة أخرى', 'Chose another clinic'], not_candidate: ['غير مناسب طبيًا', 'Not a medical candidate'], unreachable: ['لا يمكن الوصول إليه', 'Unreachable'], timing: ['التوقيت غير مناسب', 'Bad timing'], not_serious: ['غير جاد', 'Not serious'], other: ['سبب آخر', 'Other reason'] };
      const reason = REASON[l.loss_reason ?? '']?.[LANG === 'ar' ? 0 : 1] ?? l.loss_reason ?? '—';
      const chats = (reviewers ?? []).map((r) => String(r.telegram_chat_id));
      const text = LANG === 'ar'
        ? `⚠️ طلب إغلاق عميل (خسارة) ينتظر قرارك\n${short(l.name)} · ${svc(l.service)}\nالسبب: ${reason}\nطلبه: ${by?.full_name || by?.email || '—'}\n\nافتح الـCRM ← «مراجعة الحالات» ← طلبات الإغلاق:\nhttps://crm.eliteplusclinic.com/`
        : `⚠️ Request to close a lead (lost) waiting for you\n${short(l.name)} · ${svc(l.service)}\nReason: ${reason}\nAsked by: ${by?.full_name || by?.email || '—'}\n\nOpen the CRM → "Cases to review" → close requests:\nhttps://crm.eliteplusclinic.com/`;
      const sent = chats.length ? await telegram(chats, text).catch(() => false) : false;
      return json(h, 200, { sent, reviewers: chats.length });
    }
    // Telegram linking: the person opens t.me/<bot>?start=<code>, presses Start, then we read the bot's updates for that code.
    if (body.action === 'tg_link_start' || body.action === 'tg_link_check') {
      if (!staff) return json(h, 403, { error: 'STAFF_ONLY' });
      const tok = env('TELEGRAM_BOT_TOKEN');
      if (!tok) return json(h, 200, { telegram: false });
      const me = await (await fetch(`https://api.telegram.org/bot${tok}/getMe`)).json();
      const bot = me.result?.username;
      if (body.action === 'tg_link_start') {
        const code = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
        await db.from('staff').update({ tg_link_token: code }).eq('user_id', staff.user_id);
        return json(h, 200, { url: `https://t.me/${bot}?start=${code}`, bot });
      }
      const { data: row } = await db.from('staff').select('tg_link_token').eq('user_id', staff.user_id).maybeSingle();
      const code = row?.tg_link_token;
      if (!code) return json(h, 200, { linked: false });
      const r = await (await fetch(`https://api.telegram.org/bot${tok}/getUpdates?allowed_updates=%5B%22message%22%5D`)).json();
      const hit = (r.result ?? []).map((u: { message?: { text?: string; chat?: { id: number; type: string } } }) => u.message)
        .find((m: { text?: string; chat?: { type: string } } | undefined) => m?.chat?.type === 'private' && m?.text?.trim() === `/start ${code}`);
      if (!hit) return json(h, 200, { linked: false });
      await db.from('staff').update({ telegram_chat_id: String(hit.chat.id), tg_link_token: null }).eq('user_id', staff.user_id);
      await telegram([String(hit.chat.id)], LANG === 'ar' ? '✅ تم ربط حسابك في Elite+ CRM — ستصلك هنا تنبيهات الحالات التي تنتظر موافقتك.' : '✅ Your Elite+ CRM account is linked — case alerts will arrive here.').catch(() => false);
      return json(h, 200, { linked: true });
    }
    if (body.action === 'sla') {
      if (!fromCron) return json(h, 403, { error: 'CRON_ONLY' });
      return json(h, 200, await sla());
    }
    // Setup helpers (cron secret only): list chats the bot has seen, and send a test line to given chats.
    if (body.action === 'tg_chats' || body.action === 'tg_test') {
      if (!fromCron) return json(h, 403, { error: 'CRON_ONLY' });
      const tok = env('TELEGRAM_BOT_TOKEN');
      if (!tok) return json(h, 200, { telegram: false });
      if (body.action === 'tg_chats') {
        const r = await fetch(`https://api.telegram.org/bot${tok}/getUpdates?allowed_updates=%5B%22message%22%2C%22my_chat_member%22%5D`);
        const j = await r.json();
        const me = await (await fetch(`https://api.telegram.org/bot${tok}/getMe`)).json();
        const chats = new Map<string, unknown>();
        for (const u of j.result ?? []) {
          const c = u.message?.chat ?? u.my_chat_member?.chat;
          if (c) chats.set(String(c.id), { id: c.id, type: c.type, title: c.title ?? null });
        }
        return json(h, 200, { bot: me.result?.username ?? null, ok: j.ok, chats: [...chats.values()] });
      }
      const ids = Array.isArray(body.chats) ? body.chats.map(String).filter((x) => /^-?\d{5,20}$/.test(x)) : [];
      const res: Record<string, unknown> = {};
      for (const id of ids) {
        const r = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: id, text: String(body.text ?? '✅ Elite+ CRM — test').slice(0, 300) }) });
        res[id] = (await r.json()).ok === true;
      }
      return json(h, 200, { sent: res });
    }
    const branch = ['rehab', 'sheraton', 'turkey'].includes(String(body.branch)) ? String(body.branch) : undefined;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(body.day ?? '')) ? String(body.day) : undefined;
    const messages = await daily(branch, day);
    const text = messages.map((m) => m.text).join('\n\n');
    const sent = await telegram(adminChats(), text);
    return json(h, 200, { sent, skipped: sent ? undefined : 'telegram_not_configured', messages });
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'crm-daily failed', err: String(e) }));
    return json(h, 500, { error: 'FAILED' });
  }
});
