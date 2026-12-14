# Per-lead encryption — plan (week after go-live, from 27 Dec 2026)

## Goal
Each lead gets its own data key. Sensitive content about the lead is stored encrypted with that key.
Erasing a patient destroys the key, so the data is unreadable everywhere — including old backups ("crypto-shredding").

## What it protects / what it does not
- Protects: database dumps and backups (backups otherwise keep erased patients' data until they expire).
- Does not protect: a stolen staff login or a leaked server key — the CRM must decrypt to show data, and the master key
  lives in the same Supabase project. Those risks stay covered by RLS, owner accounts, idle sign-out and 2-step login.

## Scope
Encrypted (per-lead key):
- `leads.answers` (health / assessment answers), `leads.notes`, `leads.consent_text`
- `lead_events.body` for kinds `note`, `medical`, `call`, `appointment` (comments)
- `postop_followups.note`, `leads.loss_comment`, `leads.loss_note`, `leads.review_note`
Not encrypted (needed for search, sorting, duplicates, reports): name, phone, status, dates, branch, owner, service.
- Phone duplicates keep working; optional later: store phone as encrypted value + HMAC "blind index" for exact match.
Photos: already in a private bucket with signed URLs; on erase they are deleted (unchanged).

## Design
1. Master key: a Supabase Vault secret (`crm_master_key`, 32 random bytes), never sent to the browser.
2. `lead_keys(lead_id pk → leads on delete cascade, dek bytea)`: per-lead data key (32 random bytes) stored encrypted
   with the master key (pgsodium / `crypto_aead_det` or pgcrypto `pgp_sym_encrypt`). No API grants on this table.
3. `private.lead_encrypt(lead_id, text) → bytea` / `private.lead_decrypt(lead_id, bytea) → text`, security definer,
   not callable from the API.
4. Writes: every RPC that stores the fields above encrypts through `lead_encrypt` (crm_log_contact, crm_client_profile,
   crm_appointment_update, crm_followup_done, crm_loss_*, crm_review_*, the notes insert → becomes an RPC `crm_add_note`).
   The website `leads` function encrypts `answers` / `notes` / `consent_text` on insert.
5. Reads: the CRM reads through RPCs / security-invoker views that decrypt only rows the caller may see
   (same `staff_can_see` + previous-clients rules as today).
6. Erase: `crm-admin erase_patient` deletes the lead (cascade removes `lead_keys`) → nothing left to decrypt.
7. Migration of existing rows: one batch job encrypts current values, verifies decrypt = original, then clears plaintext.

## Steps (each one deployed and tested separately)
1. Vault master key + `lead_keys` + encrypt/decrypt helpers + unit tests in SQL (rolled-back DO blocks).
2. Notes / timeline through `crm_add_note` + decrypting read; update CRM + browser tests.
3. Health answers, profile and consent; website `leads` function.
4. Doctor / loss / post-op notes.
5. Backfill existing data, verify, drop plaintext.
6. Update erase flow + docs; re-run full security advisor and all browser suites.

Estimated effort: 3–4 working days. Risk: every write path changes — ship step by step, never all at once.
