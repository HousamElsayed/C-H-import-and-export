// Supabase Edge Function: POST /functions/v1/crm-admin — staff accounts for the Elite+ CRM.
// Actions (caller must be an active admin, except backup_start, backup_confirm and the public recover_backup):
//   create         {email, full_name, role, branch, phone}  → {user_id, temp_password}
//   update         {user_id, full_name?, role?, branch?, phone?, active?, email?}
//   reset_password {user_id}                                  → {temp_password}
//   erase_patient  {lead_id, reason?}  → deletes the patient's files and every record of them (same lead id, or the
//                  same phone number), then logs only the date, who erased and how many records/files.
//   backup_start   {email}  (any active staff) → saves a personal BACKUP email and sends it a 6-digit code (Zoho SMTP).
//                  Without SMTP settings the address is saved unverified and {mailer:false} is returned.
//   backup_confirm {code}   (any active staff) → the backup email is verified (5 tries, 15 minutes).
//   recover_backup {email}  (PUBLIC, no session) → if that login has a verified backup email, a password-reset link is
//                  sent there. Always answers {ok:true}, so it never reveals which emails exist. Max one per 10 minutes.
// Logins are the clinic mailboxes (…@eliteplusclinic.com); the CRM proves the mailbox with a one-time link.
// SMTP env (function secrets): SMTP_HOST (default smtp.zoho.com), SMTP_PORT (465), SMTP_USER, SMTP_PASS, MAIL_FROM, CRM_URL.
// Owner accounts (staff.is_owner, set only in the database): only an owner may create / change / reset another admin,
// grant can_schedule or can_see_previous (also to themselves), or erase a patient. Other admins manage non-admin staff.
// Bootstrap: while NO active admin exists, a request carrying header x-bootstrap = Vault secret 'crm_bootstrap_token' may
// create the first admin. It switches itself off as soon as one admin exists.
// Deploy with verify_jwt = false: the function verifies the caller's session itself (publishable keys are not JWTs).
import { createClient } from 'jsr:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.16';

const env = (k: string) => Deno.env.get(k) ?? '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const ORIGINS = (env('CRM_ALLOWED_ORIGINS') || env('ALLOWED_ORIGINS')).split(',').map((s) => s.trim()).filter(Boolean);
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/;
const CLINIC_DOMAIN = /@eliteplusclinic\.com$/i;
const CRM_URL = env('CRM_URL') || 'https://crm.eliteplusclinic.com/';

// Mail through the clinic's Zoho account (port 465, TLS). Returns false when SMTP is not configured yet.
const mailerOn = () => Boolean(env('SMTP_USER') && env('SMTP_PASS'));
async function sendMail(to: string, subject: string, text: string, html: string) {
  if (!mailerOn()) return false;
  const t = nodemailer.createTransport({ host: env('SMTP_HOST') || 'smtp.zoho.com', port: Number(env('SMTP_PORT') || 465), secure: true,
    auth: { user: env('SMTP_USER'), pass: env('SMTP_PASS') } });
  await t.sendMail({ from: env('MAIL_FROM') || `Elite+ CRM <${env('SMTP_USER')}>`, to, subject, text, html });
  return true;
}
const mailHtml = (lines: string[], button?: { href: string; label: string }) =>
  `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#0b1f30;text-align:center">` +
  `<p style="font-size:20px;font-weight:700;color:#073251;margin:0 0 16px">Elite+ CRM</p>` +
  lines.map((l) => `<p style="font-size:15px;line-height:1.7;margin:0 0 10px">${l}</p>`).join('') +
  (button ? `<p style="margin:22px 0"><a href="${button.href}" style="background:#f59345;color:#fff;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:700;display:inline-block">${button.label}</a></p>` : '') +
  `<p style="font-size:12px;color:#6b7c8b;margin-top:20px">If you did not ask for this, ignore this email. · لو مطلبتش ده، تجاهل الرسالة.</p></div>`;
async function sha256(s: string) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
}
const sixDigits = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');

