// Supabase Edge Function: /functions/v1/meta-leads — Facebook + Instagram Lead Ads → CRM leads.
//   GET  ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…   → Meta's webhook check (answers the challenge)
//   POST (Meta "leadgen" webhook, signed X-Hub-Signature-256)     → fetch each lead from the Graph API, create it in the
//        CRM (Egypt team, auto-assigned to sales, linked to the campaign by name) or, if the phone is already known,
//        add a timeline note to that client. Every Meta lead id is processed once (table meta_leadgen).
// Secrets: META_APP_SECRET (signature), META_VERIFY_TOKEN (webhook check), META_PAGE_TOKEN (long-lived Page token with
// leads_retrieval), optional META_GRAPH_VERSION (default v21.0). Telegram: TELEGRAM_BOT_TOKEN + ROUTING_JSON / TELEGRAM_CHAT_ID.
// Deploy with verify_jwt = false (Meta does not send a Supabase token; the signature is checked instead).
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { validSignature, leadgenEvents, mapLead, extrasText } from './core.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const GRAPH = `https://graph.facebook.com/${env('META_GRAPH_VERSION') || 'v21.0'}`;
const log = (level: string, msg: string, extra: Record<string, unknown> = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ level, msg, ...extra }));
const text = (status: number, body: string) => new Response(body, { status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });

async function graphLead(id: string) {
  const token = env('META_PAGE_TOKEN');
  const get = async (fields: string) => {
    const r = await fetch(`${GRAPH}/${id}?fields=${fields}`, { headers: { Authorization: `Bearer ${token}` } });
    return { ok: r.ok, j: await r.json().catch(() => ({})) };
  };
  // Ad / campaign names need extra permissions; fall back to the lead itself if they are not granted.
  let r = await get('created_time,field_data,form_id,platform,is_organic,ad_id,ad_name,adset_name,campaign_id,campaign_name');
  if (!r.ok) r = await get('created_time,field_data,form_id,platform,is_organic');
  if (!r.ok) throw new Error(`graph ${r.j?.error?.code ?? '?'}: ${String(r.j?.error?.message ?? '').slice(0, 200)}`);
  return r.j;
}

async function notify(name: string, platform: string, campaign: string | undefined, repeat: boolean) {
  const tg = env('TELEGRAM_BOT_TOKEN');
  let chat = env('TELEGRAM_CHAT_ID');
  try { const r = JSON.parse(env('ROUTING_JSON') || '{}'); chat = r.egypt?.telegramChatId || r.unsure?.telegramChatId || chat; } catch { /* ignore */ }
  if (!tg || !chat) return;
  const p = name.trim().split(/\s+/); const short = p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0];
  const src = platform === 'instagram' ? 'Instagram' : 'Facebook';
  const body = repeat
    ? `🔁 عميل موجود ملأ نموذج ${src} تاني: ${short}${campaign ? `\nالحملة: ${campaign}` : ''}\nhttps://crm.eliteplusclinic.com/`
    : `📣 عميل جديد من ${src}: ${short}${campaign ? `\nالحملة: ${campaign}` : ''}\nhttps://crm.eliteplusclinic.com/`;
  await fetch(`https://api.telegram.org/bot${tg}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: body, disable_web_page_preview: true }) }).catch(() => {});
}

async function processOne(ev: { leadgen_id: string; page_id: string | null; form_id: string | null; ad_id: string | null }) {
  await db.from('meta_leadgen').upsert({ leadgen_id: ev.leadgen_id, page_id: ev.page_id, form_id: ev.form_id, ad_id: ev.ad_id }, { onConflict: 'leadgen_id', ignoreDuplicates: true });
  const { data: seen } = await db.from('meta_leadgen').select('status, attempts').eq('leadgen_id', ev.leadgen_id).maybeSingle();
  if (seen && ['done', 'repeat'].includes(seen.status)) return 'skip';
  await db.from('meta_leadgen').update({ attempts: (seen?.attempts ?? 0) + 1 }).eq('leadgen_id', ev.leadgen_id);

  const lead = await graphLead(ev.leadgen_id);   // throws → Meta retries the delivery later
  const m = mapLead(lead, ev);
  if ('error' in m) {
    await db.from('meta_leadgen').update({ status: 'error', error: `invalid ${m.error}`, platform: lead?.platform ?? null }).eq('leadgen_id', ev.leadgen_id);
    return 'invalid';
  }
  const note = extrasText(m.extras, m.platform);
  const { data: existing } = await db.from('leads').select('id').eq('phone', m.row.phone).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (existing) {
    await db.from('lead_events').insert({ lead_id: existing.id, author_name: 'Meta Lead Ads', kind: 'system', body: note,
      meta: { action: 'meta_form', source: m.platform, repeat: true, campaign: m.row.attribution.utm_campaign ?? null } });
    await db.from('meta_leadgen').update({ status: 'repeat', lead_id: existing.id, platform: m.platform, error: null }).eq('leadgen_id', ev.leadgen_id);
    await notify(m.row.name, m.platform, m.row.attribution.utm_campaign, true);
    return 'repeat';
  }
  const id = crypto.randomUUID();
  const { error } = await db.from('leads').insert({ id, ...m.row });
  if (error) throw new Error(`insert: ${error.message}`);
  await db.from('lead_events').insert({ lead_id: id, author_name: 'Meta Lead Ads', kind: 'system', body: note,
    meta: { action: 'meta_form', source: m.platform, campaign: m.row.attribution.utm_campaign ?? null } });
  await db.from('meta_leadgen').update({ status: 'done', lead_id: id, platform: m.platform, error: null }).eq('leadgen_id', ev.leadgen_id);
  await notify(m.row.name, m.platform, m.row.attribution.utm_campaign, false);
  return 'done';
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === 'GET') {
    const ok = url.searchParams.get('hub.mode') === 'subscribe' && env('META_VERIFY_TOKEN').length >= 16 &&
      url.searchParams.get('hub.verify_token') === env('META_VERIFY_TOKEN');
    return ok ? text(200, url.searchParams.get('hub.challenge') ?? '') : text(403, 'forbidden');
  }
  if (req.method !== 'POST') return text(405, 'method');

  const raw = await req.text();
  if (raw.length > 200_000) return text(413, 'too large');
  if (!(await validSignature(raw, req.headers.get('x-hub-signature-256'), env('META_APP_SECRET')))) {
    log('error', 'bad signature');
    return text(401, 'bad signature');
  }
  let payload: unknown;
  try { payload = JSON.parse(raw); } catch { return text(400, 'bad json'); }
  const events = leadgenEvents(payload);
  let failed = 0;
  for (const ev of events.slice(0, 50)) {
    try {
      const r = await processOne(ev);
      log('info', 'leadgen', { id: ev.leadgen_id, result: r });
    } catch (e) {
      failed++;
      log('error', 'leadgen failed', { id: ev.leadgen_id, err: String(e) });
      await db.from('meta_leadgen').update({ status: 'error', error: String(e).slice(0, 500) }).eq('leadgen_id', ev.leadgen_id);
    }
  }
  // A non-200 makes Meta retry the whole delivery later; already-processed ids are skipped.
  return failed ? text(500, 'retry') : text(200, 'ok');
});
