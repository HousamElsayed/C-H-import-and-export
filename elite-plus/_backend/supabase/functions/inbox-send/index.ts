// Supabase Edge Function: POST /functions/v1/inbox-send — a staff reply from the CRM inbox to Messenger / Instagram / WhatsApp.
//   body {conversation_id, text}            → text reply
//   body {conversation_id, media_path}      → image / file the staff member uploaded to inbox-media/<conversation_id>/out/…
// Checks, in order: CRM session → active staff, not the doctor-only role → the conversation is visible to this person
// (row-level security on the caller's own session) → Meta's 24-hour window → per-person rate limit → size limits.
// Only then the message is stored ("sending"), sent with the server-held token, and marked sent / failed.
// Secrets: META_PAGE_TOKEN (Messenger + Instagram), WHATSAPP_TOKEN, optional META_GRAPH_VERSION. Deploy with verify_jwt = false
// (the session is verified here); CORS limited to the CRM origin.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const env = (k: string) => Deno.env.get(k) ?? '';
const URL_ = env('SUPABASE_URL');
const db = createClient(URL_, env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const ORIGINS = (env('CRM_ALLOWED_ORIGINS') || env('ALLOWED_ORIGINS')).split(',').map((s) => s.trim()).filter(Boolean);
const GRAPH = `https://graph.facebook.com/${env('META_GRAPH_VERSION') || 'v21.0'}`;
const WINDOW_MS = 24 * 3600e3;
const MAX_TEXT: Record<string, number> = { messenger: 2000, instagram: 1000, whatsapp: 4096 };
const PER_MINUTE = 20;
const MIME_KIND: Record<string, string> = { jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', gif: 'image', pdf: 'file', mp4: 'video' };
const MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf', mp4: 'video/mp4' };

function cors(origin: string | null) {
  return { 'Access-Control-Allow-Origin': origin && ORIGINS.includes(origin) ? origin : 'null', 'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-supabase-api-version', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
}
const json = (h: Record<string, string>, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...h, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function metaSend(conv: Record<string, string>, msg: { text?: string; link?: string; kind?: string; filename?: string }) {
  let url: string; let token: string; let body: unknown;
  if (conv.channel === 'whatsapp') {
    token = env('WHATSAPP_TOKEN'); url = `${GRAPH}/${conv.account_id}/messages`;
    body = msg.link
      ? { messaging_product: 'whatsapp', to: conv.external_user_id, type: msg.kind === 'image' ? 'image' : msg.kind === 'video' ? 'video' : 'document',
          [msg.kind === 'image' ? 'image' : msg.kind === 'video' ? 'video' : 'document']: { link: msg.link, ...(msg.kind === 'file' ? { filename: msg.filename } : {}) } }
      : { messaging_product: 'whatsapp', to: conv.external_user_id, type: 'text', text: { body: msg.text, preview_url: false } };
  } else {
    token = env('META_PAGE_TOKEN'); url = `${GRAPH}/me/messages`;
    body = { recipient: { id: conv.external_user_id }, messaging_type: 'RESPONSE',
      message: msg.link ? { attachment: { type: msg.kind === 'image' ? 'image' : msg.kind === 'video' ? 'video' : 'file', payload: { url: msg.link, is_reusable: false } } } : { text: msg.text } };
  }
  if (!token) return { ok: false, error: 'NOT_CONNECTED' };
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: String(j?.error?.message ?? `HTTP ${r.status}`).slice(0, 300), code: j?.error?.code };
  const id = conv.channel === 'whatsapp' ? j?.messages?.[0]?.id : j?.message_id;
  return { ok: true, id: typeof id === 'string' ? id : null };
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin'); const h = cors(origin);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json(h, 405, { error: 'METHOD' });
  if (origin && !ORIGINS.includes(origin)) return json(h, 403, { error: 'ORIGIN' });

  // 1. Who is calling: a signed-in, active staff member (not the doctor-only role).
  const auth = req.headers.get('authorization') ?? '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return json(h, 401, { error: 'UNAUTHENTICATED' });
  const { data: u } = await db.auth.getUser(token);
  if (!u?.user) return json(h, 401, { error: 'UNAUTHENTICATED' });
  const { data: me } = await db.from('staff').select('user_id, full_name, email, role, active').eq('user_id', u.user.id).maybeSingle();
  if (!me?.active || me.role === 'doctor') return json(h, 403, { error: 'FORBIDDEN' });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(h, 400, { error: 'BAD_JSON' }); }
  const convId = String(body.conversation_id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(convId)) return json(h, 400, { error: 'NOT_FOUND' });

  // 2. The conversation must be visible to THIS person: read it through their own session (row-level security).
  const asUser = createClient(URL_, env('SUPABASE_ANON_KEY'), { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } } });
  const { data: conv } = await asUser.from('conversations').select('id, channel, account_id, external_user_id, last_inbound_at').eq('id', convId).maybeSingle();
  if (!conv) return json(h, 404, { error: 'NOT_FOUND' });

  // 3. Meta's 24-hour rule: free replies only within 24 h of the patient's last message.
  if (!conv.last_inbound_at || Date.now() - Date.parse(conv.last_inbound_at) > WINDOW_MS) return json(h, 409, { error: 'WINDOW_CLOSED' });

  // 4. Rate limit per staff member.
  const { count } = await db.from('messages').select('id', { count: 'exact', head: true }).eq('sent_by', me.user_id).gte('created_at', new Date(Date.now() - 60e3).toISOString());
  if ((count ?? 0) >= PER_MINUTE) return json(h, 429, { error: 'RATE_LIMITED' });

  // 5. Content.
  const text = typeof body.text === 'string' ? body.text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim() : '';
  const mediaPath = typeof body.media_path === 'string' ? body.media_path : '';
  let kind = 'text'; let link: string | undefined; let mime: string | null = null; let filename: string | undefined;
  if (mediaPath) {
    const m = mediaPath.match(/^([0-9a-f-]{36})\/out\/[0-9a-f-]{36}\.([a-z0-9]{2,5})$/i);
    if (!m || m[1] !== convId || !MIME_KIND[m[2].toLowerCase()]) return json(h, 400, { error: 'BAD_FILE' });
    const ext = m[2].toLowerCase(); kind = MIME_KIND[ext]; mime = MIME[ext]; filename = `Elite-Plus.${ext}`;
    if (conv.channel === 'instagram' && kind === 'file') return json(h, 400, { error: 'BAD_FILE' });   // Instagram: images / video only
    const { data: signed } = await db.storage.from('inbox-media').createSignedUrl(mediaPath, 600);  // Meta fetches it within minutes
    if (!signed?.signedUrl) return json(h, 400, { error: 'BAD_FILE' });
    link = signed.signedUrl;
  } else {
    if (!text) return json(h, 400, { error: 'COMMENT_REQUIRED' });
    if (text.length > (MAX_TEXT[conv.channel] ?? 1000)) return json(h, 400, { error: 'TOO_LONG' });
  }

  // 6. Store, send, record the result.
  const name = me.full_name || me.email || '—';
  const { data: row, error: ie } = await db.from('messages').insert({ conversation_id: conv.id, direction: 'out', kind, body: mediaPath ? null : text,
    media_path: mediaPath || null, media_mime: mime, status: 'sending', sent_by: me.user_id, sent_name: name }).select('id').single();
  if (ie || !row) return json(h, 500, { error: 'FAILED' });
  const res = await metaSend(conv as Record<string, string>, mediaPath ? { link, kind, filename } : { text });
  if (!res.ok) {
    await db.from('messages').update({ status: 'failed', error: res.error }).eq('id', row.id);
    console.error(JSON.stringify({ level: 'error', msg: 'send failed', channel: conv.channel, code: res.code ?? null }));
    return json(h, 502, { error: res.error === 'NOT_CONNECTED' ? 'NOT_CONNECTED' : 'SEND_FAILED', id: row.id });
  }
  // The webhook echo may already have attached Meta's id; never overwrite a later status.
  await db.from('messages').update({ status: 'sent', ...(res.id ? { external_id: res.id } : {}) }).eq('id', row.id).eq('status', 'sending');
  await db.rpc('inbox_after_send', { p_conversation: conv.id, p_preview: mediaPath ? (kind === 'image' ? '📷' : '📎') : text });
  return json(h, 200, { ok: true, id: row.id });
});
