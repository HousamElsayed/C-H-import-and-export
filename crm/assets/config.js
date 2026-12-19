/* Public configuration. The publishable key is safe in a browser: every table is protected by row-level security. */
window.CRM_CONFIG = {
  supabaseUrl: 'https://wrkotkzgdzlpbbsgcoug.supabase.co',
  supabaseKey: 'sb_publishable_nMFvtOnRa5kxStg9JyelLA_B-5tWz0R',
  siteUrl: 'https://eliteplusclinic.com',
  slaMinutes: 60,
  currency: 'EGP',
  refreshSeconds: 60,
  // true once every clinic mailbox (Zoho) exists: first login then proves the mailbox with a one-time link.
  mailboxConfirm: false,
  // first login: new password + backup personal email (false pauses the backup-email step, e.g. while testing accounts)
  firstLoginSteps: true,
  // true once Meta approves the messaging permissions: the inbox opens for all staff (before that: owner only, for testing).
  inbox: false,
  // live updates for the inbox (Supabase Realtime)
  realtime: true,
};
