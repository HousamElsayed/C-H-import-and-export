// Runtime-agnostic parsing of Meta messaging webhooks (Messenger, Instagram Direct, WhatsApp Cloud API incl. the
// WhatsApp Business app "coexistence" echoes) into one flat event shape. No I/O here — tested in Node.
//
// Event: { type: 'message' | 'echo' | 'status' | 'read',
//          channel: 'messenger' | 'instagram' | 'whatsapp', account_id, external_user_id,
//          external_id, kind, text, media: { url?, id?, mime?, name? } | null, at (ISO),
//          name?, status?, error?, from_app? }

const cut = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, n) : '');
const iso = (t) => {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return new Date().toISOString();
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();    // WhatsApp: seconds; Messenger/Instagram: milliseconds
};
const ID = /^[A-Za-z0-9_.:=+\-]{1,200}$/;
const ok = (s) => typeof s === 'string' && ID.test(s);
const KIND = { image: 'image', audio: 'audio', video: 'video', file: 'file', document: 'file', sticker: 'sticker', location: 'location' };

// Messenger + Instagram share the "messaging" format.
function fromMessaging(channel, entry) {
  const out = [];
  for (const m of Array.isArray(entry?.messaging) ? entry.messaging : []) {
    const sender = String(m?.sender?.id ?? ''); const recipient = String(m?.recipient?.id ?? '');
    const at = iso(m?.timestamp);
    if (m?.message) {
      const echo = m.message.is_echo === true;
      const account_id = echo ? sender : recipient; const user = echo ? recipient : sender;
      const mid = String(m.message.mid ?? '');
      if (!ok(account_id) || !ok(user) || !ok(mid)) continue;
      if (m.message.is_deleted) continue;
      const att = Array.isArray(m.message.attachments) ? m.message.attachments[0] : null;
      let kind = 'text'; let media = null;
      if (att) {
        const t = String(att.type ?? '');
        if (m.message.sticker_id || t === 'sticker') kind = 'sticker';
        else kind = KIND[t] || 'other';
        const url = att?.payload?.url;
        if (typeof url === 'string' && /^https:\/\//.test(url)) media = { url };
      }
      const text = cut(m.message.text, 4096) || (att?.type === 'share' || att?.type === 'story_mention' ? cut(att?.payload?.url, 500) : '');
      out.push({ type: echo ? 'echo' : 'message', channel, account_id, external_user_id: user, external_id: mid, kind, text, media, at,
        from_app: echo && m.message.app_id ? String(m.message.app_id) : null });
    } else if (m?.delivery && Array.isArray(m.delivery.mids)) {
      for (const mid of m.delivery.mids) if (ok(String(mid))) out.push({ type: 'status', channel, external_id: String(mid), status: 'delivered', at });
    } else if (m?.read) {
      // Messenger: watermark (everything before it is read); Instagram: the read message id.
      const user = sender; const account_id = recipient;
      if (ok(user) && ok(account_id)) out.push({ type: 'read', channel, account_id, external_user_id: user, external_id: ok(String(m.read.mid ?? '')) ? String(m.read.mid) : null, at: m.read.watermark ? iso(m.read.watermark) : at });
    }
  }
  return out;
}

function waMessage(msg) {
  const t = String(msg?.type ?? '');
  let kind = KIND[t] || (t === 'text' ? 'text' : 'other'); let text = ''; let media = null;
  if (t === 'text') text = cut(msg.text?.body, 4096);
  else if (['image', 'audio', 'video', 'document', 'sticker'].includes(t)) {
    const m = msg[t] || {};
    if (ok(String(m.id ?? ''))) media = { id: String(m.id), mime: cut(m.mime_type, 100) || null, name: cut(m.filename, 120) || null };
    text = cut(m.caption, 1024);
    if (t === 'document' && !text) text = cut(m.filename, 120);
  } else if (t === 'location') {
    const l = msg.location || {};
    text = [cut(l.name, 120), cut(l.address, 200), Number.isFinite(+l.latitude) && Number.isFinite(+l.longitude) ? `https://maps.google.com/?q=${+l.latitude},${+l.longitude}` : ''].filter(Boolean).join(' · ');
  } else if (t === 'button') { kind = 'text'; text = cut(msg.button?.text, 500); }
  else if (t === 'interactive') { kind = 'text'; text = cut(msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title, 500); }
  else if (t === 'reaction') { kind = 'text'; text = cut(msg.reaction?.emoji, 20); }
  else if (t === 'contacts') { kind = 'other'; text = cut((msg.contacts || []).map((c) => `${c?.name?.formatted_name ?? ''} ${(c?.phones || []).map((p) => p?.phone).join(', ')}`).join(' | '), 500); }
  return { kind, text, media };
}

function fromWhatsApp(entry) {
  const out = [];
  for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
    const v = ch?.value || {};
    const account_id = String(v?.metadata?.phone_number_id ?? '');
    if (!ok(account_id)) continue;
    if (ch.field === 'messages') {
      const names = {};
      for (const c of Array.isArray(v.contacts) ? v.contacts : []) if (c?.wa_id) names[String(c.wa_id)] = cut(c?.profile?.name, 120);
      for (const msg of Array.isArray(v.messages) ? v.messages : []) {
        const from = String(msg?.from ?? ''); const id = String(msg?.id ?? '');
        if (!/^[0-9]{6,15}$/.test(from) || !ok(id)) continue;
        out.push({ type: 'message', channel: 'whatsapp', account_id, external_user_id: from, external_id: id, at: iso(msg.timestamp), name: names[from] || null, ...waMessage(msg) });
      }
      for (const s of Array.isArray(v.statuses) ? v.statuses : []) {
        const id = String(s?.id ?? ''); const st = String(s?.status ?? '');
        if (!ok(id) || !['sent', 'delivered', 'read', 'failed'].includes(st)) continue;
        out.push({ type: 'status', channel: 'whatsapp', external_id: id, status: st, at: iso(s.timestamp),
          error: st === 'failed' ? cut(s?.errors?.[0]?.title || s?.errors?.[0]?.message || 'failed', 300) : null });
      }
    } else if (ch.field === 'smb_message_echoes') {
      // Coexistence: a reply typed in the WhatsApp Business app on the phone.
      for (const msg of Array.isArray(v.message_echoes) ? v.message_echoes : []) {
        const to = String(msg?.to ?? ''); const id = String(msg?.id ?? '');
        if (!/^[0-9]{6,15}$/.test(to) || !ok(id)) continue;
        out.push({ type: 'echo', channel: 'whatsapp', account_id, external_user_id: to, external_id: id, at: iso(msg.timestamp), from_app: null, ...waMessage(msg) });
      }
    }
  }
  return out;
}

/** All messaging events in one webhook payload (leadgen is handled separately). */
export function messagingEvents(payload) {
  if (!payload || !Array.isArray(payload.entry)) return [];
  const out = [];
  for (const e of payload.entry.slice(0, 100)) {
    if (payload.object === 'page') out.push(...fromMessaging('messenger', e));
    else if (payload.object === 'instagram') out.push(...fromMessaging('instagram', e));
    else if (payload.object === 'whatsapp_business_account') out.push(...fromWhatsApp(e));
  }
  return out.slice(0, 200);
}

/** One-line preview for the conversation list. */
export function preview(ev) {
  const label = { image: '📷', audio: '🎤', video: '🎬', file: '📎', sticker: '🙂', location: '📍', other: '•' }[ev.kind] || '';
  return cut(`${label ? label + ' ' : ''}${ev.text || ''}`.trim() || label, 200);
}

/** Status order — never move a message backwards (read → delivered). */
export const STATUS_RANK = { sending: 0, sent: 1, delivered: 2, read: 3, failed: 4, received: 0 };

/** Allowed media types and file extensions for the private store. */
export const MEDIA_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'application/pdf': 'pdf' };
export const baseMime = (m) => String(m || '').split(';')[0].trim().toLowerCase();