function cors(origin: string | null) {
  const ok = origin && ORIGINS.includes(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin! : 'null',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-supabase-api-version, x-bootstrap',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}
const json = (h: Record<string, string>, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...h, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// 14 chars from an unambiguous alphabet, from the CSPRNG.
function tempPassword() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(14));
  return Array.from(b, (x) => a[x % a.length]).join('');
}
function cleanStaff(input: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  if ('full_name' in input) {
    const n = String(input.full_name ?? '').trim();
    if (n.length < 2 || n.length > 80) throw new Error('BAD_NAME');
    out.full_name = n;
  }
  if ('role' in input) {
    if (!['admin', 'coordinator', 'doctor'].includes(String(input.role))) throw new Error('BAD_ROLE');
    out.role = input.role;
  }
  if ('branch' in input) {
    const b = input.branch === '' || input.branch == null ? null : String(input.branch);
    if (b !== null && !['egypt', 'turkey'].includes(b)) throw new Error('BAD_BRANCH');
    out.branch = b;
  }
  if ('phone' in input) {
    const p = input.phone == null || input.phone === '' ? null : String(input.phone).trim();
    if (p !== null && !/^\+[1-9][0-9 ]{7,18}$/.test(p)) throw new Error('BAD_PHONE');
    out.phone = p;
  }
  if ('active' in input) out.active = Boolean(input.active);
  if ('can_schedule' in input) out.can_schedule = Boolean(input.can_schedule);
  if ('can_see_previous' in input) out.can_see_previous = Boolean(input.can_see_previous);
  return out;
}

Deno.serve(async (req) => {
  const h = cors(req.headers.get('origin'));
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json(h, 405, { error: 'METHOD' });
  const origin = req.headers.get('origin');
  if (origin && !ORIGINS.includes(origin)) return json(h, 403, { error: 'ORIGIN' });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json(h, 400, { error: 'BAD_JSON' }); }
  const action = String(body.action ?? '');

  // Public: "send the reset link to my backup email". Same answer whatever happens (no account discovery).
  if (action === 'recover_backup') {
    const login = String(body.email ?? '').trim().toLowerCase();
    if (EMAIL.test(login) && mailerOn()) {
      const { data: s } = await db.from('staff').select('user_id, active, backup_email, backup_email_at, recover_sent_at').eq('email', login).maybeSingle();
      const recent = s?.recover_sent_at && Date.now() - Date.parse(s.recover_sent_at) < 10 * 60e3;
      if (s?.active && s.backup_email && s.backup_email_at && !recent) {
        await db.from('staff').update({ recover_sent_at: new Date().toISOString() }).eq('user_id', s.user_id);
        const { data: link } = await db.auth.admin.generateLink({ type: 'recovery', email: login, options: { redirectTo: CRM_URL } });
        const href = link?.properties?.action_link;
        if (href) {
          await sendMail(s.backup_email, 'Elite+ CRM — reset your password · إعادة تعيين كلمة المرور',
            `Reset your Elite+ CRM password (${login}): ${href}\nThe link works once and expires in 1 hour.`,
            mailHtml([`طلب إعادة تعيين كلمة المرور لحساب <b dir="ltr">${login}</b>.`, `Password reset for <b>${login}</b>.`, 'الرابط يعمل مرة واحدة وينتهي خلال ساعة · The link works once and expires in 1 hour.'],
              { href, label: 'Reset password · تغيير كلمة المرور' })).catch((e) => console.error(JSON.stringify({ level: 'error', msg: 'recover mail failed', err: String(e) })));
        }
      }
    }
    return json(h, 200, { ok: true });
  }

  // Who is calling?
  let callerId: string | null = null;
  let isOwner = false;
  const ownerOnly = () => json(h, 403, { error: 'OWNER_ONLY' });
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (token) {
    const { data } = await db.auth.getUser(token);
    callerId = data.user?.id ?? null;
  }
  const { count: admins } = await db.from('staff').select('user_id', { count: 'exact', head: true }).eq('role', 'admin').eq('active', true);
  // Bootstrap token lives only in Vault (secret 'crm_bootstrap_token'); valid only while no active admin exists.
  const presented = req.headers.get('x-bootstrap') ?? '';
  const bootstrap = (admins ?? 0) === 0 && presented.length >= 24 &&
    (await db.rpc('crm_secret_ok', { p_name: 'crm_bootstrap_token', p_value: presented })).data === true;

  if (!bootstrap) {
    if (!callerId) return json(h, 401, { error: 'UNAUTHENTICATED' });
    const { data: me } = await db.from('staff').select('role, active, email, is_owner').eq('user_id', callerId).maybeSingle();
    if (!me || !me.active) return json(h, 403, { error: 'FORBIDDEN' });
    if (action === 'backup_start') {
      const email = String(body.email ?? '').trim().toLowerCase();
      if (!EMAIL.test(email)) return json(h, 400, { error: 'BAD_EMAIL' });
      if (CLINIC_DOMAIN.test(email)) return json(h, 400, { error: 'PERSONAL_EMAIL_REQUIRED' });  // the backup must be outside the clinic
      if (!mailerOn()) {
        await db.from('staff').update({ backup_email: email, backup_email_at: null }).eq('user_id', callerId);
        return json(h, 200, { ok: true, mailer: false });
      }
      const { data: prev } = await db.from('staff_codes').select('sent_count, window_at').eq('user_id', callerId).maybeSingle();
      const inWindow = prev && Date.now() - Date.parse(prev.window_at) < 3600e3;
      if (inWindow && prev.sent_count >= 5) return json(h, 429, { error: 'RATE_LIMITED' });
      const code = sixDigits();
      await db.from('staff_codes').upsert({ user_id: callerId, code_hash: await sha256(`${callerId}:${code}`), expires_at: new Date(Date.now() + 15 * 60e3).toISOString(),
        tries: 0, sent_count: inWindow ? prev.sent_count + 1 : 1, window_at: inWindow ? prev.window_at : new Date().toISOString() });
      await db.from('staff').update({ backup_email: email, backup_email_at: null }).eq('user_id', callerId);
      try {
        await sendMail(email, `Elite+ CRM — ${code}`, `Your Elite+ CRM backup email code: ${code} (valid 15 minutes).`,
          mailHtml(['كود تأكيد الإيميل الاحتياطي لحسابك في Elite+ CRM:', `<span dir="ltr" style="font-size:30px;letter-spacing:8px;font-weight:700;color:#073251">${code}</span>`, 'صالح لمدة 15 دقيقة · Valid for 15 minutes.']));
      } catch (e) {
        console.error(JSON.stringify({ level: 'error', msg: 'code mail failed', err: String(e) }));
        return json(h, 502, { error: 'MAIL_FAILED' });
      }
      return json(h, 200, { ok: true, mailer: true });
    }
    if (action === 'backup_confirm') {
      const code = String(body.code ?? '').replace(/\D/g, '');
      const { data: row } = await db.from('staff_codes').select('code_hash, expires_at, tries').eq('user_id', callerId).maybeSingle();
      if (!row || Date.parse(row.expires_at) < Date.now() || row.tries >= 5) return json(h, 400, { error: 'CODE_EXPIRED' });
      if (code.length !== 6 || (await sha256(`${callerId}:${code}`)) !== row.code_hash) {
        await db.from('staff_codes').update({ tries: row.tries + 1 }).eq('user_id', callerId);
        return json(h, 400, { error: 'BAD_CODE' });
      }
      await db.from('staff').update({ backup_email_at: new Date().toISOString() }).eq('user_id', callerId);
      await db.from('staff_codes').delete().eq('user_id', callerId);
      return json(h, 200, { ok: true });
    }
    if (me.role !== 'admin') return json(h, 403, { error: 'FORBIDDEN' });
    isOwner = me.is_owner === true;
  } else if (action !== 'create' || body.role !== 'admin') {
    return json(h, 403, { error: 'BOOTSTRAP_ADMIN_ONLY' });
  }

  try {
    if (action === 'erase_patient') {
      if (!isOwner) return ownerOnly();
      const leadId = String(body.lead_id ?? '');
      if (!/^[0-9a-f-]{36}$/i.test(leadId)) return json(h, 400, { error: 'BAD_LEAD' });
      const { data: lead } = await db.from('leads').select('id, phone').eq('id', leadId).maybeSingle();
      if (!lead) return json(h, 404, { error: 'NOT_FOUND' });
      const { data: same } = await db.from('leads').select('id').eq('phone', lead.phone);
      const ids = [...new Set([lead.id as string, ...(same ?? []).map((x) => x.id as string)])];
      // Files first: everything stored under each lead's folder (website photos and CRM uploads).
      let files = 0;
      for (const id of ids) {
        const paths: string[] = [];
        const walk = async (prefix: string) => {
          const { data: items } = await db.storage.from('lead-photos').list(prefix, { limit: 1000 });
          for (const it of items ?? []) {
            const p = `${prefix}/${it.name}`;
            if (it.id) paths.push(p); else await walk(p);
          }
        };
        await walk(id);
        if (paths.length) {
          const { error: se } = await db.storage.from('lead-photos').remove(paths);
          if (se) return json(h, 500, { error: 'ERASE_FAILED' });
          files += paths.length;
        }
      }
      const { error: de } = await db.from('leads').delete().in('id', ids);  // calls, notes, appointments, photo records cascade
      if (de) return json(h, 500, { error: 'ERASE_FAILED' });
      const { data: me } = await db.from('staff').select('full_name, email').eq('user_id', callerId).maybeSingle();
      await db.from('erasure_log').insert({ erased_by: callerId, by_name: me?.full_name || me?.email || null, records: ids.length, files,
        reason: body.reason ? String(body.reason).slice(0, 300) : null });
      return json(h, 200, { ok: true, records: ids.length, files });
    }

    if (action === 'create') {
      const email = String(body.email ?? '').trim().toLowerCase();
      if (!EMAIL.test(email)) return json(h, 400, { error: 'BAD_EMAIL' });
      const fields = cleanStaff({ full_name: body.full_name, role: body.role ?? 'coordinator', branch: body.branch ?? null, phone: body.phone ?? null, can_schedule: body.can_schedule ?? false, can_see_previous: body.can_see_previous ?? false });
      // Only admins work across branches; coordinators and doctors belong to exactly one branch.
      if (fields.role !== 'admin' && !fields.branch) return json(h, 400, { error: 'BRANCH_REQUIRED' });
      if (!bootstrap && !isOwner && (fields.role === 'admin' || fields.can_schedule || fields.can_see_previous)) return ownerOnly();
      const password = tempPassword();
      const { data: created, error } = await db.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: fields.full_name } });
      if (error || !created.user) return json(h, 409, { error: /already|exists|registered/i.test(error?.message ?? '') ? 'EMAIL_EXISTS' : 'CREATE_FAILED' });
      const { error: e2 } = await db.from('staff').insert({ user_id: created.user.id, email, must_change_password: true, ...fields });
      if (e2) { await db.auth.admin.deleteUser(created.user.id); return json(h, 500, { error: 'CREATE_FAILED' }); }
      return json(h, 200, { user_id: created.user.id, temp_password: password });
    }

    const userId = String(body.user_id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(userId)) return json(h, 400, { error: 'BAD_USER' });
    const { data: target } = await db.from('staff').select('user_id, role, branch, active, can_schedule, can_see_previous').eq('user_id', userId).maybeSingle();
    if (!target) return json(h, 404, { error: 'NOT_FOUND' });
    // Admin accounts (and owners) are managed by an owner only; nobody but an owner grants admin or the two special rights.
    if (!isOwner && target.role === 'admin' && (userId !== callerId || action === 'reset_password')) return ownerOnly();

    if (action === 'update') {
      const fields = cleanStaff(body);
      if (!isOwner && ((fields.role === 'admin' && target.role !== 'admin')
        || ('can_schedule' in fields && fields.can_schedule !== !!target.can_schedule)
        || ('can_see_previous' in fields && fields.can_see_previous !== !!target.can_see_previous))) return ownerOnly();
      // Never let an admin lock themselves out (deactivate or demote their own account).
      if (userId === callerId && (fields.active === false || (fields.role && fields.role !== 'admin'))) return json(h, 400, { error: 'SELF_LOCKOUT' });
      let newEmail: string | null = null;
      if ('email' in body) {
        newEmail = String(body.email ?? '').trim().toLowerCase();
        if (!EMAIL.test(newEmail)) return json(h, 400, { error: 'BAD_EMAIL' });
      }
      if (!Object.keys(fields).length && !newEmail) return json(h, 400, { error: 'NOTHING_TO_UPDATE' });
      const role = (fields.role ?? target.role) as string; const branch = ('branch' in fields ? fields.branch : target.branch) as string | null;
      if (role !== 'admin' && !branch) return json(h, 400, { error: 'BRANCH_REQUIRED' });
      if (newEmail) {
        // Login email change: confirmed directly (admins create accounts; staff never self-register).
        const { error: ee } = await db.auth.admin.updateUserById(userId, { email: newEmail, email_confirm: true });
        if (ee) return json(h, 409, { error: /already|exists|registered/i.test(ee.message) ? 'EMAIL_EXISTS' : 'UPDATE_FAILED' });
        fields.email = newEmail;
      }
      const { error } = await db.from('staff').update(fields).eq('user_id', userId);
      if (error) return json(h, 500, { error: 'UPDATE_FAILED' });
      if ('active' in fields) {
        await db.auth.admin.updateUserById(userId, { ban_duration: fields.active ? 'none' : '876000h' });
      }
      return json(h, 200, { ok: true });
    }

    if (action === 'reset_password') {
      const password = tempPassword();
      const { error } = await db.auth.admin.updateUserById(userId, { password });
      if (error) return json(h, 500, { error: 'RESET_FAILED' });
      await db.from('staff').update({ must_change_password: true }).eq('user_id', userId);
      return json(h, 200, { temp_password: password });
    }

    return json(h, 400, { error: 'BAD_ACTION' });
  } catch (e) {
    const code = e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'ERROR';
    return json(h, 400, { error: code });
  }
});
