# Elite+ CRM

Static single-page app (`index.html` + `assets/`) on top of the Elite+ Supabase project. No build step.
Published by GitHub Pages at `/C-H-import-and-export/crm/` (not indexed: `noindex`, strict CSP).

## How it is protected
- Staff sign in with Supabase Auth (email + password). Accounts are created by an admin in **Team**;
  the temporary password must be changed at first sign-in.
- Every table has row-level security. Branches: `rehab` (فرع الرحاب), `sheraton` (فرع مساكن شيراتون),
  `turkey` (عيادة تركيا). Admins see every branch; coordinators and doctors see only their own branch.
- Website routing: Rehab → Rehab logins, Sheraton → Sheraton logins; Türkiye and "not sure" → admin queue
  (Türkiye requests reach Türkiye logins once one exists). Admin can move a request to another branch.
- Stage changes, bookings and assignments go only through database functions:
  `crm_log_contact` (comment required; follow-up required for open leads; date/time required to reserve;
  reason required to mark lost; opening hours and clinic capacity enforced), `crm_appointment_update`,
  `crm_assign`. Direct `UPDATE` of those columns is revoked.
- Edge functions: `crm-admin` (staff accounts, admin only) and `crm-daily` (daily schedule + 1-hour SLA
  alerts to Telegram; called by `pg_cron` with a Vault-held secret).

## Roles
- **Admin** — everything, all branches; manages team, settings, campaigns; can delete photos.
- **Sales coordinator** — their branch's clients: calls, outcomes, bookings, notes, photo uploads.
- **Doctor** — their branch's patient files and photos (read), medical notes, photo uploads. Cannot change
  stages, book, assign or edit sales fields (enforced in the database). Lands on the Photos tab.

Every coordinator/doctor account must have a branch (chosen with the role in **Team**).

## Photos
- Website assessment photos stay in `leads.photo_paths`; CRM uploads go to the same private bucket under
  `<lead_id>/crm/…` with metadata in `lead_photos` (before / after / follow-up month / other, date, caption).
- Uploads are resized to max 2400 px and re-encoded as JPEG in the browser, which removes EXIF/GPS data.
- Photos tab: search any patient, gallery by type, side-by-side compare, and a "follow-up photos due" list
  (completed treatment + 3 / 6 / 12 months without follow-up photos).
- Every upload is written to the patient's timeline. Only admins can delete photos.

## Importing existing clients (Excel / CSV)
- **Clients → Import from Excel** (admins: any branch; coordinators: their own branch; doctors: no access).
- Reads `.xlsx` and `.csv` in the browser (`assets/sheet.js`, no external library; old `.xls` must be re-saved).
  Columns are auto-detected from Arabic/English headers and can be corrected; unmapped columns are kept
  on the client file. Local numbers are converted (Egypt `01…` → `+20…`, Türkiye `05…` → `+90…`).
- Preview shows what will be added and why rows are skipped (missing name, invalid phone, duplicate);
  rejected rows download as CSV. Phones already in the CRM are never duplicated.
- `crm_import_leads` re-validates every row server-side; leads get `source = 'import'`, no SLA alerts, and are
  left out of the ad conversion rate. Each file is logged in `lead_imports`; **Undo** (`crm_import_undo`)
  deletes the batch's leads nobody has worked on yet.

## Schedules (pg_cron)
- `crm-daily-schedule` — 05:00 UTC (08:00 Istanbul): today's reservations per clinic → admin Telegram.
- `crm-sla-check` — every 10 min: new requests with no reply after 60 min → clinic Telegram.

## Telegram setup (Supabase → Edge Functions → Secrets)
- `TELEGRAM_BOT_TOKEN` — from @BotFather (also used by the website's `leads` function).
- `TELEGRAM_ADMIN_CHAT_ID` — admin chat/group id(s), comma-separated (daily schedule).
- `ROUTING_JSON` — per-clinic chats for new-lead and SLA alerts, e.g.
  `{"rehab":{"telegramChatId":"-100…"},"sheraton":{"telegramChatId":"-100…"},"turkey":{…},"unsure":{…}}`
- Optional: `CRM_TG_LANG` (`ar` default | `en`), `SLA_MINUTES` (default 60).

## Defaults to confirm with the clinics (editable in Settings)
Rehab and Sheraton Sat–Thu, Türkiye Mon–Sat, 09:00–18:00, 60-minute slots, 2 patients at the same time.
