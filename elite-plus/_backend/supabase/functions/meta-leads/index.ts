// Supabase Edge Function: /functions/v1/meta-leads — the single Meta webhook for the CRM:
//   • Facebook + Instagram Lead Ads → CRM leads (object "page", field "leadgen")
//   • Messenger (object "page"), Instagram Direct (object "instagram") and WhatsApp Cloud API
//     (object "whatsapp_business_account", fields "messages" + "smb_message_echoes") → the CRM inbox.
//   GET  ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…   → Meta's webhook check (answers the challenge)
//   POST (Meta "leadgen" webhook, signed X-Hub-Signature-256)     → fetch each lead from the Graph API, create it in the
//        CRM (Egypt team, auto-assigned to sales, linked to the campaign by name) or, if the phone is already known,
//        add a timeline note to that client. Every Meta lead id is processed once (table meta_leadgen).
// Secrets: META_APP_SECRET (signature), META_VERIFY_TOKEN (webhook check), META_PAGE_TOKEN (long-lived Page token with
// leads_retrieval, pages_messaging, instagram_manage_messages), WHATSAPP_TOKEN (system-user token with
// whatsapp_business_messaging), optional META_GRAPH_VERSION (default v21.0). Telegram: TELEGRAM_BOT_TOKEN + ROUTING_JSON / TELEGRAM_CHAT_ID.
// Deploy with verify_jwt = false (Meta does not send a Supabase token; the signature is checked instead).
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { validSignature, leadgenEvents, mapLead, extrasText } from './core.js';
import { messagingEvents, preview, MEDIA_EXT, baseMime } from './inbox.js';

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

// ------------------------------------------------------------------ inbox
const MAX_MEDIA = 16 * 1024 * 1024;
// Copy a patient's photo / voice note into private storage (Meta's links expire). Messenger/Instagram give a CDN url,
// WhatsApp gives a media id that is exchanged for a short-lived url with the WhatsApp token.
async function storeMedia(convId: string, msgId: string, media: { url?: string; id?: string; mime?: string | null }) {
  let url = media.url; let headers: Record<string, string> = {};
  if (media.id) {
    const tok = env('WHATSAPP_TOKEN'); if (!tok) return;
    const meta = await (await fetch(`${GRAPH}/${media.id}`, { headers: { Authorization: `Bearer ${tok}` } })).json().catch(() => ({}));
    if (typeof meta?.url !== 'string' || (meta.file_size && meta.file_size > MAX_MEDIA)) return;
    url = meta.url; headers = { Authorization: `Bearer ${tok}` };
  }
  if (!url || !/^https:\/\/[a-z0-9.-]+\.(fbcdn\.net|facebook\.com|fbsbx\.com|cdninstagram\.com|whatsapp\.net)\//i.test(url)) return;
  const r = await fetch(url, { headers });
  if (!r.ok) return;
  const mime = baseMime(r.headers.get('content-type') || media.mime);
  const ext = MEDIA_EXT[mime as keyof typeof MEDIA_EXT];
  if (!ext) return;
  const buf = new Uint8Array(await r.arrayBuffer());
  if (!buf.length || buf.length > MAX_MEDIA) return;
  const path = `${convId}/${msgId}.${ext}`;
  const { error } = await db.storage.from('inbox-media').upload(path, buf, { contentType: mime, upsert: true });
  if (!error) await db.rpc('inbox_set_media', { p_message: msgId, p_path: path, p_mime: mime });
}

// Display name of a Messenger / Instagram user (first message only).
async function profileName(channel: string, user: string) {
  const tok = env('META_PAGE_TOKEN'); if (!tok) return null;
  const fields = channel === 'instagram' ? 'name,username' : 'first_name,last_name';
  const j = await (await fetch(`${GRAPH}/${user}?fields=${fields}`, { headers: { Authorization: `Bearer ${tok}` } })).json().catch(() => ({}));
  const name = channel === 'instagram' ? (j?.name || j?.username) : [j?.first_name, j?.last_name].filter(Boolean).join(' ');
  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : null;
}

async function processMessaging(ev: Record<string, any>) {
  if (ev.type === 'status') { await db.rpc('inbox_status', { p_external_id: ev.external_id, p_status: ev.status, p_error: ev.error ?? null }); return 'status'; }
  if (ev.type === 'read') { await db.rpc('inbox_read_upto', { p_channel: ev.channel, p_account: ev.account_id, p_user: ev.external_user_id, p_at: ev.at }); return 'read'; }
  let name = ev.name ?? null;
  if (!name && ev.type === 'message' && ev.channel !== 'whatsapp') {
    const { data: c } = await db.from('conversations').select('name').eq('channel', ev.channel).eq('account_id', ev.account_id).eq('external_user_id', ev.external_user_id).maybeSingle();
    if (!c?.name) name = await profileName(ev.channel, ev.external_user_id).catch(() => null);
  }
  const { data, error } = await db.rpc('inbox_ingest', { p: { type: ev.type, channel: ev.channel, account_id: ev.account_id,
    external_user_id: ev.external_user_id, external_id: ev.external_id, kind: ev.kind, text: ev.text, mime: ev.media?.mime ?? null,
    name, preview: preview(ev), at: ev.at } });
  if (error) throw new Error(`ingest: ${error.message}`);
  if (data?.inserted && data?.message_id && ev.media && ev.type === 'message') {
    await storeMedia(data.conversation_id, data.message_id, ev.media).catch((e) => log('error', 'media failed', { err: String(e) }));
  }
  return data?.inserted ? ev.type : 'duplicate';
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
  let failed = 0;
  for (const ev of messagingEvents(payload)) {
    try { await processMessaging(ev); } catch (e) { failed++; log('error', 'messaging failed', { channel: ev.channel, err: String(e) }); }
  }
  const events = leadgenEvents(payload);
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
