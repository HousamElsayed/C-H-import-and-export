// Runtime-agnostic logic for Meta Lead Ads → CRM (runs in Supabase Edge / Deno and in Node for tests).

/** Constant-time check of Meta's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body with the app secret). */
export async function validSignature(rawBody, header, appSecret) {
  if (!appSecret || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  const got = header.slice(7).toLowerCase();
  if (got.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

/** Leadgen events in a webhook payload: [{ leadgen_id, page_id, form_id, ad_id }]. */
export function leadgenEvents(payload) {
  const out = [];
  if (!payload || payload.object !== 'page' || !Array.isArray(payload.entry)) return out;
  for (const e of payload.entry) {
    for (const c of Array.isArray(e?.changes) ? e.changes : []) {
      const v = c?.value;
      if (c?.field !== 'leadgen' || !v) continue;
      const id = String(v.leadgen_id ?? '');
      if (!/^[0-9]{5,30}$/.test(id)) continue;
      out.push({ leadgen_id: id, page_id: v.page_id ? String(v.page_id) : null, form_id: v.form_id ? String(v.form_id) : null, ad_id: v.ad_id ? String(v.ad_id) : null });
    }
  }
  return out;
}

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
/** Phone as typed in a Meta form → E.164. Egyptian local numbers (01x…) become +20…; returns null if unusable. */
export function normalizePhone(raw) {
  let p = String(raw ?? '').replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d))).replace(/[\s\-().]/g, '').replace(/^00/, '+');
  if (/^01[0125]\d{8}$/.test(p)) p = '+2' + p;
  else if (/^20\d{10}$/.test(p)) p = '+' + p;
  else if (/^1[0125]\d{8}$/.test(p)) p = '+20' + p;
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

const COUNTRY_BY_CODE = [['+20', 'EG'], ['+90', 'TR'], ['+966', 'SA'], ['+971', 'AE'], ['+965', 'KW'], ['+974', 'QA'], ['+973', 'BH'], ['+968', 'OM'], ['+962', 'JO'], ['+964', 'IQ'], ['+218', 'LY'], ['+249', 'SD'], ['+44', 'GB'], ['+49', 'DE'], ['+1', 'US']];
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const STANDARD = new Set(['full_name', 'first_name', 'last_name', 'phone_number', 'email', 'city', 'country']);

/**
 * Graph API lead object → { row, extras } for public.leads, or { error }.
 * extras = the custom questions answered in the form ([[question, answer]]), shown on the client timeline.
 */
export function mapLead(lead, ev) {
  const f = {};
  for (const x of Array.isArray(lead?.field_data) ? lead.field_data : []) {
    if (x?.name) f[String(x.name)] = Array.isArray(x.values) ? x.values.map((v) => clean(v, 300)).filter(Boolean).join(', ') : '';
  }
  const name = clean(f.full_name || [f.first_name, f.last_name].filter(Boolean).join(' '), 120);
  const phone = normalizePhone(f.phone_number);
  if (name.length < 2) return { error: 'NAME' };
  if (!phone) return { error: 'PHONE' };
  const email = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/.test(f.email || '') ? f.email.toLowerCase() : null;
  const platform = String(lead?.platform || '').toLowerCase() === 'ig' ? 'instagram' : 'facebook';
  const country = (COUNTRY_BY_CODE.find(([c]) => phone.startsWith(c)) || [null, 'EG'])[1];
  const created = lead?.created_time && !Number.isNaN(Date.parse(lead.created_time)) ? new Date(lead.created_time).toISOString() : new Date().toISOString();
  const extras = Object.entries(f).filter(([k, v]) => !STANDARD.has(k) && v).slice(0, 20).map(([k, v]) => [clean(k.replace(/_/g, ' '), 120), v]);
  const attribution = {
    utm_source: platform, utm_medium: 'lead_form',
    ...(lead?.campaign_name ? { utm_campaign: clean(lead.campaign_name, 300) } : {}),
    ...(lead?.adset_name ? { utm_term: clean(lead.adset_name, 300) } : {}),
    ...(lead?.ad_name ? { utm_content: clean(lead.ad_name, 300) } : {}),
    meta_lead_id: ev.leadgen_id, ...(ev.form_id || lead?.form_id ? { meta_form_id: String(ev.form_id || lead.form_id) } : {}),
    ...(lead?.is_organic ? { meta_organic: true } : {}),
  };
  const row = {
    created_at: created, status: 'new', lang: 'ar', name, country, phone, email, branch: 'egypt', source: platform,
    attribution, answers: {}, consent_given: false,
  };
  return { row, extras, platform };
}

/** Timeline text for the form's own questions. */
export function extrasText(extras, platform) {
  const head = platform === 'instagram' ? 'Instagram lead form' : 'Facebook lead form';
  return [head, ...extras.map(([q, a]) => `• ${q}: ${a}`)].join('\n').slice(0, 4000);
}
