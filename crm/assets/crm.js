/* Elite+ CRM — single-page app on Supabase (auth + row-level security + RPC functions).
   Every stage change goes through crm_log_contact() (comment required, reservation requires date/time). */
(() => {
  'use strict';
  const C = window.CRM_CONFIG;
  const D = window.CRM_I18N;
  // A password-reset link lands here with type=recovery in the URL; read it before the client consumes it.
  let RECOVERY = /type=recovery/.test(location.hash + location.search);
  const sb = window.supabase.createClient(C.supabaseUrl, C.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'eliteplus-crm-auth' },
  });

  const STAGES = ['partial', 'new', 'contacted', 'qualified', 'booked', 'lost', 'spam'];
  const WINDOW_DAYS = 90;            // a lead stays active this long from entry (or reactivation), then moves to cold leads
  const NO_ANSWER_MAX = 3;           // after 3 "no answer" calls the lead must be closed or reached
  const REVIEW_COLOR = { pending: 'var(--s-qualified)', approved: 'var(--s-booked)', consult: 'var(--s-new)', rejected: 'var(--s-lost)' };
  const BOARD = ['new', 'contacted', 'qualified', 'booked', 'lost'];
  const GROUPS = ['egypt', 'turkey'];                 // sales groups: every staff member and lead belongs to one
  const LOCATIONS = ['rehab', 'sheraton', 'turkey'];  // physical clinics where appointments happen
  const LEAD_BRANCHES = [...GROUPS, 'unsure'];        // unsure → admin queue
  const KINDS = ['consultation', 'operation'];
  const KIND_COLOR = { consultation: 'var(--s-new)', operation: 'var(--orange-deep)' };
  const OP_LOCATIONS = ['sheraton', 'turkey'];        // operations only happen here
  const groupOf = (b) => (b === 'rehab' || b === 'sheraton' ? 'egypt' : b);
  const OPEN = ['new', 'contacted', 'qualified'];
  const OUTCOMES = ['no_answer', 'contacted', 'qualified', 'booked', 'lost'];
  const OUTCOME_COLOR = { no_answer: 'var(--s-partial)', contacted: 'var(--s-contacted)', qualified: 'var(--s-qualified)', booked: 'var(--s-booked)', lost: 'var(--s-lost)' };
  const APPT_COLOR = { scheduled: 'var(--s-new)', confirmed: 'var(--s-booked)', completed: 'var(--navy)', cancelled: 'var(--s-lost)', no_show: 'var(--bad)' };
  const DURATIONS = [30, 60, 90, 120, 180, 240, 360, 480];
  const SERVICE_MINUTES = { 'hair-transplant': 480, 'beard-moustache-transplant': 360, 'beard-transplant': 360, 'moustache-transplant': 240, 'eyebrow-transplant': 240, 'scar-hair-transplant': 360, 'burn-scar-hair-transplant': 360, 'stem-cell-hair-therapy': 180, 'g-cell-hair-therapy': 120, 'regenera-activa': 120, 'prp-hair-treatment': 60, 'hair-mesotherapy': 60 };
  const LEAD_COLS = 'id,created_at,status,is_partial,lang,name,country,phone,email,category,service,answers,age_range,gender,preferred_month,photo_paths,consent_given,consent_version,consent_at,attribution,page,assigned_to,branch,next_follow_up,booked_at,treatment_date,revenue,revenue_currency,lost_reason,source,campaign_id,first_response_at,last_contact_at,contact_attempts,estimated_value,window_start,cold_at,profile_at,review_status,review_requested_at,review_requested_by,reviewed_at,reviewed_by,review_note,loss_status,loss_reason,loss_comment,loss_requested_at,loss_requested_by,loss_decided_at,loss_decided_by,loss_note,noshow_at';
  const SLA = C.slaMinutes || 60;
  const PHOTO_KINDS = ['assessment', 'before', 'after', 'follow_up', 'other'];
  const FU_MONTHS = [3, 6, 9, 12, 18, 24];
  const FU_DUE = [3, 6, 12];
  const MIN = 60e3, HOUR = 3600e3, DAY = 86400e3;

  const S = {
    lang: pickLang(), view: 'overview', user: null, me: null,
    staff: [], leads: [], appts: [], postop: [], convs: [], clinics: [], blocks: [], sched: { start: null }, hours: [], closures: [], campaigns: [], report: [],
    f: { clinic: 'all', q: '', stage: 'all', owner: 'all', incomplete: false },
    cal: { branch: null, start: null, day: null, slots: [] },
    open: null, events: [], loaded: false, lphotos: [], treated: [], urls: new Map(),
  };

  // ---------------------------------------------------------------- helpers
  function pickLang() { try { const l = localStorage.getItem('crm-lang'); if (l === 'ar' || l === 'en') return l; } catch { /* storage blocked */ } return 'ar'; }
  const L = () => D[S.lang];
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isAdmin = () => S.me?.role === 'admin';
  const isDoctor = () => S.me?.role === 'doctor';
  const multiClinic = () => isAdmin() || !S.me?.branch;
  const flag = (cc) => (/^[A-Z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc].map((c) => 127397 + c.charCodeAt(0))) : '');
  const initials = (n) => (n || '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  const svcName = (s) => (s ? L().services[s] || s.replace(/-/g, ' ') : '—');
  const isBlocks = (b) => S.clinics.find((c) => c.branch === b)?.scheduling === 'blocks';
  // Clinic locations this user works with (admin / no branch: all; otherwise the locations of their group).
  // Clinics switched off in the database (clinics.active = false, e.g. Türkiye before its launch) are hidden everywhere.
  const liveClinics = () => S.clinics.filter((c) => c.active !== false);
  const liveGroups = () => GROUPS.filter((g) => !S.clinics.length || liveClinics().some((c) => groupOf(c.branch) === g));
  const myLocations = () => liveClinics().map((c) => c.branch).filter((b) => isAdmin() || !S.me?.branch || groupOf(b) === S.me.branch);
  const schedLocations = () => myLocations().filter(isBlocks);
  // Only accounts with can_schedule (Dr. Ahmed) may change the doctor's schedule; everyone else sees it read-only.
  const canEditSchedule = () => !!S.me?.can_schedule;
  // Previous clients (old leads + leads past their 90 days): only the clinic admin and Dr. Ahmed (can_see_previous).
  const canSeePrevious = () => !!S.me?.can_see_previous;
  const saturdayOf = (ymd) => addDays(ymd, -((dow(ymd) + 1) % 7));
  const clinicTz = (b) => S.clinics.find((c) => c.branch === b)?.timezone || 'Europe/Istanbul';
  const staffById = (id) => S.staff.find((s) => s.user_id === id);
  const staffName = (id) => { if (!id) return L().common.unassigned; const s = staffById(id); return s ? (s.full_name || s.email || '—') : '—'; };
  const money = (n, cur) => (n == null || n === '' ? '—' : new Intl.NumberFormat(L().locale, { style: 'currency', currency: cur || C.currency, maximumFractionDigits: 0 }).format(Number(n)));
  const fmtDT = (iso, tz) => (iso ? new Intl.DateTimeFormat(L().locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, ...(tz ? { timeZone: tz } : {}) }).format(new Date(iso)) : '—');
  const fmtDate = (iso, tz) => (iso ? new Intl.DateTimeFormat(L().locale, { weekday: 'short', day: 'numeric', month: 'short', ...(tz ? { timeZone: tz } : {}) }).format(new Date(iso)) : '—');
  const fmtLongDay = (ymd) => new Intl.DateTimeFormat(L().locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(ymd + 'T12:00:00Z'));
  const tzYMD = (d, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const tzHM = (d, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
  const dow = (ymd) => new Date(ymd + 'T12:00:00Z').getUTCDay();
  const mondayOf = (ymd) => addDays(ymd, -((dow(ymd) + 6) % 7));
  function dur(ms) {
    const m = Math.max(1, Math.round(Math.abs(ms) / MIN)); const c = L().common;
    if (m < 60) return `${m} ${c.min}`;
    if (m < 48 * 60) return `${Math.round(m / 60)} ${c.hr}`;
    return `${Math.round(m / 1440)} ${c.day}`;
  }
  const ago = (iso) => L().common.ago(dur(Date.now() - Date.parse(iso)));
  // Wall-clock time in a clinic time zone → UTC instant.
  function zoned(ymd, hm, tz) {
    const [y, mo, d] = ymd.split('-').map(Number); const [h, mi] = hm.split(':').map(Number);
    let t = Date.UTC(y, mo - 1, d, h, mi);
    for (let i = 0; i < 2; i++) {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
      const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
      t -= asUtc - Date.UTC(y, mo - 1, d, h, mi);
    }
    return new Date(t);
  }
  function localInput(d) { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; }
  function startOfLocalDay(offset = 0) { const d = new Date(); d.setHours(0, 0, 0, 0); return new Date(d.getTime() + offset * DAY); }
  const stageColor = (s) => `var(--s-${s})`;
  const pill = (s) => `<span class="pill" style="--c:${stageColor(s)}">${esc(L().stages[s] || s)}</span>`;
  const apptPill = (s) => `<span class="pill" style="--c:${APPT_COLOR[s] || 'var(--muted)'}">${esc(L().appt[s] || s)}</span>`;

  function slaInfo(l) {
    if (l.status !== 'new' || l.is_partial || l.first_response_at || l.source === 'import') return null;
    const since = Math.max(Date.parse(l.created_at), Date.parse(l.window_start || l.created_at));
    const age = Date.now() - since; const left = SLA * MIN - age;
    if (left > 15 * MIN) return { cls: 'ok', txt: L().lead.dueIn(dur(left)), over: false };
    if (left > 0) return { cls: 'due', txt: L().lead.dueIn(dur(left)), over: false };
    return { cls: 'over', txt: L().lead.overdueBy(dur(-left)), over: true };
  }
  // Conversion = reservations ÷ all requests received 30–90 days ago (old enough for the outcome to be known).
  // closeRate = reservations ÷ requests already closed (reserved or lost) in the same window.
  function conversion(leads) {
    const m = leads.filter((l) => { const age = Date.now() - Date.parse(l.created_at); return age >= 30 * DAY && age < 90 * DAY && l.status !== 'partial' && l.status !== 'spam' && l.source !== 'import'; });
    const booked = m.filter((l) => l.status === 'booked').length;
    const closed = m.filter((l) => l.status === 'booked' || l.status === 'lost').length;
    return { n: m.length, booked, pct: m.length ? Math.round((booked / m.length) * 100) : null, close: closed ? Math.round((booked / closed) * 100) : null };
  }
  const pctTxt = (x) => (x == null ? '—' : x + '%');
  const followDue = (l) => OPEN.includes(l.status) && l.next_follow_up && Date.parse(l.next_follow_up) <= startOfLocalDay(1).getTime();
  const slaChip = (l) => { const s = slaInfo(l); if (s) return `<span class="sla sla--${s.cls}">⏱ ${esc(s.txt)}</span>`; if (followDue(l)) { const over = Date.parse(l.next_follow_up) < Date.now(); return `<span class="sla sla--${over ? 'over' : 'due'}">↻ ${esc(fmtDT(l.next_follow_up))}</span>`; } return ''; };

  const ICON = {
    phone: '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/></svg>',
    wa: '<svg class="i" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M.5 23.5l1.6-6A11.4 11.4 0 1 1 12 23.4a11.5 11.5 0 0 1-5.5-1.4zM12 2.3A9.3 9.3 0 0 0 4 16.3l.3.5-1 3.5 3.6-.9.5.3A9.3 9.3 0 1 0 12 2.3zm5.4 13.2c-.3-.1-1.7-.8-2-.9s-.5-.1-.7.1-.8.9-.9 1.1-.3.2-.6.1a7.6 7.6 0 0 1-3.8-3.3c-.3-.5.3-.5.8-1.6.1-.2 0-.4 0-.5l-.9-2.2c-.2-.6-.5-.5-.7-.5h-.6a1.1 1.1 0 0 0-.8.4 3.4 3.4 0 0 0-1.1 2.5 5.9 5.9 0 0 0 1.2 3.1 13.4 13.4 0 0 0 5.2 4.6c1.9.8 2.7.9 3.6.7a3.1 3.1 0 0 0 2-1.4 2.5 2.5 0 0 0 .2-1.4c-.1-.2-.3-.2-.6-.4z"/></svg>',
    log: '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z"/></svg>',
  };

  let toastTimer;
  function toast(msg, err = false) {
    const el = $('#toast'); el.textContent = msg; el.className = 'toast show' + (err ? ' toast--err' : '');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.className = 'toast'; }, err ? 4200 : 2400);
  }
  async function errText(e) {
    if (!e) return L().errors.generic;
    // The session ended on the server (revoked by an admin, expired, signed out elsewhere): say so and go to the login
    // screen, instead of a vague "something went wrong".
    const status = e.context?.status ?? e.status;
    if (S.user && (status === 401 || /JWT expired|invalid jwt|session_not_found|Auth session missing/i.test(String(e.message || '')))) {
      setTimeout(() => doLogout(L().errors.SESSION_ENDED), 1600);
      return L().errors.SESSION_ENDED;
    }
    try { if (e.context && typeof e.context.json === 'function') { const j = await e.context.json(); if (j?.error && L().errors[j.error]) return L().errors[j.error]; } } catch { /* not JSON */ }
    const msg = String(e.message || e);
    const code = Object.keys(L().errors).find((k) => msg.includes(k));
    if (code) return L().errors[code];
    if (/fetch|network|Failed to/i.test(msg)) return L().errors.network;
    return L().errors.generic;
  }

  // ---------------------------------------------------------------- language
  function applyLang() {
    document.documentElement.lang = S.lang;
    document.documentElement.dir = L().dir;
    document.title = `Elite+ CRM — ${L().app}`;
  }
  function toggleLang() {
    S.lang = S.lang === 'ar' ? 'en' : 'ar';
    try { localStorage.setItem('crm-lang', S.lang); } catch { /* ignore */ }
    applyLang();
    if (!S.me) return renderLogin();
    renderShell(); renderView();
    if (S.open) renderDrawer();
  }

  // ---------------------------------------------------------------- auth
  function renderLogin(err = '', isNotice = false) {
    S.me = null; closeDrawer(); closeModal();
    const t = L().login;
    $('#app').innerHTML = `<main class="auth"><form class="auth__card" id="login" novalidate>
      <img class="auth__logo" src="assets/img/logo-navy.svg" alt="Elite+ Wellness Clinics" width="180" height="54">
      <h1>${esc(t.title)}</h1><p class="sub">${esc(L().app)} · ${esc(t.sub)}</p>
      ${err ? `<div class="auth__err" role="alert">${esc(err)}</div>` : ''}
      ${isNotice ? `<button class="btn btn--outline" type="button" id="logout2" style="width:100%">${esc(t.logout)}</button>` : `
      <div class="field"><label for="em">${esc(t.email)}</label><input class="input ltr" id="em" type="email" autocomplete="username" required dir="ltr"></div>
      <div class="field"><label for="pw">${esc(t.password)}</label><input class="input" id="pw" type="password" autocomplete="current-password" required dir="ltr"></div>
      <button class="btn btn--primary" type="submit" style="width:100%">${esc(t.submit)}</button>
      <button class="auth__link" type="button" id="forgot">${esc(t.forgot)}</button>`}
      <button class="auth__lang" type="button" id="authLang">${esc(L().otherName)}</button>
    </form></main>`;
    $('#authLang').onclick = toggleLang;
    if (isNotice) { $('#logout2').onclick = () => doLogout(); return; }
    $('#forgot').onclick = () => renderForgot($('#em').value.trim());
    $('#em').focus();
    $('#login').onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('#login button[type=submit]'); btn.disabled = true;
      const { data, error } = await sb.auth.signInWithPassword({ email: $('#em').value.trim(), password: $('#pw').value });
      btn.disabled = false;
      if (error || !data.session) return renderLogin(/fetch|network/i.test(error?.message || '') ? L().errors.network : t.bad);
      await afterLogin(data.session);
    };
  }

  // Self-service reset: Supabase emails a one-time link (sent from the clinic mailbox via SMTP).
  // The answer is the same whether or not the address exists, so the form cannot be used to probe for staff emails.
  function renderForgot(prefill = '') {
    const t = L().login;
    $('#app').innerHTML = `<main class="auth"><form class="auth__card" id="fg" novalidate>
      <img class="auth__logo" src="assets/img/logo-navy.svg" alt="Elite+ Wellness Clinics" width="180" height="54">
      <h1>${esc(t.resetTitle)}</h1><p class="sub">${esc(t.resetSub)}</p>
      <div class="auth__ok" id="fgok" role="status" hidden></div><p class="form-err" id="fgerr" role="alert"></p>
      <div class="field"><label for="fem">${esc(t.email)}</label><input class="input ltr" id="fem" type="email" autocomplete="username" required dir="ltr" value="${esc(prefill)}"></div>
      <button class="btn btn--primary" type="submit" style="width:100%">${esc(t.resetSend)}</button>
      <button class="btn btn--ghost" type="button" id="fgbackup" style="width:100%;margin-top:8px">${esc(t.resetBackup)}</button>
      <button class="auth__link" type="button" id="fgback">${esc(t.back)}</button>
      <button class="auth__lang" type="button" id="authLang">${esc(L().otherName)}</button>
    </form></main>`;
    $('#authLang').onclick = () => { toggleLang(); renderForgot($('#fem')?.value || prefill); };
    $('#fgback').onclick = () => renderLogin();
    $('#fem').focus();
    $('#fgbackup').onclick = async () => {
      const email = $('#fem').value.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $('#fgerr').textContent = L().errors.BAD_EMAIL; return; }
      $('#fgbackup').disabled = true; $('#fgerr').textContent = '';
      try { await adminCall({ action: 'recover_backup', email }); } catch { /* same answer either way */ }
      $('#fgok').hidden = false; $('#fgok').textContent = t.resetBackupSent; $('#fgbackup').hidden = true;
    };
    $('#fg').onsubmit = async (e) => {
      e.preventDefault();
      const email = $('#fem').value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $('#fgerr').textContent = L().errors.BAD_EMAIL; return; }
      const btn = $('#fg button[type=submit]'); btn.disabled = true; $('#fgerr').textContent = '';
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
      btn.disabled = false;
      if (error && /fetch|network/i.test(error.message || '')) { $('#fgerr').textContent = L().errors.network; return; }
      if (error && /rate|too many|seconds/i.test(error.message || '')) { $('#fgerr').textContent = t.resetWait; return; }
      $('#fgok').hidden = false; $('#fgok').textContent = t.resetSent; btn.hidden = true;
    };
  }

  async function afterLogin(session) {
    S.user = session.user;
    const { data: me, error } = await sb.from('staff').select('*').eq('user_id', S.user.id).maybeSingle();
    if (error || !me || !me.active) return renderLogin(L().login.notStaff, true);
    S.me = me;
    if (!TABS().includes(S.view)) S.view = TABS()[0];
    if (me.must_change_password || RECOVERY) return renderPassword(true, RECOVERY);
    if (C.mailboxConfirm && !me.personal_email_at) {
      // Came back through the one-time link sent to the clinic mailbox? That proves it; otherwise send the link.
      const { data: ok } = await sb.rpc('crm_email_verified');
      if (!ok) return renderEmailStep();
      if (/type=magiclink/.test(location.hash)) history.replaceState(null, '', location.pathname);
      toast(L().emailStep.done);
      return afterLogin(session);
    }
    if (C.firstLoginSteps !== false && !me.backup_email_at && !S.backupLater) {   // paused while the owner checks the accounts
      if (!me.backup_email) return renderBackupStep();
      // Saved earlier but not verified yet (e.g. before the mail server was ready): send a code now if mail works.
      try { const r = await adminCall({ action: 'backup_start', email: me.backup_email }); if (r?.mailer) return renderBackupStep(me.backup_email); } catch { /* ask later */ }
      S.backupLater = true;
    }
    $('#app').innerHTML = '<div class="boot"><img src="assets/img/logo-mark.svg" alt="" width="56" height="56"></div>';
    try { await loadAll(); } catch (e) { toast(await errText(e), true); }
    if (!TABS().includes(S.view)) S.view = TABS()[0];
    renderShell(); renderView(); startTimers();
  }

  // First-time setup, step 2: prove the clinic mailbox (the login email, e.g. habiba@eliteplusclinic.com) with a one-time link.
  function renderEmailStep(sentTo = null) {
    const t = L().emailStep;
    const login = S.user?.email || S.me?.email || '';
    const card = (inner) => { $('#app').innerHTML = `<main class="auth"><div class="auth__card"><img class="auth__logo" src="assets/img/logo-navy.svg" alt="Elite+" width="180" height="54">${inner}<button class="linkbtn auth__link" type="button" id="eslogout">${esc(L().login.logout)}</button></div></main>`; $('#eslogout').onclick = () => doLogout(); };
    const send = async () => {
      const { error } = await sb.auth.signInWithOtp({ email: login, options: { shouldCreateUser: false, emailRedirectTo: location.origin + location.pathname } });
      return error;
    };
    if (!sentTo) {
      card(`<h1>${esc(t.title)}</h1><p class="muted">${esc(t.sub)}</p><div class="field"><span class="k">${esc(t.label)}</span><div class="input ltr" style="background:var(--surface-2)">${esc(login)}</div></div>
        <p class="form-err" id="eserr" role="alert"></p><button class="btn btn--primary" type="button" id="essend" style="width:100%">${esc(t.send)}</button>`);
      $('#essend').onclick = async () => {
        $('#essend').disabled = true; const err = await send(); $('#essend').disabled = false;
        if (err) { $('#eserr').textContent = /rate|seconds|too many/i.test(err.message || '') ? L().login.resetWait : await errText(err); return; }
        renderEmailStep(login);
      };
      return;
    }
    card(`<h1>${esc(t.sentTitle)}</h1><p>${esc(t.sentSub(sentTo))}</p>
      <p class="auth__ok">${esc(t.sentNote)}</p><p class="form-err" id="eserr" role="alert"></p>
      <button class="btn btn--primary" type="button" id="esdone" style="width:100%">${esc(t.confirmed)}</button>
      <div class="toolbar" style="margin-top:10px;justify-content:center"><button class="btn btn--ghost btn--sm" type="button" id="esagain">${esc(t.resend)}</button></div>`);
    $('#esdone').onclick = async () => {
      const { data: me } = await sb.from('staff').select('*').eq('user_id', S.user.id).maybeSingle();
      if (me?.personal_email_at) { const { data } = await sb.auth.getSession(); return afterLogin(data.session); }
      $('#eserr').textContent = t.notYet;
    };
    $('#esagain').onclick = async () => { const err = await send(); $('#eserr').textContent = err ? (/rate|seconds|too many/i.test(err.message || '') ? L().login.resetWait : L().errors.generic) : t.resent; };
  }

  // First-time setup, step 3: a personal BACKUP email (Gmail / Outlook…), verified with a 6-digit code.
  // Used only for "send the reset link to my backup email" when the clinic mailbox cannot be opened.
  function renderBackupStep(codeSentTo = null) {
    const t = L().backup;
    const card = (inner) => { $('#app').innerHTML = `<main class="auth"><div class="auth__card"><img class="auth__logo" src="assets/img/logo-navy.svg" alt="Elite+" width="180" height="54">${inner}<button class="linkbtn auth__link" type="button" id="bklater">${esc(t.later)}</button></div></main>`;
      $('#bklater').onclick = async () => { S.backupLater = true; const { data } = await sb.auth.getSession(); afterLogin(data.session); }; };
    const go = async () => { const { data } = await sb.auth.getSession(); return afterLogin(data.session); };
    if (!codeSentTo) {
      card(`<h1>${esc(t.title)}</h1><p class="muted">${esc(t.sub)}</p>
        <form id="bkf" novalidate><div class="field"><label for="bkm">${esc(t.label)}</label><input class="input ltr" id="bkm" type="email" dir="ltr" autocomplete="email" placeholder="name@gmail.com" value="${esc(S.me?.backup_email || '')}"><span class="hint">${esc(t.hint)}</span></div>
        <p class="form-err" id="bkerr" role="alert"></p><button class="btn btn--primary" type="submit" style="width:100%">${esc(t.send)}</button></form>`);
      $('#bkm').focus();
      $('#bkf').onsubmit = async (e) => {
        e.preventDefault(); const btn = $('#bkf button[type=submit]'); $('#bkerr').textContent = '';
        const email = $('#bkm').value.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(email)) { $('#bkerr').textContent = L().errors.BAD_EMAIL; return; }
        btn.disabled = true;
        let r; try { r = await adminCall({ action: 'backup_start', email }); } catch (err) { btn.disabled = false; $('#bkerr').textContent = await errText(err); return; }
        S.me.backup_email = email;
        if (!r?.mailer) { S.backupLater = true; toast(t.savedLater); return go(); }
        renderBackupStep(email);
      };
      return;
    }
    card(`<h1>${esc(t.codeTitle)}</h1><p>${esc(t.codeSub(codeSentTo))}</p>
      <form id="bcf" novalidate><div class="field"><label for="bcode">${esc(t.codeLabel)}</label><input class="input ltr tnum" id="bcode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" dir="ltr" style="font-size:1.4rem;letter-spacing:.4em;text-align:center"></div>
      <p class="form-err" id="bcerr" role="alert"></p><button class="btn btn--primary" type="submit" style="width:100%">${esc(t.confirm)}</button></form>
      <div class="toolbar" style="margin-top:10px;justify-content:space-between"><button class="btn btn--ghost btn--sm" type="button" id="bcagain">${esc(t.resend)}</button><button class="btn btn--ghost btn--sm" type="button" id="bcchange">${esc(t.change)}</button></div>`);
    $('#bcode').focus();
    $('#bcf').onsubmit = async (e) => {
      e.preventDefault(); $('#bcerr').textContent = '';
      const code = $('#bcode').value.replace(/\D/g, '');
      if (code.length !== 6) { $('#bcerr').textContent = L().errors.BAD_CODE; return; }
      try { await adminCall({ action: 'backup_confirm', code }); } catch (err) { $('#bcerr').textContent = await errText(err); return; }
      toast(t.done); return go();
    };
    $('#bcagain').onclick = async () => { try { await adminCall({ action: 'backup_start', email: codeSentTo }); $('#bcerr').textContent = t.resent; } catch (err) { $('#bcerr').textContent = await errText(err); } };
    $('#bcchange').onclick = () => renderBackupStep();
  }

  const pwOk = (p) => p.length >= 10 && /[A-Za-z]/.test(p) && /\d/.test(p);
  function renderPassword(forced, recovery = false) {
    const t = L().pw;
    const body = `<form id="pwf" novalidate>
      <div class="field"><label for="p1">${esc(t.new1)}</label><input class="input" id="p1" type="password" autocomplete="new-password" dir="ltr"></div>
      <div class="field"><label for="p2">${esc(t.new2)}</label><input class="input" id="p2" type="password" autocomplete="new-password" dir="ltr"><span class="hint">${esc(t.rule)}</span></div>
      <p class="form-err" id="pwerr" role="alert"></p>
      <button class="btn btn--primary" type="submit" style="width:100%">${esc(t.save)}</button></form>`;
    const submit = async (e) => {
      e.preventDefault();
      const p1 = $('#p1').value, p2 = $('#p2').value;
      if (p1 !== p2) { $('#pwerr').textContent = t.mismatch; return; }
      if (!pwOk(p1)) { $('#pwerr').textContent = t.weak; return; }
      const { error } = await sb.auth.updateUser({ password: p1 });
      if (error) { $('#pwerr').textContent = await errText(error); return; }
      await sb.rpc('crm_password_changed');
      if (RECOVERY) { RECOVERY = false; history.replaceState(null, '', location.pathname); }
      toast(t.done);
      if (forced) { const { data } = await sb.auth.getSession(); return afterLogin(data.session); }
      closeModal();
    };
    if (forced) {
      $('#app').innerHTML = `<main class="auth"><div class="auth__card"><img class="auth__logo" src="assets/img/logo-navy.svg" alt="Elite+" width="180" height="54"><h1>${esc(recovery ? t.recoverTitle : t.title)}</h1><p class="sub">${esc(recovery ? t.recoverSub : t.sub)}</p>${body}</div></main>`;
      $('#pwf').onsubmit = submit; $('#p1').focus();
    } else {
      openModal(`<div class="modal__h"><div><h2>${esc(t.change)}</h2></div></div><div class="modal__b">${body}</div>`);
      $('#pwf').onsubmit = submit;
    }
  }

  // Sign out that always works: if the server no longer knows the session (expired, revoked by an admin, signed out on
  // another device), the local session is still removed and the login screen shown.
  async function doLogout(notice) {
    stopTimers(); try { closeModal(); } catch { /* no modal */ }
    try {
      const r = await Promise.race([sb.auth.signOut(), new Promise((res) => setTimeout(() => res({ error: new Error('timeout') }), 5000))]);
      if (r?.error) throw r.error;
    } catch {
      try { await sb.auth.signOut({ scope: 'local' }); } catch { /* ignore */ }
      try { localStorage.removeItem('eliteplus-crm-auth'); } catch { /* storage blocked */ }
    }
    S.user = null; S.me = null; renderLogin(typeof notice === 'string' ? notice : '');
  }

  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_IN') { lastActive = 0; markActive(); }
    if (event === 'SIGNED_OUT') { stopTimers(); S.user = null; renderLogin(); }
  });

  // ---------------------------------------------------------------- data
  // PostgREST returns at most 1000 rows per request → page through (cap 20 000).
  async function allLeads() {
    const out = [];
    for (let from = 0; from < 20000; from += 1000) {
      const r = await sb.from('leads').select(LEAD_COLS).order('created_at', { ascending: false }).order('id').range(from, from + 999);
      if (r.error) return r;
      out.push(...r.data);
      if (r.data.length < 1000) break;
    }
    return { data: out };
  }
  async function loadAll() {
    const since = new Date(Date.now() - 60 * DAY).toISOString();
    const until = new Date(Date.now() + 400 * DAY).toISOString();
    const res = await Promise.all([
      sb.rpc('crm_staff_directory'),
      allLeads(),
      sb.from('appointments').select('*').gte('starts_at', since).lte('starts_at', until).order('starts_at'),
      sb.from('clinics').select('*').order('sort_order'),
      sb.from('clinic_hours').select('*'),
      sb.from('clinic_closures').select('*').gte('day', new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10)).order('day'),
      sb.from('campaigns').select('*').order('created_at', { ascending: false }),
      sb.from('campaign_report').select('*'),
      sb.from('lead_photos').select('*').order('taken_on', { ascending: false }),
      sb.from('appointments').select('id,lead_id,branch,starts_at').eq('status', 'completed').gte('starts_at', new Date(Date.now() - 800 * DAY).toISOString()),
      sb.from('availability_blocks').select('*').gte('ends_at', since).order('starts_at'),
      isAdmin() ? sb.from('crm_feedback').select('*').order('created_at', { ascending: false }).limit(200) : Promise.resolve({ data: [] }),
      sb.from('postop_followups').select('*').order('due_on'),
      inboxOn() ? sb.from('conversations').select('*').order('last_message_at', { ascending: false }).limit(500) : Promise.resolve({ data: [] }),
    ]);
    const err = res.find((r) => r.error); if (err) throw err.error;
    [S.staff, S.leads, S.appts, S.clinics, S.hours, S.closures, S.campaigns, S.report, S.lphotos, S.treated, S.blocks, S.feedback, S.postop, S.convs] = res.map((r) => r.data || []);
    if (!S.cal.branch || !myLocations().includes(S.cal.branch)) S.cal.branch = myLocations()[0] || 'turkey';
    S.loaded = true;
  }
  async function refresh(opts = {}) {
    try { await loadAll(); } catch (e) { if (!opts.quiet) toast(await errText(e), true); return; }
    refreshBody(); updateBadges();
    if (S.open && !opts.quiet) { await loadLeadDetail(); renderDrawer(); }
  }

  // ---------------------------------------------------------------- filtering
  function visibleLeads({ includeIncomplete = S.f.incomplete } = {}) {
    const q = S.f.q.trim().toLowerCase();
    return S.leads.filter((l) =>
      l.status !== 'cold' &&
      (includeIncomplete || (l.status !== 'partial' && l.status !== 'spam')) &&
      (S.f.clinic === 'all' || l.branch === S.f.clinic) &&
      (S.f.owner === 'all' || (S.f.owner === 'none' ? !l.assigned_to : l.assigned_to === S.f.owner)) &&
      (!q || `${l.name} ${l.phone} ${l.email || ''}`.toLowerCase().includes(q)));
  }

  // ---------------------------------------------------------------- shell
  // The schedule tab exists while clinics are unknown (before the first load) or when the user has a scheduled location.
  const hasSched = () => !S.loaded || schedLocations().length > 0;
  const TABS = () => {
    if (isDoctor()) return [...(hasSched() ? ['schedule'] : []), 'calendar', 'postop', 'photos', 'requests'];
    const sched = hasSched() ? ['schedule'] : [];
    // The doctor's own account opens on the schedule.
    return [...(canEditSchedule() ? [...sched, 'cases'] : []), 'overview', 'clients', 'calendar', 'postop', ...(canEditSchedule() ? [] : sched), ...(canSeePrevious() ? ['cold'] : []), 'photos', 'inbox', 'campaigns', 'requests', ...(isAdmin() ? ['team', 'settings'] : [])];
  };
  function renderShell() {
    const t = L();
    $('#app').innerHTML = `<header class="hdr"><div class="hdr__in">
        <img class="hdr__logo" src="assets/img/logo-white.svg" alt="Elite+ Wellness Clinics" width="120" height="34">
        <span class="hdr__tag">CRM</span>
        <nav class="tabs" aria-label="${esc(t.app)}">${TABS().map((v) => `<button class="tab" data-view="${v}"${S.view === v ? ' aria-current="page"' : ''}>${esc(t.tabs[v])}${v === 'overview' ? '<span class="badge" id="badge-overview" hidden></span>' : ''}${v === 'cases' ? '<span class="badge" id="badge-cases" hidden></span>' : ''}${v === 'postop' ? '<span class="badge" id="badge-postop" hidden></span>' : ''}${v === 'inbox' ? '<span class="badge" id="badge-inbox" hidden></span>' : ''}</button>`).join('')}</nav>
        <div class="hdr__right">
          <button class="hdr__lang" id="lang" title="${esc(t.otherName)}" aria-label="${esc(t.otherName)}">${esc(t.other)}</button>
          <div class="user"><button class="user__btn" id="userBtn" aria-expanded="false"><span class="avatar">${esc(initials(S.me.full_name || S.me.email))}</span><span class="nm">${esc((S.me.full_name || S.me.email).split(' ')[0])}</span></button>
            <div class="user__menu" id="userMenu" hidden><div class="who"><b>${esc(S.me.full_name || '')}</b><span class="muted">${esc(t.roles[S.me.role])} · ${esc(S.me.branch ? t.clinicShort[S.me.branch] : t.common.allClinics)}</span></div>
              ${canEditSchedule() ? `<button id="tglink">🔔 ${esc(S.me.telegram_chat_id ? t.tg.relink : t.tg.menu)}</button>` : ''}<button id="report">🛠 ${esc(t.report.menu)}</button><button id="chpw">${esc(t.pw.change)}</button><button id="logout">${esc(t.login.logout)}</button></div></div>
        </div></div></header>
      <main class="main" id="main"></main>`;
    $$('.tab').forEach((b) => { b.onclick = () => { S.view = b.dataset.view; $$('.tab').forEach((x) => (x === b ? x.setAttribute('aria-current', 'page') : x.removeAttribute('aria-current'))); renderView(); window.scrollTo(0, 0); }; });
    $('#lang').onclick = toggleLang;
    const ub = $('#userBtn'), um = $('#userMenu');
    ub.onclick = (e) => { e.stopPropagation(); um.hidden = !um.hidden; ub.setAttribute('aria-expanded', String(!um.hidden)); };
    document.addEventListener('click', () => { um.hidden = true; ub.setAttribute('aria-expanded', 'false'); });
    $('#logout').onclick = () => doLogout();
    $('#chpw').onclick = () => renderPassword(false);
    $('#report').onclick = () => openReport();
    const tl = $('#tglink'); if (tl) tl.onclick = () => openTelegramLink();
    updateBadges();
  }
  function updateBadges() {
    const b = $('#badge-overview'); if (!b) return;
    const n = S.leads.filter((l) => slaInfo(l)?.over).length + S.leads.filter(doctorReplied).length + noShows().length + toMark().length + S.leads.filter(lossKept).length;
    b.hidden = !n; b.textContent = n;
    const c = $('#badge-cases'); if (c) { const k = S.leads.filter((l) => l.review_status === 'pending' || l.loss_status === 'pending').length; c.hidden = !k; c.textContent = k; }
    const p = $('#badge-postop'); if (p) { const k = postopDue().length; p.hidden = !k; p.textContent = k; }
    const ib = $('#badge-inbox'); if (ib) { const k = S.convs.filter((c) => c.unread > 0 && c.status === 'open').length; ib.hidden = !k; ib.textContent = k; }
  }
  // ---- attendance, no-shows, loss decisions, post-op follow-up (shared by the overview, badges and drawer)
  const todayYMD = () => localInput(new Date()).slice(0, 10);
  const ymdDiff = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / DAY);
  // Patients who missed their appointment: sales must call them (cleared by the next logged call or a reschedule).
  const noShows = () => S.leads.filter((l) => l.noshow_at && l.status !== 'cold').sort((a, b) => Date.parse(a.noshow_at) - Date.parse(b.noshow_at));
  // Appointments that have ended but are still "reserved" / "confirmed": attendance must be recorded.
  const toMark = () => S.appts.filter((a) => ['scheduled', 'confirmed'].includes(a.status) && Date.parse(a.ends_at) < Date.now() && S.leads.some((l) => l.id === a.lead_id)).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
  // The doctor refused to close a lead: sales keeps following it (cleared by the next logged call).
  const lossKept = (l) => !canEditSchedule() && l.loss_status === 'kept' && l.status !== 'cold';
  const postopDue = () => S.postop.filter((f) => !f.done_at && f.due_on <= todayYMD() && S.leads.some((l) => l.id === f.lead_id));
  function postopChip(f) {
    const t = L().postop;
    if (f.done_at) return `<span class="pill" style="--c:var(--s-booked)">✓ ${esc(t.done)}</span>`;
    const d = ymdDiff(todayYMD(), f.due_on);
    if (d < 0) return `<span class="pill" style="--c:var(--bad)">${esc(t.overdue(-d))}</span>`;
    if (d === 0) return `<span class="pill" style="--c:var(--s-qualified)">${esc(t.today)}</span>`;
    return `<span class="chip">${esc(t.inDays(d))}</span>`;
  }
  function openPostopDone(f) {
    const t = L().postop; const l = S.leads.find((x) => x.id === f.lead_id);
    openModal(`<div class="modal__h"><div><h2>🩺 ${esc(t.markDone)} — ${esc(l?.name || '—')}</h2><p>${esc(t.cp[f.checkpoint])} · ${esc(t.opDate)}: ${esc(fmtDate(f.op_date + 'T12:00:00Z', 'UTC'))}</p></div></div>
      <form class="modal__b" id="pof" novalidate><div class="field"><label for="ponote">${esc(t.noteLabel)}</label><textarea class="textarea" id="ponote" maxlength="2000" placeholder="${esc(t.notePh)}"></textarea></div><p class="form-err" id="poerr" role="alert"></p></form>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="pof" id="posave" disabled>${esc(t.markDone)}</button></div>`);
    $('#ponote').oninput = () => { $('#posave').disabled = $('#ponote').value.trim().length < 3; };
    $('#ponote').focus();
    $('#pof').onsubmit = async (e) => {
      e.preventDefault(); if ($('#posave').disabled) return;
      $('#posave').disabled = true;
      const { error } = await sb.rpc('crm_followup_done', { p_id: f.id, p_note: $('#ponote').value.trim() });
      if (error) { $('#poerr').textContent = await errText(error); $('#posave').disabled = false; return; }
      closeModal(); toast(t.saved); await refresh({ quiet: true });
      if (S.open) { await loadLeadDetail(); renderDrawer(); }
    };
  }

  // Each view returns { head, tools, body }; tools persist while typing, only #vbody re-renders.
  const VIEWS = {};
  function renderView() {
    const v = VIEWS[S.view] || VIEWS.overview;
    const r = v();
    $('#main').innerHTML = `<div class="vhead"><div><h2>${esc(r.title)}</h2>${r.sub ? `<p>${esc(r.sub)}</p>` : ''}</div>${r.actions ? `<div class="vhead__tools">${r.actions}</div>` : ''}</div>${r.tools || ''}<div id="vbody">${r.body()}</div>`;
    S._body = r.body; S._bindBody = r.bindBody;
    bindTools(); bindBody(); r.bindBody?.(); r.bind?.();
  }
  function refreshBody() { if (!S._body || !$('#vbody')) return; $('#vbody').innerHTML = S._body(); bindBody(); S._bindBody?.(); }

  function toolsHTML({ stage = false, owner = true, incomplete = false } = {}) {
    if (S.me?.role === 'coordinator') owner = false;   // sales see only their own leads: nothing to filter by
    const t = L();
    const owners = S.staff.filter((s) => s.active);
    return `<div class="toolbar no-print">
      <input class="input search" id="fq" type="search" placeholder="${esc(t.common.search)}" value="${esc(S.f.q)}" aria-label="${esc(t.common.search)}">
      ${multiClinic() ? `<select class="select" id="fclinic" aria-label="${esc(t.lead.clinic)}"><option value="all">${esc(t.common.allClinics)}</option>${[...liveGroups(), 'unsure'].map((b) => `<option value="${b}"${S.f.clinic === b ? ' selected' : ''}>${esc(t.clinicShort[b])}</option>`).join('')}</select>` : ''}
      ${stage ? `<select class="select" id="fstage" aria-label="${esc(t.requestsView.colStage)}"><option value="all">${esc(t.common.all)}</option>${STAGES.map((s) => `<option value="${s}"${S.f.stage === s ? ' selected' : ''}>${esc(t.stages[s])}</option>`).join('')}</select>` : ''}
      ${owner ? `<select class="select" id="fowner" aria-label="${esc(t.lead.owner)}"><option value="all">${esc(t.lead.owner)}: ${esc(t.common.all)}</option><option value="none"${S.f.owner === 'none' ? ' selected' : ''}>${esc(t.common.unassigned)}</option>${owners.map((s) => `<option value="${s.user_id}"${S.f.owner === s.user_id ? ' selected' : ''}>${esc(s.full_name || s.email || '—')}${s.user_id === S.me.user_id ? ` (${esc(t.common.you)})` : ''}</option>`).join('')}</select>` : ''}
      ${incomplete ? `<label class="chk"><input type="checkbox" id="finc"${S.f.incomplete ? ' checked' : ''}> ${esc(t.common.showIncomplete)}</label>` : ''}
    </div>`;
  }
  function bindTools() {
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    on('#fq', 'input', (e) => { S.f.q = e.target.value; refreshBody(); });
    on('#fclinic', 'change', (e) => { S.f.clinic = e.target.value; refreshBody(); });
    on('#fstage', 'change', (e) => { S.f.stage = e.target.value; refreshBody(); });
    on('#fowner', 'change', (e) => { S.f.owner = e.target.value; refreshBody(); });
    on('#finc', 'change', (e) => { S.f.incomplete = e.target.checked; refreshBody(); });
  }
  function bindBody() {
    $$('#vbody [data-lead]').forEach((el) => { el.onclick = () => openLead(el.dataset.lead); });
    $$('#vbody [data-appt]').forEach((el) => { el.onclick = (e) => { e.stopPropagation(); openAppt(el.dataset.appt); }; });
  }

  // ---------------------------------------------------------------- overview
  VIEWS.overview = () => {
    const t = L().overview;
    return { title: t.title, sub: t.sub, tools: multiClinic() ? toolsHTML({ owner: false }) : '',
      actions: canAdd() ? `<button class="btn btn--primary btn--sm" id="addBtn2">+ ${esc(L().addLead.button)}</button>` : '',
      bind: () => { const a = $('#addBtn2'); if (a) a.onclick = () => openAddLead(); },
      body: () => {
      const all = visibleLeads({ includeIncomplete: false });
      const today0 = startOfLocalDay().getTime(), month0 = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
      const waiting = all.filter((l) => slaInfo(l)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      const overdue = waiting.filter((l) => slaInfo(l).over);
      const mine = all.filter((l) => followDue(l) && (isAdmin() || l.assigned_to === S.me.user_id)).sort((a, b) => Date.parse(a.next_follow_up) - Date.parse(b.next_follow_up));
      const todays = S.appts.filter((a) => ['scheduled', 'confirmed', 'completed'].includes(a.status) && (S.f.clinic === 'all' || a.branch === S.f.clinic) && tzYMD(new Date(a.starts_at), clinicTz(a.branch)) === tzYMD(new Date(), clinicTz(a.branch))).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
      const bookedMonth = all.filter((l) => l.booked_at && Date.parse(l.booked_at) >= month0);
      const revenue = bookedMonth.reduce((s, l) => s + Number(l.revenue ?? l.estimated_value ?? 0), 0);
      const cv = conversion(all);
      const kpi = (lab, num, sub = '', alert = false) => `<div class="kpi${alert ? ' kpi--alert' : ''}"><div class="lab">${esc(lab)}</div><div class="num tnum">${esc(num)}</div><div class="sub">${esc(sub)}</div></div>`;
      const leadLi = (l, extra) => `<button class="li" data-lead="${l.id}"><span class="avatar">${esc(initials(l.name))}</span><span class="grow"><span class="t">${esc(l.name)} ${flag(l.country)}</span><span class="s">${esc(svcName(l.service))} · ${esc(L().clinicShort[l.branch])} · ${esc(staffName(l.assigned_to))}</span></span>${extra}</button>`;
      const months90 = all.filter((l) => Date.now() - Date.parse(l.created_at) < 90 * DAY && l.status !== 'spam');
      const fun = [['requests', months90.length, 'var(--s-new)'], ['contacted', months90.filter((l) => ['contacted', 'qualified', 'booked'].includes(l.status)).length, 'var(--s-contacted)'], ['qualified', months90.filter((l) => ['qualified', 'booked'].includes(l.status)).length, 'var(--s-qualified)'], ['booked', months90.filter((l) => l.status === 'booked').length, 'var(--s-booked)']];
      const fmax = Math.max(1, fun[0][1]);
      const bySrc = {}; months90.forEach((l) => { const k = l.attribution?.utm_source || l.source || 'direct'; bySrc[k] = (bySrc[k] || 0) + 1; });
      const src = Object.entries(bySrc).sort((a, b) => b[1] - a[1]).slice(0, 7); const smax = Math.max(1, ...src.map((x) => x[1]));
      const bar = (lbl, v, max, c) => `<div class="bar"><span class="lbl"><span class="dot" style="--c:${c}"></span>${esc(lbl)}</span><span class="track"><span class="fill" style="width:${Math.round((v / max) * 100)}%;--c:${c}"></span></span><span class="v tnum">${v}</span></div>`;
      let team = '';
      if (isAdmin()) {
        const rows = S.staff.filter((s) => s.active).map((s) => {
          const own = S.leads.filter((l) => l.assigned_to === s.user_id);
          const resp = own.filter((l) => l.first_response_at && Date.now() - Date.parse(l.created_at) < 30 * DAY).map((l) => Date.parse(l.first_response_at) - Date.parse(l.created_at));
          const avg = resp.length ? resp.reduce((a, b) => a + b, 0) / resp.length : null;
          return `<tr><td><b>${esc(s.full_name || s.email || '—')}</b><div class="muted">${esc(L().roles[s.role])} · ${esc(s.branch ? L().clinicShort[s.branch] : L().common.allClinics)}</div></td><td class="num-cell">${own.filter((l) => OPEN.includes(l.status)).length}</td><td class="num-cell">${own.filter((l) => l.last_contact_at && Date.parse(l.last_contact_at) >= today0).length}</td><td class="num-cell">${own.filter((l) => l.booked_at && Date.parse(l.booked_at) >= month0).length}</td><td class="num-cell ${avg != null && avg > SLA * MIN ? 'bad' : avg != null ? 'good' : ''}">${avg == null ? '—' : esc(dur(avg))}</td><td class="num-cell"><b>${pctTxt(conversion(own).pct)}</b></td></tr>`;
        }).join('');
        team = `<div class="panel mt"><h3>${esc(t.team)}</h3><div class="tablewrap" style="box-shadow:none"><table style="min-width:560px"><thead><tr><th>${esc(t.colStaff)}</th><th class="num-cell">${esc(t.colOpen)}</th><th class="num-cell">${esc(t.colContacted)}</th><th class="num-cell">${esc(t.colBooked)}</th><th class="num-cell">${esc(t.colResp)}</th><th class="num-cell">${esc(t.colConv)}</th></tr></thead><tbody>${rows || `<tr><td colspan="6" class="muted">${esc(L().common.none)}</td></tr>`}</tbody></table></div></div>`;
      }
      return `<div class="kpis">
          ${kpi(t.newToday, all.filter((l) => Date.parse(l.created_at) >= today0).length)}
          ${kpi(t.overdue, overdue.length, `${waiting.length} ${t.waiting}`, overdue.length > 0)}
          ${kpi(t.followups, mine.length)}
          ${kpi(t.apptsToday, todays.length)}
          ${kpi(t.bookedMonth, bookedMonth.length)}
          ${kpi(t.revenueMonth, money(revenue))}
          ${kpi(t.conversion, pctTxt(cv.pct), `${t.conversionSub(cv.booked, cv.n)} · ${t.closeRate(pctTxt(cv.close))}`)}
        </div>
        ${(() => { const rs = S.leads.filter(doctorReplied).sort((a, b) => Date.parse(a.reviewed_at) - Date.parse(b.reviewed_at)); return rs.length ? `<div class="panel mb"><h3>🩺 ${esc(L().review.replies)}<span class="ct">${rs.length}</span></h3><div class="list">${rs.map((l) => leadRow(l, reviewPill(l))).join('')}</div></div>` : ''; })()}
        ${attentionHTML()}
        <div class="grid grid--3">
          <div class="panel"><h3>⏱ ${esc(t.respondNow)}<span class="ct">${waiting.length}</span></h3><div class="list">${waiting.slice(0, 8).map((l) => leadLi(l, slaChip(l))).join('') || `<p class="empty">${esc(t.emptyRespond)}</p>`}</div></div>
          <div class="panel"><h3>↻ ${esc(t.myFollowups)}<span class="ct">${mine.length}</span></h3><div class="list">${mine.slice(0, 8).map((l) => leadLi(l, slaChip(l))).join('') || `<p class="empty">${esc(t.emptyFollow)}</p>`}</div></div>
          <div class="panel"><h3>📅 ${esc(t.todayAppts)}<span class="ct">${todays.length}</span></h3><div class="list">${todays.map((a) => { const l = S.leads.find((x) => x.id === a.lead_id); const tz = clinicTz(a.branch); return `<button class="li" data-appt="${a.id}"><span class="grow"><span class="t"><span class="ltr tnum">${tzHM(new Date(a.starts_at), tz)}–${tzHM(new Date(a.ends_at), tz)}</span> · ${esc(l?.name || '—')}</span><span class="s">${esc(svcName(a.service || l?.service))} · ${esc(L().clinicShort[a.branch])}</span></span>${apptPill(a.status)}</button>`; }).join('') || `<p class="empty">${esc(t.emptyAppts)}</p>`}</div></div>
        </div>
        <div class="grid grid--2 mt">
          <div class="panel"><h3>${esc(t.funnel)} <span class="ct">90d</span></h3><div class="bars">${fun.map(([k, v, c]) => bar(k === 'requests' ? t.requests : L().stages[k], v, fmax, c)).join('')}</div></div>
          <div class="panel"><h3>${esc(t.sources)} <span class="ct">90d</span></h3><div class="bars">${src.map(([k, v]) => bar(L().sources[k] || L().channels[k] || k, v, smax, 'var(--orange)')).join('') || `<p class="empty">${esc(L().common.none)}</p>`}</div></div>
        </div>${team}`;
    } };
  };

  function attentionHTML() {
    const a = L().attend, lo = L().loss, po = L().postop;
    const ns = noShows(), mk = toMark(), kp = S.leads.filter(lossKept), pd = postopDue();
    const apptLi = (x) => { const l = S.leads.find((y) => y.id === x.lead_id); const tz = clinicTz(x.branch); return `<button class="li" data-appt="${x.id}"><span class="grow"><span class="t">${esc(l?.name || '—')}</span><span class="s">${esc(fmtDate(x.starts_at, tz))} · <span class="ltr tnum">${tzHM(new Date(x.starts_at), tz)}</span> · ${esc(x.kind ? L().kinds[x.kind] : svcName(x.service))} · ${esc(L().clinicShort[x.branch])}</span></span>${apptPill(x.status)}</button>`; };
    const out = [];
    if (ns.length) out.push(`<div class="panel panel--alert"><h3>🚫 ${esc(a.noshowTitle)}<span class="ct">${ns.length}</span></h3><p class="muted" style="margin:0 0 8px">${esc(a.noshowSub)}</p><div class="list">${ns.map((l) => leadRow(l, `<span class="chip">${esc(ago(l.noshow_at))}</span>`)).join('')}</div></div>`);
    if (mk.length) out.push(`<div class="panel"><h3>✅ ${esc(a.markTitle)}<span class="ct">${mk.length}</span></h3><p class="muted" style="margin:0 0 8px">${esc(a.markHint)}</p><div class="list">${mk.map(apptLi).join('')}</div></div>`);
    if (kp.length) out.push(`<div class="panel"><h3>↺ ${esc(lo.keptTitle)}<span class="ct">${kp.length}</span></h3><div class="list">${kp.map((l) => leadRow(l, `<span class="chip">${esc(staffName(l.loss_decided_by))}</span>`)).join('')}</div></div>`);
    if (pd.length) out.push(`<div class="panel"><h3>🩺 ${esc(po.dueTitle)}<span class="ct">${pd.length}</span></h3><div class="list">${pd.map((f) => { const l = S.leads.find((y) => y.id === f.lead_id); return `<button class="li" data-lead="${f.lead_id}"><span class="grow"><span class="t">${esc(l?.name || '—')}</span><span class="s">${esc(po.cp[f.checkpoint])}</span></span>${postopChip(f)}</button>`; }).join('')}</div></div>`);
    return out.length ? `<div class="grid grid--2 mb">${out.join('')}</div>` : '';
  }

  // ---------------------------------------------------------------- post-op follow-up (6 months after each operation)
  VIEWS.postop = () => {
    const t = L().postop;
    return { title: t.title, sub: t.sub,
      tools: `<div class="toolbar no-print"><label class="chk"><input type="checkbox" id="poAll"${S.poAll ? ' checked' : ''}> ${esc(t.showDone)}</label></div>`,
      bind: () => { $('#poAll').onchange = (e) => { S.poAll = e.target.checked; refreshBody(); }; },
      body: () => {
        const rows = S.postop.filter((f) => (S.poAll || !f.done_at) && S.leads.some((l) => l.id === f.lead_id))
          .sort((a, b) => (a.done_at ? 1 : 0) - (b.done_at ? 1 : 0) || a.due_on.localeCompare(b.due_on));
        if (!rows.length) return `<p class="empty">${esc(t.none)}</p>`;
        return `<div class="tablewrap"><table><thead><tr><th>${esc(t.colPatient)}</th><th>${esc(t.opDate)}</th><th>${esc(t.colCp)}</th><th>${esc(t.colDue)}</th><th>${esc(t.colStatus)}</th><th></th></tr></thead><tbody>${rows.map((f) => {
          const l = S.leads.find((x) => x.id === f.lead_id);
          return `<tr><td><button class="linkbtn" type="button" data-lead="${f.lead_id}">${esc(l.name)}</button><div class="muted"><span class="ltr tnum">${esc(l.phone)}</span></div></td><td>${esc(fmtDate(f.op_date + 'T12:00:00Z', 'UTC'))}</td><td><b>${esc(t.cp[f.checkpoint])}</b></td><td>${esc(fmtDate(f.due_on + 'T12:00:00Z', 'UTC'))}</td><td>${postopChip(f)}${f.done_at ? `<div class="muted" style="font-size:.8rem">${esc(f.done_name || '')} · ${esc(f.note || '')}</div>` : ''}</td><td>${f.done_at ? '' : `<button class="btn btn--navy btn--sm" type="button" data-podone="${f.id}">${esc(t.markDone)}</button>`}</td></tr>`;
        }).join('')}</tbody></table></div>`;
      },
      bindBody: () => { $$('#vbody [data-podone]').forEach((b) => { b.onclick = () => openPostopDone(S.postop.find((f) => f.id === b.dataset.podone)); }); } };
  };

  // ---------------------------------------------------------------- clients (board)
  VIEWS.clients = () => {
    const t = L().clientsView;
    return { title: t.title, sub: t.sub, tools: (canAdd() ? quickAddHTML() : '') + toolsHTML({ incomplete: true }),
      actions: `${canAdd() ? `<button class="btn btn--primary btn--sm" id="addBtn">+ ${esc(L().addLead.button)}</button>` : ''}${canImport() ? `<button class="btn btn--navy btn--sm" id="impBtn">⇪ ${esc(L().importView.button)}</button>` : ''}`,
      bind: () => { const b = $('#impBtn'); if (b) b.onclick = () => openImport(); const a = $('#addBtn'); if (a) a.onclick = () => openAddLead(); bindQuickAdd(); },
      body: () => {
      const leads = visibleLeads();
      const cols = (S.f.incomplete ? ['partial', ...BOARD] : BOARD);
      return `<div class="board">${cols.map((st) => {
        const ls = leads.filter((l) => l.status === st).sort((a, b) => (slaInfo(b)?.over ? 1 : 0) - (slaInfo(a)?.over ? 1 : 0) || Date.parse(b.created_at) - Date.parse(a.created_at));
        return `<section class="col" aria-label="${esc(L().stages[st])}"><div class="col__h"><span class="dot" style="--c:${stageColor(st)}"></span>${esc(L().stages[st])}<span class="ct tnum">${ls.length}</span></div><div class="cards">${ls.slice(0, 150).map((l) => `<button class="card" data-lead="${l.id}" style="--c:${stageColor(st)}"><span class="top"><span class="nm">${esc(l.name)}</span><span>${flag(l.country)}</span></span><span class="sv">${esc(svcName(l.service))} · ${esc(L().clinicShort[l.branch])}</span><span class="meta">${slaChip(l)}${l.estimated_value ? `<span class="chip tnum">${esc(money(l.estimated_value))}</span>` : ''}<span class="own avatar" title="${esc(staffName(l.assigned_to))}">${esc(l.assigned_to ? initials(staffName(l.assigned_to)) : '–')}</span></span></button>`).join('') || '<p class="empty">—</p>'}</div></section>`;
      }).join('')}</div>`;
    } };
  };

  // ---------------------------------------------------------------- requests (table)
  VIEWS.requests = () => {
    const t = L().requestsView;
    return { title: t.title, actions: isAdmin() ? `<button class="btn btn--ghost btn--sm" id="csv">${esc(L().common.export)}</button>` : '', tools: toolsHTML({ stage: true, incomplete: true }),
      bind: () => { const b = $('#csv'); if (b) b.onclick = exportCSV; },
      body: () => {
        const leads = visibleLeads({ includeIncomplete: S.f.incomplete || ['partial', 'spam'].includes(S.f.stage) }).filter((l) => S.f.stage === 'all' || l.status === S.f.stage);
        return `<p class="muted" style="margin:0 0 10px">${esc(t.count(leads.length))}</p><div class="tablewrap"><table><thead><tr><th>${esc(t.colPatient)}</th><th>${esc(t.colClinic)}</th><th>${esc(t.colService)}</th><th>${esc(t.colSource)}</th><th>${esc(t.colCampaign)}</th><th>${esc(t.colStage)}</th><th>${esc(t.colOwner)}</th><th>${esc(t.colFollow)}</th><th>${esc(t.colCreated)}</th></tr></thead><tbody>${leads.slice(0, 500).map((l) => `<tr data-lead="${l.id}"><td><b>${flag(l.country)} ${esc(l.name)}</b><div class="muted"><span class="ltr tnum">${esc(l.phone)}</span></div></td><td>${esc(L().clinicShort[l.branch])}</td><td>${esc(svcName(l.service))}</td><td>${esc(L().sources[l.source] || l.source)}${l.attribution?.utm_source ? `<div class="muted"><span class="ltr">${esc(l.attribution.utm_source)}</span></div>` : ''}</td><td>${esc(S.campaigns.find((c) => c.id === l.campaign_id)?.name || '—')}</td><td>${pill(l.status)}</td><td>${esc(staffName(l.assigned_to))}</td><td>${slaChip(l) || (l.next_follow_up ? esc(fmtDT(l.next_follow_up)) : '—')}</td><td class="muted">${esc(ago(l.created_at))}</td></tr>`).join('') || `<tr><td colspan="9" class="muted">${esc(L().common.none)}</td></tr>`}</tbody></table></div>`;
      } };
  };
  function exportCSV() {
    const leads = visibleLeads({ includeIncomplete: true }).filter((l) => S.f.stage === 'all' || l.status === S.f.stage);
    const cols = ['created_at', 'name', 'phone', 'email', 'country', 'branch', 'service', 'source', 'utm_source', 'utm_campaign', 'campaign', 'status', 'owner', 'next_follow_up', 'booked_at', 'treatment_date', 'estimated_value', 'revenue', 'lost_reason'];
    // Prefix cells that start with formula characters so spreadsheets do not execute them (CSV injection).
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const rows = leads.map((l) => [l.created_at, l.name, l.phone, l.email, l.country, l.branch, l.service, l.source, l.attribution?.utm_source, l.attribution?.utm_campaign, S.campaigns.find((c) => c.id === l.campaign_id)?.name, l.status, staffName(l.assigned_to), l.next_follow_up, l.booked_at, l.treatment_date, l.estimated_value, l.revenue, l.lost_reason].map(cell).join(','));
    const blob = new Blob(['﻿' + [cols.join(','), ...rows].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `elite-crm-requests-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---------------------------------------------------------------- calendar & availability
  VIEWS.calendar = () => {
    const t = L().calendar;
    const branches = myLocations();
    if (!branches.includes(S.cal.branch)) S.cal.branch = branches[0];
    const tz = clinicTz(S.cal.branch);
    const today = tzYMD(new Date(), tz);
    if (!S.cal.start) S.cal.start = mondayOf(today);
    if (!S.cal.day) S.cal.day = today;
    return { title: t.title, sub: t.sub,
      tools: `<div class="toolbar no-print"><div class="cal-tools">
          ${branches.length > 1 ? `<select class="select" id="calBranch">${branches.map((b) => `<option value="${b}"${S.cal.branch === b ? ' selected' : ''}>${esc(L().clinics[b])}</option>`).join('')}</select>` : `<b>${esc(L().clinics[branches[0]])}</b>`}
          <button class="btn btn--ghost btn--sm" id="calPrev" aria-label="${esc(L().common.prev)}">${S.lang === 'ar' ? '→' : '←'}</button>
          <button class="btn btn--ghost btn--sm" id="calToday">${esc(t.thisWeek)}</button>
          <button class="btn btn--ghost btn--sm" id="calNext" aria-label="${esc(L().common.next)}">${S.lang === 'ar' ? '←' : '→'}</button>
          <span class="cal-title" id="calTitle"></span><span class="muted">${esc(t.tzNote(tz))}</span></div></div>`,
      bind: () => {
        const b = $('#calBranch'); if (b) b.onchange = (e) => { S.cal.branch = e.target.value; S.cal.start = null; S.cal.day = null; renderView(); };
        $('#calPrev').onclick = () => { S.cal.start = addDays(S.cal.start, -7); S.cal.day = S.cal.start; loadWeek(); };
        $('#calNext').onclick = () => { S.cal.start = addDays(S.cal.start, 7); S.cal.day = S.cal.start; loadWeek(); };
        $('#calToday').onclick = () => { S.cal.start = mondayOf(today); S.cal.day = today; loadWeek(); };
        loadWeek();
      },
      body: () => calendarBody(),
      bindBody: () => {
        $$('#vbody [data-day]').forEach((el) => { el.onclick = () => { S.cal.day = el.dataset.day; refreshBody(); }; });
        const p = $('#printDay'); if (p) p.onclick = () => window.print();
        const s = $('#sendDay'); if (s) s.onclick = sendSchedule;
      } };
  };
  async function loadWeek() {
    const tt = $('#calTitle'); if (tt) tt.textContent = `${fmtDate(S.cal.start + 'T12:00:00Z', 'UTC')} – ${fmtDate(addDays(S.cal.start, 6) + 'T12:00:00Z', 'UTC')}`;
    const { data, error } = await sb.rpc('crm_availability', { p_branch: S.cal.branch, p_from: S.cal.start, p_days: 7 });
    if (error) { toast(await errText(error), true); S.cal.slots = []; } else S.cal.slots = data || [];
    refreshBody();
  }
  function calendarBody() {
    const t = L().calendar; const tz = clinicTz(S.cal.branch);
    const days = Array.from({ length: 7 }, (_, i) => addDays(S.cal.start, i));
    const today = tzYMD(new Date(), tz);
    const map = new Map(); const times = new Set();
    for (const s of S.cal.slots) { const d = tzYMD(new Date(s.slot_start), tz), hm = tzHM(new Date(s.slot_start), tz); map.set(d + '|' + hm, s); times.add(hm); }
    const sortedTimes = [...times].sort();
    const appts = S.appts.filter((a) => a.branch === S.cal.branch && a.status !== 'cancelled');
    // Each appointment sits in the row of the last slot starting at or before it (an admin may book outside the
    // opening hours: those land in the day's first or last row instead of disappearing from the grid).
    const daySlots = new Map(); S.cal.slots.forEach((s) => { const d = tzYMD(new Date(s.slot_start), tz); daySlots.set(d, [...(daySlots.get(d) || []), s]); });
    const placed = new Map();
    for (const a of appts) {
      const d = tzYMD(new Date(a.starts_at), tz); const list = daySlots.get(d); if (!list) continue;
      let pick = list[0]; for (const s of list) if (Date.parse(s.slot_start) <= Date.parse(a.starts_at)) pick = s;
      const k = d + '|' + tzHM(new Date(pick.slot_start), tz); placed.set(k, [...(placed.get(k) || []), a]);
    }
    const apptAt = (d, hm) => placed.get(d + '|' + hm) || [];
    const grid = sortedTimes.length ? `<div class="cal"><table><thead><tr><th class="time"></th>${days.map((d) => `<th class="${d === today ? 'today' : ''}"><button data-day="${d}">${esc(fmtDate(d + 'T12:00:00Z', 'UTC'))}</button></th>`).join('')}</tr></thead><tbody>${sortedTimes.map((hm) => `<tr><td class="time ltr tnum">${hm}</td>${days.map((d) => {
      const s = map.get(d + '|' + hm);
      if (!s) return `<td class="closed${d === S.cal.day ? ' sel-day' : ''}" aria-label="${esc(t.closed)}"></td>`;
      const free = s.capacity - s.booked; const past = Date.parse(s.slot_end) <= Date.now();
      const cls = past ? 'past' : free <= 0 ? 'full' : s.booked > 0 ? 'partly' : 'free';
      const here = apptAt(d, hm);
      return `<td class="${cls}${d === S.cal.day ? ' sel-day' : ''}">${here.map((a) => { const l = S.leads.find((x) => x.id === a.lead_id); return `<button class="ap" data-appt="${a.id}" style="--c:${APPT_COLOR[a.status]}" title="${esc(l?.name || '')}">${esc((l?.name || '—').split(' ')[0])} · ${esc(svcName(a.service || l?.service))}</button>`; }).join('')}${past ? '' : `<span class="cap tnum">${free > 0 ? esc(L().outcome.free(free)) : esc(t.full)}</span>`}</td>`;
    }).join('')}</tr>`).join('')}</tbody></table></div>` : `<div class="panel"><p class="empty">${esc(t.closed)}</p></div>`;
    const dayAppts = S.appts.filter((a) => a.branch === S.cal.branch && a.status !== 'cancelled' && tzYMD(new Date(a.starts_at), tz) === S.cal.day).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
    return `${grid}
      <div class="legend no-print"><span><i style="background:color-mix(in srgb,var(--good) 12%,#fff)"></i>${esc(t.free)}</span><span><i style="background:color-mix(in srgb,var(--warn) 16%,#fff)"></i>${esc(t.partly)}</span><span><i style="background:color-mix(in srgb,var(--bad) 14%,#fff)"></i>${esc(t.full)}</span><span><i style="background:#EEEBE7"></i>${esc(t.closed)}</span></div>
      <div class="panel mt agenda"><div class="print-only"><img src="assets/img/logo-navy.svg" alt="Elite+" height="40"></div>
        <h3>${esc(t.agenda)} — ${esc(L().clinics[S.cal.branch])} · ${esc(fmtLongDay(S.cal.day))}<span class="ct">${esc(t.count(dayAppts.length))}</span></h3>
        <div class="list">${dayAppts.map((a) => { const l = S.leads.find((x) => x.id === a.lead_id); return `<button class="li" data-appt="${a.id}"><span class="time ltr tnum">${tzHM(new Date(a.starts_at), tz)}–${tzHM(new Date(a.ends_at), tz)}</span><span class="grow"><span class="t">${esc(l?.name || '—')} ${flag(l?.country)}</span><span class="s">${a.kind ? esc(L().kinds[a.kind]) + ' · ' : ''}${esc(svcName(a.service || l?.service))} · ${esc(staffName(l?.assigned_to))}</span></span>${apptPill(a.status)}</button>`; }).join('') || `<p class="empty">${esc(t.emptyDay)}</p>`}</div>
        <div class="toolbar no-print" style="margin:14px 0 0"><button class="btn btn--ghost btn--sm" id="printDay">${esc(L().common.print)}</button>${isAdmin() ? `<button class="btn btn--navy btn--sm" id="sendDay">${esc(t.send)}</button>` : ''}</div>
      </div>`;
  }
  async function sendSchedule() {
    const b = $('#sendDay'); b.disabled = true;
    const { data, error } = await sb.functions.invoke('crm-daily', { body: { action: 'daily', branch: S.cal.branch, day: S.cal.day } });
    b.disabled = false;
    if (error) return toast(await errText(error), true);
    toast(data?.sent ? L().calendar.sent : L().calendar.notConfigured, !data?.sent);
  }

  // ---------------------------------------------------------------- doctor schedule (weekly blocks, Saturday → Friday)
  // The doctor (or an admin) publishes consultation and operation blocks; sales can only book into them.
  VIEWS.schedule = () => {
    const t = L().sched;
    const locs = schedLocations();
    const tz = clinicTz(locs[0]);
    const today = tzYMD(new Date(), tz);
    if (!S.sched.start) S.sched.start = saturdayOf(today);
    const edit = canEditSchedule() && locs.length > 0;
    const end = addDays(S.sched.start, 6);
    return { title: t.title, sub: t.sub,
      actions: edit ? `<button class="btn btn--primary btn--sm" id="schAdd">+ ${esc(t.add)}</button>` : '',
      tools: `<div class="toolbar no-print"><div class="cal-tools">
          <button class="btn btn--ghost btn--sm" id="schPrev" aria-label="${esc(L().common.prev)}">${S.lang === 'ar' ? '→' : '←'}</button>
          <button class="btn btn--ghost btn--sm" id="schToday">${esc(L().calendar.thisWeek)}</button>
          <button class="btn btn--ghost btn--sm" id="schNext" aria-label="${esc(L().common.next)}">${S.lang === 'ar' ? '←' : '→'}</button>
          <span class="cal-title">${esc(fmtDate(S.sched.start + 'T12:00:00Z', 'UTC'))} – ${esc(fmtDate(end + 'T12:00:00Z', 'UTC'))}</span>${locs.length ? `<span class="muted">${esc(L().calendar.tzNote(tz))}</span>` : ''}
          ${edit ? `<button class="btn btn--ghost btn--sm" id="schCopy">${esc(t.copyPrev)}</button>` : ''}</div></div>`,
      bind: () => {
        $('#schPrev').onclick = () => { S.sched.start = addDays(S.sched.start, -7); renderView(); };
        $('#schNext').onclick = () => { S.sched.start = addDays(S.sched.start, 7); renderView(); };
        $('#schToday').onclick = () => { S.sched.start = saturdayOf(today); renderView(); };
        const add = $('#schAdd'); if (add) add.onclick = () => openBlock(null, S.sched.start < today ? today : S.sched.start);
        const cp = $('#schCopy');
        if (cp) cp.onclick = async () => {
          if (!window.confirm(t.copyConfirm)) return;
          cp.disabled = true;
          const { data, error } = await sb.rpc('crm_blocks_copy_week', { p_group: groupOf(locs[0]), p_from: addDays(S.sched.start, -7), p_to: S.sched.start });
          cp.disabled = false;
          if (error) return toast(await errText(error), true);
          toast(t.copied(data || 0)); await refresh();
        };
      },
      body: () => scheduleBody(),
      bindBody: () => {
        $$('#vbody [data-block]').forEach((el) => { el.onclick = () => openBlock(S.blocks.find((b) => b.id === el.dataset.block)); });
        $$('#vbody [data-add]').forEach((el) => { el.onclick = () => openBlock(null, el.dataset.add); });
      } };
  };
  const blockBooked = (b) => S.appts.filter((a) => a.block_id === b.id && ['scheduled', 'confirmed'].includes(a.status)).length;
  const blockPlaces = (b) => (b.kind === 'operation' ? b.capacity : Math.floor((Date.parse(b.ends_at) - Date.parse(b.starts_at)) / (b.slot_minutes * MIN)) * b.capacity);
  function scheduleBody() {
    const t = L().sched; const locs = schedLocations();
    if (!locs.length) return `<div class="panel"><p class="empty">${esc(t.none)}</p></div>`;
    const today = tzYMD(new Date(), clinicTz(locs[0])); const edit = canEditSchedule();
    const days = Array.from({ length: 7 }, (_, i) => addDays(S.sched.start, i));
    const blocks = S.blocks.filter((b) => locs.includes(b.branch));
    return `<div class="wk">${days.map((d) => {
      const list = blocks.filter((b) => tzYMD(new Date(b.starts_at), clinicTz(b.branch)) === d);
      const past = d < today;
      return `<section class="wk__day${d === today ? ' today' : ''}${past ? ' past' : ''}"><h4>${esc(fmtDate(d + 'T12:00:00Z', 'UTC'))}</h4>
        ${list.map((b) => {
          const bt = clinicTz(b.branch); const n = blockBooked(b); const cap = blockPlaces(b); const tag = edit ? 'button' : 'div';
          return `<${tag} class="blk"${edit ? ` data-block="${b.id}"` : ''} style="--c:${KIND_COLOR[b.kind]}"><b>${esc(L().kinds[b.kind])}</b><span class="ltr tnum">${tzHM(new Date(b.starts_at), bt)}–${tzHM(new Date(b.ends_at), bt)}</span><span>📍 ${esc(L().clinicShort[b.branch])}</span><small class="muted">${esc(b.kind === 'consultation' ? t.every(b.slot_minutes, b.capacity) : t.ops(b.capacity))}</small><small class="${n >= cap ? 'bad' : 'good'}">${esc(t.booked(n, cap))}</small>${b.note ? `<small class="muted">${esc(b.note)}</small>` : ''}</${tag}>`;
        }).join('') || `<p class="empty">${esc(t.empty)}</p>`}
        ${edit && !past ? `<button class="btn btn--ghost btn--sm wk__add" data-add="${d}">+ ${esc(t.add)}</button>` : ''}</section>`;
    }).join('')}</div>
    <div class="legend">${KINDS.map((k) => `<span><i style="background:${KIND_COLOR[k]}"></i>${esc(L().kinds[k])}</span>`).join('')}</div>
    ${edit ? '' : `<p class="muted mt">${esc(t.readOnly)}</p>`}`;
  }
  function openBlock(b, day) {
    if (!canEditSchedule()) return;
    const t = L().sched; const locs = schedLocations();
    const st = { kind: b?.kind || 'consultation', branch: b?.branch || locs[0] };
    const tz = clinicTz(st.branch);
    const d0 = b ? tzYMD(new Date(b.starts_at), tz) : day;
    const booked = b ? blockBooked(b) : 0;
    openModal(`<div class="modal__h"><div><h2>${esc(b ? t.edit : t.add)}</h2><p>${esc(booked ? t.hasBookings(booked) : t.modalSub)}</p></div></div>
      <form class="modal__b" id="blf" novalidate>
        <div class="field"><span class="k">${esc(L().outcome.kind)}</span><div class="seg" role="group">${KINDS.map((k) => `<button type="button" data-bkind="${k}" aria-pressed="${st.kind === k}" style="--c:${KIND_COLOR[k]}"><span class="dot" style="--c:${KIND_COLOR[k]}"></span>${esc(L().kinds[k])}</button>`).join('')}</div></div>
        <div class="field"><span class="k">${esc(L().outcome.clinic)}</span><div class="seg" role="group" id="blocs"></div><p class="seg-hint" id="blhint"></p></div>
        <div class="row2"><div class="field"><label for="bday">${esc(t.date)}</label><input class="input" type="date" id="bday" value="${esc(d0)}" min="${tzYMD(new Date(), tz)}"></div>
          <div class="row2"><div class="field"><label for="bs">${esc(t.from)}</label><input class="input ltr tnum" type="time" id="bs" step="300" value="${b ? tzHM(new Date(b.starts_at), tz) : '10:00'}"></div><div class="field"><label for="be">${esc(t.to)}</label><input class="input ltr tnum" type="time" id="be" step="300" value="${b ? tzHM(new Date(b.ends_at), tz) : '14:00'}"></div></div></div>
        <div class="row2"><div class="field" id="bslotf"><label for="bslot">${esc(t.slot)}</label><select class="select" id="bslot">${[15, 20, 30, 45, 60, 90, 120].map((m) => `<option value="${m}"${(b?.slot_minutes || 30) === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div>
          <div class="field"><label for="bcap" id="bcapl"></label><input class="input tnum" type="number" id="bcap" min="1" max="20" value="${b?.capacity || 1}"></div></div>
        <p class="notice" id="bsum" style="margin:0 0 14px"></p>
        <div class="field"><label for="bnote">${esc(t.note)}</label><input class="input" id="bnote" maxlength="300" value="${esc(b?.note || '')}"></div>
        <p class="form-err" id="berr" role="alert"></p>
      </form>
      <div class="modal__f">${b ? `<button class="btn btn--danger spacer" type="button" id="bdel">${esc(L().common.delete)}</button>` : '<span class="spacer"></span>'}<button class="btn btn--ghost" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="blf" id="bsave">${esc(L().common.save)}</button></div>`);
    const mins = (hm) => { const [h, m] = (hm || '').split(':').map(Number); return h * 60 + m; };
    const sync = () => {
      const ok = (x) => st.kind !== 'operation' || OP_LOCATIONS.includes(x);
      if (!ok(st.branch)) st.branch = locs.find(ok) || st.branch;
      $('#blocs').innerHTML = locs.map((x) => `<button type="button" data-bloc="${x}" aria-pressed="${st.branch === x}"${ok(x) ? '' : ' disabled'}>${esc(L().clinics[x])}</button>`).join('');
      $$('#blocs [data-bloc]').forEach((x) => { x.onclick = () => { st.branch = x.dataset.bloc; sync(); }; });
      $('#blhint').textContent = st.kind === 'operation' ? L().outcome.opOnly : '';
      $('#bslotf').hidden = st.kind !== 'consultation';
      $('#bcapl').textContent = st.kind === 'consultation' ? t.capCons : t.capOp;
      const len = mins($('#be').value) - mins($('#bs').value); const cap = Math.max(1, Number($('#bcap').value) || 1);
      const n = st.kind === 'consultation' ? Math.floor(len / Number($('#bslot').value)) : 1;
      $('#bsum').textContent = len > 0 ? (st.kind === 'consultation' ? t.sumCons(n, n * cap) : t.sumOp(cap)) : L().errors.BAD_TIME;
    };
    $$('[data-bkind]').forEach((x) => { x.onclick = () => { st.kind = x.dataset.bkind; $$('[data-bkind]').forEach((y) => y.setAttribute('aria-pressed', String(y === x))); sync(); }; });
    ['#bs', '#be', '#bslot', '#bcap'].forEach((id) => { $(id).addEventListener('input', sync); $(id).addEventListener('change', sync); });
    sync();
    $('#blf').onsubmit = async (e) => {
      e.preventDefault(); $('#berr').textContent = '';
      if (!$('#bday').value || mins($('#be').value) <= mins($('#bs').value)) { $('#berr').textContent = L().errors.BAD_TIME; return; }
      $('#bsave').disabled = true;
      const { error } = await sb.rpc('crm_block_save', { p_id: b?.id || null, p_branch: st.branch, p_kind: st.kind, p_day: $('#bday').value, p_start: $('#bs').value, p_end: $('#be').value,
        p_slot_minutes: st.kind === 'consultation' ? Number($('#bslot').value) : null, p_capacity: Number($('#bcap').value), p_note: $('#bnote').value.trim() || null });
      $('#bsave').disabled = false;
      if (error) { $('#berr').textContent = await errText(error); return; }
      closeModal(); toast(L().common.saved); await refresh();
    };
    const del = $('#bdel');
    if (del) del.onclick = async () => {
      if (!window.confirm(t.delConfirm)) return;
      const { error } = await sb.rpc('crm_block_delete', { p_id: b.id });
      if (error) { $('#berr').textContent = await errText(error); return; }
      closeModal(); toast(t.deleted); await refresh();
    };
  }

  // ---------------------------------------------------------------- inbox: Messenger, Instagram Direct, WhatsApp
  // Conversations arrive through the signed Meta webhook; replies leave only through the inbox-send function
  // (session + team + Meta's 24-hour window checked on the server). Live updates via Supabase Realtime.
  const inboxOn = () => C.inbox === true || !!S.me?.is_owner;
  const CH_ICON = { messenger: '<span class="chb chb--fb">f</span>', instagram: '<span class="chb chb--ig">IG</span>', whatsapp: '<span class="chb chb--wa">WA</span>' };
  const CH_SOURCE = { messenger: 'facebook', instagram: 'instagram', whatsapp: 'whatsapp' };
  const CHAT_WINDOW = 24 * HOUR;
  const windowLeft = (c) => (c?.last_inbound_at ? CHAT_WINDOW - (Date.now() - Date.parse(c.last_inbound_at)) : -1);
  const convName = (c) => c.name || (c.username ? '@' + c.username : '') || c.phone || L().chat.unknown;
  if (!S.chat) S.chat = { open: null, msgs: [], filter: 'all', q: '', live: null };

  function startInboxLive() {
    if (!inboxOn() || C.realtime === false || S.chat.live) return;
    S.chat.live = sb.channel('crm-inbox')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'conversations' }, (p) => {
        const row = p.new && p.new.id ? p.new : null; if (!row) return;
        const i = S.convs.findIndex((c) => c.id === row.id); if (i >= 0) S.convs[i] = row; else S.convs.unshift(row);
        S.convs.sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
        updateBadges(); if (S.view === 'inbox') drawInboxList();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'messages' }, (p) => {
        const row = p.new && p.new.id ? p.new : null; if (!row || row.conversation_id !== S.chat.open) return;
        const i = S.chat.msgs.findIndex((m) => m.id === row.id); if (i >= 0) S.chat.msgs[i] = row; else S.chat.msgs.push(row);
        if (S.view === 'inbox') { drawThreadMsgs(); if (row.direction === 'in') sb.rpc('crm_inbox_read', { p_conversation: row.conversation_id }).then(() => {}); }
      })
      .subscribe();
  }
  function stopInboxLive() { if (S.chat?.live) { sb.removeChannel(S.chat.live); S.chat.live = null; } }
  async function goChat(id) {
    S.view = 'inbox'; S.chat.open = id; S.chat.msgs = null;
    $$('.tab').forEach((x) => (x.dataset.view === 'inbox' ? x.setAttribute('aria-current', 'page') : x.removeAttribute('aria-current')));
    renderView(); window.scrollTo(0, 0);
  }

  VIEWS.inbox = () => {
    const t = L().inbox;
    if (!inboxOn()) return { title: t.title, sub: t.sub, body: () => `<div class="panel soon"><div class="soon__icon">💬</div><h3 style="justify-content:center">${esc(t.soonTitle)}</h3><p>${esc(t.soon)}</p><div class="steps">${t.steps.map((s, i) => `<span>${i + 1}. ${esc(s)}</span>`).join('')}</div></div>` };
    const c = L().chat;
    return { title: t.title, sub: c.sub, body: () => `<div class="ibx${S.chat.open ? ' ibx--thread' : ''}">
        <section class="ibx__list panel" aria-label="${esc(c.list)}">
          <div class="ibx__tools"><input class="input" id="ibq" placeholder="${esc(L().common.search)}" value="${esc(S.chat.q)}">
            <div class="seg seg--sm ibx__filters" role="group">${['all', 'mine', 'unread', 'whatsapp', 'messenger', 'instagram'].map((f) => `<button type="button" data-ibf="${f}" aria-pressed="${S.chat.filter === f}">${esc(c.filters[f])}</button>`).join('')}</div></div>
          <div class="ibx__items" id="ibItems"></div></section>
        <section class="ibx__thread panel" id="ibThread"></section></div>`,
      bindBody: () => {
        $('#ibq').oninput = (e) => { S.chat.q = e.target.value; drawInboxList(); };
        $$('[data-ibf]').forEach((b) => { b.onclick = () => { S.chat.filter = b.dataset.ibf; $$('[data-ibf]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); drawInboxList(); }; });
        drawInboxList();
        if (S.chat.open) openConv(S.chat.open); else drawThread();   // always fresh messages when the tab opens
      } };
  };

  function drawInboxList() {
    const box = $('#ibItems'); if (!box) return;
    const c = L().chat; const q = S.chat.q.trim().toLowerCase(); const f = S.chat.filter;
    const list = S.convs.filter((x) => (f === 'all' || (f === 'mine' ? x.assigned_to === S.me.user_id : f === 'unread' ? x.unread > 0 : x.channel === f))
      && (!q || `${x.name || ''} ${x.username || ''} ${x.phone || ''} ${x.last_preview || ''}`.toLowerCase().includes(q)));
    box.innerHTML = list.map((x) => {
      const left = windowLeft(x);
      return `<button type="button" class="ibi${x.id === S.chat.open ? ' ibi--on' : ''}${x.unread ? ' ibi--new' : ''}" data-conv="${x.id}">
        ${CH_ICON[x.channel]}<span class="grow"><span class="t"><span class="nm">${esc(convName(x))}</span><span class="tm">${esc(ago(x.last_message_at))}</span></span>
        <span class="s">${x.last_direction === 'out' ? '↩ ' : ''}${esc(x.last_preview || '')}</span>
        <span class="m">${x.lead_id ? `<span class="chip">👤 ${esc(c.linked)}</span>` : ''}${x.assigned_to ? `<span class="chip">${esc(staffName(x.assigned_to).split(' ')[0])}</span>` : ''}${x.status === 'closed' ? `<span class="chip">${esc(c.closed)}</span>` : left > 0 ? '' : `<span class="chip chip--muted">⏱ ${esc(c.windowShort)}</span>`}</span></span>
        ${x.unread ? `<span class="ibi__n">${x.unread}</span>` : ''}</button>`;
    }).join('') || `<p class="empty">${esc(S.convs.length ? L().common.none : c.empty)}</p>`;
    $$('#ibItems [data-conv]').forEach((b) => { b.onclick = () => openConv(b.dataset.conv); });
  }

  async function openConv(id) {
    S.chat.open = id; S.chat.msgs = null;
    $('.ibx')?.classList.add('ibx--thread'); drawInboxList(); drawThread();
    const { data, error } = await sb.from('messages').select('*').eq('conversation_id', id).order('created_at', { ascending: true }).limit(500);
    if (S.chat.open !== id) return;
    if (error) { toast(await errText(error), true); return; }
    S.chat.msgs = data || [];
    const conv = S.convs.find((x) => x.id === id);
    if (conv?.unread) { conv.unread = 0; updateBadges(); drawInboxList(); const { error: re } = await sb.rpc('crm_inbox_read', { p_conversation: id }); if (re) console.warn('inbox read', re.message); }
    drawThread();
  }

  function drawThread() {
    const box = $('#ibThread'); if (!box) return;
    const c = L().chat; const conv = S.convs.find((x) => x.id === S.chat.open);
    if (!conv) { box.innerHTML = `<div class="ibx__empty"><div class="soon__icon">💬</div><p class="muted">${esc(c.pick)}</p></div>`; return; }
    const lead = conv.lead_id ? S.leads.find((l) => l.id === conv.lead_id) : null;
    const owners = S.staff.filter((s) => s.active && s.role !== 'doctor');
    box.innerHTML = `<header class="ibt__h">
        <button type="button" class="btn btn--ghost btn--sm ibt__back" id="ibBack">${S.lang === 'ar' ? '→' : '←'}</button>
        ${CH_ICON[conv.channel]}<div class="grow"><b>${esc(convName(conv))}</b><div class="muted" style="font-size:.82rem">${esc(c.ch[conv.channel])}${conv.phone ? ` · <span class="ltr">${esc(conv.phone)}</span>` : ''}${conv.username ? ` · <span class="ltr">@${esc(conv.username)}</span>` : ''}</div></div>
        ${lead ? `<button type="button" class="btn btn--outline btn--sm" id="ibLead">👤 ${esc(lead.name)}</button>` : `<button type="button" class="btn btn--primary btn--sm" id="ibLink">👤 ${esc(c.link)}</button>`}
      </header>
      <div class="ibt__bar"><label>${esc(c.assign)} <select class="select" id="ibOwner"><option value="">${esc(L().common.unassigned)}</option>${owners.map((s) => `<option value="${s.user_id}"${conv.assigned_to === s.user_id ? ' selected' : ''}>${esc(s.full_name || s.email)}</option>`).join('')}</select></label>
        <button type="button" class="btn btn--ghost btn--sm" id="ibStatus">${esc(conv.status === 'open' ? c.close : c.reopen)}</button></div>
      <div class="ibt__msgs" id="ibMsgs" aria-live="polite"></div>
      <div class="ibt__compose" id="ibCompose"></div>`;
    $('#ibBack').onclick = () => { S.chat.open = null; $('.ibx')?.classList.remove('ibx--thread'); drawInboxList(); drawThread(); };
    const il = $('#ibLead'); if (il) il.onclick = () => openLead(lead.id);
    const ik = $('#ibLink'); if (ik) ik.onclick = () => openChatLink(conv);
    $('#ibOwner').onchange = async (e) => {
      const { error } = await sb.rpc('crm_inbox_assign', { p_conversation: conv.id, p_user: e.target.value || null });
      if (error) return toast(await errText(error), true);
      conv.assigned_to = e.target.value || null; toast(L().common.saved); drawInboxList();
    };
    $('#ibStatus').onclick = async () => {
      const next = conv.status === 'open' ? 'closed' : 'open';
      const { error } = await sb.rpc('crm_inbox_status', { p_conversation: conv.id, p_status: next });
      if (error) return toast(await errText(error), true);
      conv.status = next; drawInboxList(); drawThread();
    };
    drawThreadMsgs(); drawComposer(conv);
  }

  const TICK = { sending: '⏳', sent: '✓', delivered: '✓✓', read: '✓✓', failed: '⚠' };
  async function drawThreadMsgs() {
    const box = $('#ibMsgs'); if (!box) return;
    const c = L().chat;
    if (S.chat.msgs === null) { box.innerHTML = `<p class="empty">${esc(L().common.loading)}</p>`; return; }
    const msgs = [...S.chat.msgs].sort((a, b) => a.created_at.localeCompare(b.created_at));
    await signInbox(msgs.filter((m) => m.media_path).map((m) => m.media_path));
    let lastDay = '';
    box.innerHTML = msgs.map((m) => {
      const day = new Date(m.created_at).toDateString(); const sep = day !== lastDay ? `<div class="ibm__day">${esc(fmtDate(m.created_at))}</div>` : ''; lastDay = day;
      const url = m.media_path ? S.urls.get('inbox:' + m.media_path)?.url : null;
      const media = !m.media_path ? (m.kind !== 'text' && !m.body ? `<span class="muted">${esc(c.kinds[m.kind] || c.kinds.other)}</span>` : '')
        : m.kind === 'image' || m.kind === 'sticker' ? `<a href="${esc(url || '#')}" target="_blank" rel="noopener noreferrer"><img class="ibm__img" src="${esc(url || '')}" alt="${esc(c.kinds.image)}" loading="lazy"></a>`
        : m.kind === 'audio' ? `<audio controls preload="none" src="${esc(url || '')}"></audio>`
        : m.kind === 'video' ? `<video controls preload="none" class="ibm__img" src="${esc(url || '')}"></video>`
        : `<a href="${esc(url || '#')}" target="_blank" rel="noopener noreferrer">📎 ${esc(c.kinds.file)}</a>`;
      return `${sep}<div class="ibm ibm--${m.direction}${m.status === 'failed' ? ' ibm--fail' : ''}">${media}${m.body ? `<div class="ibm__b">${esc(m.body)}</div>` : ''}
        <div class="ibm__f">${m.direction === 'out' ? `${esc(m.sent_name || '')} · ` : ''}<span class="ltr">${tzHM(new Date(m.created_at), Intl.DateTimeFormat().resolvedOptions().timeZone)}</span>${m.direction === 'out' ? ` <span class="ibm__st${m.status === 'read' ? ' ibm__st--read' : ''}" title="${esc(c.status[m.status] || m.status)}">${TICK[m.status] || ''}</span>` : ''}</div>
        ${m.status === 'failed' ? `<div class="ibm__err">${esc(c.failed)}${m.error ? ` — ${esc(m.error)}` : ''}</div>` : ''}</div>`;
    }).join('') || `<p class="empty">${esc(L().common.none)}</p>`;
    box.scrollTop = box.scrollHeight;
  }
  async function signInbox(paths) {
    const now = Date.now(); const need = [...new Set(paths)].filter((p) => !(S.urls.get('inbox:' + p)?.exp > now + 5 * MIN));
    for (let i = 0; i < need.length; i += 100) {
      const { data } = await sb.storage.from('inbox-media').createSignedUrls(need.slice(i, i + 100), 3600);
      (data || []).forEach((x) => { if (x.signedUrl) S.urls.set('inbox:' + x.path, { url: x.signedUrl, exp: now + 3600e3 }); });
    }
  }

  function drawComposer(conv) {
    const box = $('#ibCompose'); if (!box) return;
    const c = L().chat; const left = windowLeft(conv);
    if (left <= 0) { box.innerHTML = `<p class="notice">⏱ ${esc(c.windowClosed)}</p>`; return; }
    const max = { messenger: 2000, instagram: 1000, whatsapp: 4096 }[conv.channel];
    box.innerHTML = `<div class="ibc__win${left < 3 * HOUR ? ' bad' : ''}">⏱ ${esc(c.windowLeft(dur(left)))}</div>
      <form id="ibForm" class="ibc" novalidate><button type="button" class="btn btn--ghost btn--sm" id="ibAttach" title="${esc(c.attach)}" aria-label="${esc(c.attach)}">📎</button>
        <input type="file" id="ibFile" accept="image/jpeg,image/png,image/webp${conv.channel === 'instagram' ? '' : ',application/pdf'}" hidden>
        <textarea class="textarea" id="ibText" rows="2" maxlength="${max}" placeholder="${esc(c.placeholder)}"></textarea>
        <button type="submit" class="btn btn--primary" id="ibSend">${esc(c.send)}</button></form><p class="form-err" id="ibErr" role="alert"></p>`;
    const ta = $('#ibText');
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('#ibForm').requestSubmit(); } });
    $('#ibAttach').onclick = () => $('#ibFile').click();
    $('#ibFile').onchange = async (e) => {
      const f = e.target.files?.[0]; e.target.value = ''; if (!f) return;
      $('#ibErr').textContent = '';
      let blob = f, ext = 'pdf', type = 'application/pdf';
      try {
        if (f.type === 'application/pdf') { if (f.size > 16 * 1024 * 1024) throw new Error('tooLarge'); }
        else ({ blob, ext, type } = await prepImage(f));
      } catch (err) { $('#ibErr').textContent = L().photosView.errors?.[err.message] || c.badFile; return; }
      const path = `${conv.id}/out/${crypto.randomUUID()}.${ext}`;
      $('#ibSend').disabled = true;
      const { error } = await sb.storage.from('inbox-media').upload(path, blob, { contentType: type, upsert: false });
      if (error) { $('#ibSend').disabled = false; $('#ibErr').textContent = await errText(error); return; }
      await sendChat(conv, { media_path: path });
      $('#ibSend').disabled = false;
    };
    $('#ibForm').onsubmit = async (e) => {
      e.preventDefault(); const text = ta.value.trim(); if (!text) return;
      $('#ibSend').disabled = true;
      const ok = await sendChat(conv, { text });
      $('#ibSend').disabled = false;
      if (ok) { ta.value = ''; ta.focus(); }
    };
  }
  async function sendChat(conv, payload) {
    $('#ibErr').textContent = '';
    const { error } = await sb.functions.invoke('inbox-send', { body: { conversation_id: conv.id, ...payload } });
    if (error) { $('#ibErr').textContent = await errText(error); }
    // Show the stored message (also arrives live) and the latest statuses.
    const { data } = await sb.from('messages').select('*').eq('conversation_id', conv.id).order('created_at', { ascending: true }).limit(500);
    if (S.chat.open === conv.id && data) { S.chat.msgs = data; drawThreadMsgs(); }
    return !error;
  }

  // Link a conversation to a client file: pick an existing client, or create one (name + phone).
  function openChatLink(conv) {
    const c = L().chat;
    const cands = () => { const q = ($('#clq')?.value || '').trim().toLowerCase(); return S.leads.filter((l) => l.status !== 'cold' && (!q || `${l.name} ${l.phone}`.toLowerCase().includes(q))).slice(0, 30); };
    openModal(`<div class="modal__h"><div><h2>👤 ${esc(c.linkTitle)}</h2><p>${esc(convName(conv))} · ${esc(c.ch[conv.channel])}</p></div></div>
      <div class="modal__b"><div class="field"><label for="clq">${esc(c.findClient)}</label><input class="input" id="clq" placeholder="${esc(L().common.search)}" value="${esc(conv.phone || '')}"></div>
        <div class="list" id="clList" style="max-height:240px;overflow:auto"></div>
        <div class="sec-t mt">${esc(c.orNew)}</div>
        <form id="clNew" novalidate><div class="row2"><div class="field"><label for="cln">${esc(L().addLead.name)}</label><input class="input" id="cln" value="${esc(conv.name || '')}" maxlength="120"></div>
          <div class="field"><label for="clp">${esc(L().addLead.phone)}</label><input class="input ltr" id="clp" dir="ltr" inputmode="tel" value="${esc(conv.phone || '')}" placeholder="01xxxxxxxxx"></div></div>
          <p class="form-err" id="clErr" role="alert"></p><button class="btn btn--primary" type="submit">+ ${esc(c.createLink)}</button></form></div>
      <div class="modal__f"><button class="btn btn--ghost" type="button" data-close>${esc(L().common.close)}</button></div>`);
    const draw = () => {
      $('#clList').innerHTML = cands().map((l) => `<button type="button" class="li" data-cl="${l.id}"><span class="avatar">${esc(initials(l.name))}</span><span class="grow"><span class="t">${esc(l.name)}</span><span class="s ltr">${esc(l.phone)}</span></span></button>`).join('') || `<p class="empty">${esc(L().common.none)}</p>`;
      $$('#clList [data-cl]').forEach((b) => { b.onclick = () => link(b.dataset.cl); });
    };
    const link = async (leadId) => {
      const { error } = await sb.rpc('crm_inbox_link', { p_conversation: conv.id, p_lead: leadId });
      if (error) { $('#clErr').textContent = await errText(error); return; }
      conv.lead_id = leadId; closeModal(); toast(c.linked); await refresh({ quiet: true }); drawThread(); drawInboxList();
    };
    $('#clq').oninput = draw; draw();
    $('#clNew').onsubmit = async (e) => {
      e.preventDefault(); $('#clErr').textContent = '';
      const phone = addPhone($('#clp').value); const name = $('#cln').value.trim();
      if (name.length < 2) { $('#clErr').textContent = L().errors.BAD_NAME || L().errors.generic; return; }
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) { $('#clErr').textContent = L().errors.BAD_PHONE || L().errors.generic; return; }
      const { data, error } = await sb.rpc('crm_create_lead', { p_name: name, p_phone: phone, p_source: CH_SOURCE[conv.channel], p_branch: conv.branch === 'unsure' ? null : conv.branch });
      if (error) { $('#clErr').textContent = await errText(error); return; }
      if (!data?.id) { $('#clErr').textContent = L().addLead.dupHidden || L().errors.generic; return; }
      await refresh({ quiet: true }); link(data.id);
    };
  }

  // ---------------------------------------------------------------- ad campaigns
  VIEWS.campaigns = () => {
    const t = L().campaignsView;
    return { title: t.title, sub: t.sub, actions: isAdmin() ? `<button class="btn btn--primary btn--sm" id="newCamp">+ ${esc(t.add)}</button>` : '',
      bind: () => { const b = $('#newCamp'); if (b) b.onclick = () => openCampaign(null); },
      body: () => {
        const rows = S.report.slice().sort((a, b) => b.leads - a.leads);
        const tot = rows.reduce((s, r) => ({ spend: s.spend + Number(r.spend), leads: s.leads + r.leads, booked: s.booked + r.booked, revenue: s.revenue + Number(r.revenue) }), { spend: 0, leads: 0, booked: 0, revenue: 0 });
        const organic = S.leads.filter((l) => !l.campaign_id && !['partial', 'spam'].includes(l.status));
        const kpi = (lab, num) => `<div class="kpi"><div class="lab">${esc(lab)}</div><div class="num tnum">${esc(num)}</div></div>`;
        const roas = (rev, spend) => (spend > 0 ? (rev / spend).toFixed(1) + '×' : '—');
        return `<div class="kpis">${kpi(t.spend, money(tot.spend))}${kpi(t.leads, tot.leads)}${kpi(t.booked, tot.booked)}${kpi(t.cpl, tot.leads ? money(tot.spend / tot.leads) : '—')}${kpi(t.cpb, tot.booked ? money(tot.spend / tot.booked) : '—')}${kpi(t.revenue, money(tot.revenue))}${kpi(t.roas, roas(tot.revenue, tot.spend))}</div>
          <div class="tablewrap"><table><thead><tr><th>${esc(t.name)}</th><th>${esc(t.channel)}</th><th class="num-cell">${esc(t.spend)}</th><th class="num-cell">${esc(t.leads)}</th><th class="num-cell">${esc(t.qualified)}</th><th class="num-cell">${esc(t.booked)}</th><th class="num-cell">${esc(t.cpl)}</th><th class="num-cell">${esc(t.cpb)}</th><th class="num-cell">${esc(t.revenue)}</th><th class="num-cell">${esc(t.roas)}</th></tr></thead><tbody>
          ${rows.map((r) => { const ro = Number(r.spend) > 0 ? Number(r.revenue) / Number(r.spend) : null; return `<tr${isAdmin() ? ` data-camp="${r.id}"` : ''}><td><b>${esc(r.name)}</b>${r.active ? '' : ` <span class="chip">${esc(L().teamView.inactive)}</span>`}<div class="muted"><span class="ltr">${esc(r.utm_campaign || '')}</span></div></td><td>${esc(L().channels[r.channel] || r.channel)}</td><td class="num-cell">${esc(money(r.spend, r.currency))}</td><td class="num-cell">${r.leads}</td><td class="num-cell">${r.qualified}</td><td class="num-cell"><b>${r.booked}</b></td><td class="num-cell">${r.leads ? esc(money(r.spend / r.leads, r.currency)) : '—'}</td><td class="num-cell">${r.booked ? esc(money(r.spend / r.booked, r.currency)) : '—'}</td><td class="num-cell">${Number(r.revenue) ? esc(money(r.revenue, r.currency)) : '—'}</td><td class="num-cell ${ro == null ? '' : ro >= 1 ? 'good' : 'bad'}">${ro == null ? '—' : ro.toFixed(1) + '×'}</td></tr>`; }).join('')}
          <tr><td><b>${esc(t.noCampaign)}</b></td><td>${esc(t.organic)}</td><td class="num-cell">—</td><td class="num-cell">${organic.length}</td><td class="num-cell">${organic.filter((l) => ['qualified', 'booked'].includes(l.status)).length}</td><td class="num-cell"><b>${organic.filter((l) => l.status === 'booked').length}</b></td><td class="num-cell">—</td><td class="num-cell">—</td><td class="num-cell">${esc(money(organic.filter((l) => l.status === 'booked').reduce((s, l) => s + Number(l.revenue || 0), 0)))}</td><td class="num-cell">—</td></tr>
          </tbody></table></div>${rows.length ? '' : `<p class="empty">${esc(t.empty)}</p>`}`;
      },
      bindBody: () => { $$('#vbody [data-camp]').forEach((el) => { el.onclick = () => openCampaign(S.campaigns.find((c) => c.id === el.dataset.camp)); }); } };
  };
  function openCampaign(c) {
    const t = L().campaignsView;
    const v = c || { name: '', channel: 'instagram', utm_campaign: '', branch: '', starts_on: '', ends_on: '', spend: 0, currency: C.currency, active: true, notes: '' };
    const link = (code, ch, lang) => `${C.siteUrl}/${lang}/?utm_source=${encodeURIComponent(ch)}&utm_medium=paid&utm_campaign=${encodeURIComponent(code)}`;
    openModal(`<div class="modal__h"><div><h2>${esc(c ? c.name : t.add)}</h2></div></div>
      <form class="modal__b" id="campf" novalidate>
        <div class="field"><label for="cn">${esc(t.name)}</label><input class="input" id="cn" value="${esc(v.name)}" maxlength="120" required></div>
        <div class="row2"><div class="field"><label for="cch">${esc(t.channel)}</label><select class="select" id="cch">${Object.keys(L().channels).map((k) => `<option value="${k}"${v.channel === k ? ' selected' : ''}>${esc(L().channels[k])}</option>`).join('')}</select></div>
          <div class="field"><label for="cbr">${esc(L().lead.clinic)}</label><select class="select" id="cbr"><option value="">${esc(L().common.allClinics)}</option>${liveGroups().map((b) => `<option value="${b}"${groupOf(v.branch) === b ? ' selected' : ''}>${esc(L().clinicShort[b])}</option>`).join('')}</select></div></div>
        <div class="field"><label for="ccode">${esc(t.code)}</label><input class="input ltr" id="ccode" dir="ltr" value="${esc(v.utm_campaign || '')}" pattern="[A-Za-z0-9._-]{1,80}"><span class="hint">${esc(t.codeHint)}</span></div>
        <div class="row2"><div class="field"><label for="cs">${esc(t.start)}</label><input class="input" id="cs" type="date" value="${esc(v.starts_on || '')}"></div><div class="field"><label for="ce">${esc(t.end)}</label><input class="input" id="ce" type="date" value="${esc(v.ends_on || '')}"></div></div>
        <div class="row2"><div class="field"><label for="csp">${esc(t.spend)}</label><input class="input tnum" id="csp" type="number" min="0" step="1" value="${esc(v.spend)}"></div><div class="field"><label for="ccur">${esc(t.currency)}</label><select class="select" id="ccur">${['EGP', 'EUR', 'USD', 'TRY', 'GBP', 'SAR', 'AED'].map((k) => `<option${v.currency === k ? ' selected' : ''}>${k}</option>`).join('')}</select></div></div>
        <label class="chk"><input type="checkbox" id="cact"${v.active ? ' checked' : ''}> ${esc(t.active)}</label>
        <div class="field mt"><label for="cno">${esc(t.notes)}</label><textarea class="textarea" id="cno" maxlength="2000">${esc(v.notes || '')}</textarea></div>
        <div class="field" id="linkbox"></div>
        <p class="form-err" id="cerr" role="alert"></p>
      </form>
      <div class="modal__f">${c ? `<button class="btn btn--danger btn--sm spacer" id="cdel" type="button">${esc(L().common.delete)}</button>` : '<span class="spacer"></span>'}<button class="btn btn--ghost" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="campf">${esc(L().common.save)}</button></div>`);
    const showLink = () => {
      const code = $('#ccode').value.trim(); const ch = $('#cch').value;
      $('#linkbox').innerHTML = code && /^[A-Za-z0-9._-]{1,80}$/.test(code) ? `<span class="k">${esc(t.link)}</span>${['ar', 'en'].map((lg) => `<div class="row2" style="grid-template-columns:1fr auto;align-items:center"><input class="input ltr" dir="ltr" readonly value="${esc(link(code, ch, lg))}"><button class="btn btn--ghost btn--sm" type="button" data-copy="${esc(link(code, ch, lg))}">${esc(L().common.copy)} ${lg.toUpperCase()}</button></div>`).join('')}<span class="hint">${esc(t.linkHint)}</span>` : '';
      $$('#linkbox [data-copy]').forEach((b) => { b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => toast(L().common.copied)); });
    };
    $('#ccode').oninput = showLink; $('#cch').onchange = showLink; showLink();
    $('#campf').onsubmit = async (e) => {
      e.preventDefault();
      const row = { name: $('#cn').value.trim(), channel: $('#cch').value, branch: $('#cbr').value || null, utm_campaign: $('#ccode').value.trim() || null, starts_on: $('#cs').value || null, ends_on: $('#ce').value || null, spend: Number($('#csp').value || 0), currency: $('#ccur').value, active: $('#cact').checked, notes: $('#cno').value.trim() || null };
      if (row.name.length < 2) { $('#cerr').textContent = L().errors.BAD_NAME; return; }
      if (row.utm_campaign && !/^[A-Za-z0-9._-]{1,80}$/.test(row.utm_campaign)) { $('#cerr').textContent = t.codeHint; return; }
      const q = c ? sb.from('campaigns').update(row).eq('id', c.id) : sb.from('campaigns').insert(row);
      const { error } = await q;
      if (error) { $('#cerr').textContent = await errText(error); return; }
      closeModal(); toast(L().common.saved); refresh();
    };
    const del = $('#cdel'); if (del) del.onclick = async () => { const { error } = await sb.from('campaigns').delete().eq('id', c.id); if (error) return toast(await errText(error), true); closeModal(); refresh(); };
  }

  // ---------------------------------------------------------------- team (admin)
  VIEWS.team = () => {
    const t = L().teamView;
    return { title: t.title, sub: t.sub, actions: `<button class="btn btn--primary btn--sm" id="newStaff">+ ${esc(t.add)}</button>`,
      bind: () => { $('#newStaff').onclick = () => openStaff(null); },
      body: () => `<div class="tablewrap"><table><thead><tr><th>${esc(t.name)}</th><th>${esc(t.email)}</th><th>${esc(t.role)}</th><th>${esc(t.branch)}</th><th>${esc(t.active)}</th></tr></thead><tbody>${S.staff.map((s) => `<tr data-staff="${s.user_id}"><td><span class="avatar">${esc(initials(s.full_name || s.email))}</span> <b>${esc(s.full_name || '—')}</b>${s.can_schedule ? ` <span class="chip">📅 ${esc(t.schedBadge)}</span>` : ''}${C.mailboxConfirm && s.email_verified === false ? ` <span class="chip">✉ ${esc(t.emailPending)}</span>` : ''}${s.user_id === S.me.user_id ? ` <span class="chip">${esc(L().common.you)}</span>` : ''}</td><td class="ltr">${esc(s.email || '')}${isAdmin() ? `<div class="muted" style="font-size:.8rem">🔑 ${s.backup_email ? `${esc(s.backup_email)}${s.backup_verified ? ' ✓' : ` (${esc(t.backupUnverified)})`}` : esc(t.noBackup)}</div>` : ''}</td><td>${esc(L().roles[s.role])}</td><td>${esc(s.branch ? L().clinicShort[s.branch] : t.allBranches)}</td><td>${s.active ? `<span class="good">${esc(t.active)}</span>` : `<span class="bad">${esc(t.inactive)}</span>`}</td></tr>`).join('')}</tbody></table></div>`,
      bindBody: () => { $$('#vbody [data-staff]').forEach((el) => { el.onclick = () => openStaff(S.staff.find((s) => s.user_id === el.dataset.staff)); }); } };
  };
  async function adminCall(body) {
    const { data, error } = await sb.functions.invoke('crm-admin', { body });
    if (error) throw error;
    return data;
  }
  function showTempPassword(pw, title) {
    const t = L().teamView;
    openModal(`<div class="modal__h"><div><h2>${esc(title)}</h2><p>${esc(t.tempTitle)}</p></div></div><div class="modal__b"><p>${esc(t.tempSub)}</p><div class="temp-pw" id="tpw">${esc(pw)}</div></div><div class="modal__f"><button class="btn btn--ghost" id="tcopy" type="button">${esc(L().common.copy)}</button><button class="btn btn--primary" type="button" data-close>${esc(L().common.close)}</button></div>`);
    $('#tcopy').onclick = () => navigator.clipboard?.writeText(pw).then(() => toast(L().common.copied));
  }
  function openStaff(s) {
    const t = L().teamView; const self = s && s.user_id === S.me.user_id;
    openModal(`<div class="modal__h"><div><h2>${esc(s ? (s.full_name || s.email) : t.add)}</h2></div></div>
      <form class="modal__b" id="stf" novalidate>
        <div class="field"><label for="sn">${esc(t.name)}</label><input class="input" id="sn" value="${esc(s?.full_name || '')}" maxlength="80"></div>
        <div class="field"><label for="se">${esc(t.email)}</label><input class="input ltr" id="se" type="email" dir="ltr" autocomplete="off" value="${esc(s?.email || '')}">${s ? `<span class="hint">${esc(t.emailHint)}</span>` : ''}</div>
        <div class="row2"><div class="field"><label for="sr">${esc(t.role)}</label><select class="select" id="sr"${self ? ' disabled' : ''}>${['coordinator', 'doctor', 'admin'].map((r) => `<option value="${r}"${(s?.role || 'coordinator') === r ? ' selected' : ''}>${esc(L().roles[r])}</option>`).join('')}</select></div>
          <div class="field"><label for="sbr">${esc(t.branch)}</label><select class="select" id="sbr"><option value="">${esc(t.allBranches)}</option>${liveGroups().map((b) => `<option value="${b}"${groupOf(s?.branch) === b || (!s && b === GROUPS[0]) ? ' selected' : ''}>${esc(L().clinics[b])}</option>`).join('')}</select></div></div>
        <p class="hint" style="margin:-6px 0 12px">${esc(t.branchHint)}</p>
        <label class="chk" style="margin-bottom:4px"><input type="checkbox" id="ssch"${s?.can_schedule ? ' checked' : ''}> 📅 ${esc(t.canSchedule)}</label><p class="hint" style="margin:0 0 12px">${esc(t.canScheduleHint)}</p>
        <label class="chk" style="margin-bottom:4px"><input type="checkbox" id="sprev"${s?.can_see_previous ? ' checked' : ''}> 🗂 ${esc(t.canPrevious)}</label><p class="hint" style="margin:0 0 12px">${esc(t.canPreviousHint)}</p>
        ${s ? '' : `<div class="field"><label for="sph">${esc(t.phone)}</label><input class="input ltr" id="sph" dir="ltr" placeholder="+20…"></div>`}
        <p class="form-err" id="serr" role="alert"></p>
      </form>
      <div class="modal__f">${s && !self ? `<button class="btn btn--danger btn--sm" type="button" id="sact">${esc(s.active ? t.deactivate : t.activate)}</button><button class="btn btn--ghost btn--sm spacer" type="button" id="sreset">${esc(t.reset)}</button>` : '<span class="spacer"></span>'}<button class="btn btn--ghost" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="stf">${esc(L().common.save)}</button></div>`);
    // Only admins may have "all branches"; coordinators and doctors belong to exactly one branch.
    const syncBranch = () => { const admin = $('#sr').value === 'admin'; const all = $('#sbr option[value=""]'); all.disabled = !admin; if (!admin && !$('#sbr').value) $('#sbr').value = liveGroups()[0]; };
    $('#sr').addEventListener('change', syncBranch); syncBranch();
    $('#stf').onsubmit = async (e) => {
      e.preventDefault();
      if ($('#sr').value !== 'admin' && !$('#sbr').value) { $('#serr').textContent = L().errors.BRANCH_REQUIRED; return; }
      try {
        if (s) {
          const newEmail = $('#se').value.trim().toLowerCase();
          await adminCall({ action: 'update', user_id: s.user_id, full_name: $('#sn').value.trim(), ...(self ? {} : { role: $('#sr').value }), branch: $('#sbr').value || null, can_schedule: $('#ssch').checked, can_see_previous: $('#sprev').checked, ...(newEmail && newEmail !== (s.email || '').toLowerCase() ? { email: newEmail } : {}) });
          closeModal(); toast(L().common.saved); refresh();
        } else {
          const r = await adminCall({ action: 'create', email: $('#se').value.trim(), full_name: $('#sn').value.trim(), role: $('#sr').value, branch: $('#sbr').value || null, phone: $('#sph').value.trim() || null, can_schedule: $('#ssch').checked, can_see_previous: $('#sprev').checked });
          await refresh(); showTempPassword(r.temp_password, t.created);
        }
      } catch (err) { $('#serr').textContent = await errText(err); }
    };
    const act = $('#sact'); if (act) act.onclick = async () => { try { await adminCall({ action: 'update', user_id: s.user_id, active: !s.active }); closeModal(); refresh(); } catch (err) { $('#serr').textContent = await errText(err); } };
    const rs = $('#sreset'); if (rs) rs.onclick = async () => { try { const r = await adminCall({ action: 'reset_password', user_id: s.user_id }); showTempPassword(r.temp_password, s.full_name || s.email); } catch (err) { $('#serr').textContent = await errText(err); } };
  }

  // ---------------------------------------------------------------- settings (admin)
  VIEWS.settings = () => {
    const t = L().settingsView;
    return { title: t.title, sub: t.sub, body: () => `${reportsPanel()}<div class="grid grid--2">${liveClinics().filter((c) => c.scheduling !== 'blocks').map((c) => {
      const hrs = (wd) => S.hours.find((h) => h.branch === c.branch && h.weekday === wd);
      const closures = S.closures.filter((x) => x.branch === c.branch);
      return `<form class="panel" data-clinic="${c.branch}"><h3>${esc(S.lang === 'ar' ? c.name_ar : c.name_en)}<span class="ct ltr">${esc(c.timezone)}</span></h3>
        <div class="row2"><div class="field"><label>${esc(t.slot)}</label><select class="select" name="slot">${[15, 30, 45, 60, 90, 120].map((m) => `<option${c.slot_minutes === m ? ' selected' : ''}>${m}</option>`).join('')}</select></div><div class="field"><label>${esc(t.capacity)}</label><input class="input tnum" name="capacity" type="number" min="1" max="20" value="${c.capacity}"></div></div>
        <div class="sec-t">${esc(t.hours)}</div>
        <table class="hours"><tbody>${[1, 2, 3, 4, 5, 6, 0].map((wd) => { const h = hrs(wd); return `<tr><td><label class="chk"><input type="checkbox" name="open-${wd}"${h ? ' checked' : ''}> ${esc(L().weekdays[wd])}</label></td><td><input class="input ltr tnum" type="time" name="opens-${wd}" value="${h ? h.opens.slice(0, 5) : '09:00'}" aria-label="${esc(t.opens)}"></td><td><input class="input ltr tnum" type="time" name="closes-${wd}" value="${h ? h.closes.slice(0, 5) : '18:00'}" aria-label="${esc(t.closes)}"></td></tr>`; }).join('')}</tbody></table>
        <div class="toolbar" style="margin:12px 0 18px"><button class="btn btn--primary btn--sm" type="submit">${esc(L().common.save)}</button></div>
        <div class="sec-t">${esc(t.closures)}</div>
        <div class="list">${closures.map((x) => `<div class="li"><span class="grow"><span class="t">${esc(fmtLongDay(x.day))}</span><span class="s">${esc(x.reason || '')}</span></span><button class="btn btn--danger btn--sm" type="button" data-del-closure="${x.id}">${esc(L().common.delete)}</button></div>`).join('') || `<p class="empty">${esc(t.noClosures)}</p>`}</div>
        <div class="row2 mt" style="grid-template-columns:auto 1fr auto;align-items:end"><input class="input" type="date" name="cday" aria-label="${esc(t.addClosure)}"><input class="input" name="creason" placeholder="${esc(t.reason)}" maxlength="200"><button class="btn btn--ghost btn--sm" type="button" data-add-closure>${esc(t.addClosure)}</button></div>
      </form>`;
    }).join('')}</div>`,
    bindBody: () => {
      $$('#vbody [data-fb-done]').forEach((b) => {
        b.onclick = async () => {
          const done = b.dataset.fbDone === '1';
          const { error } = await sb.from('crm_feedback').update({ done_at: done ? null : new Date().toISOString() }).eq('id', b.dataset.fb);
          if (error) return toast(await errText(error), true);
          await refresh();
        };
      });
      $$('#vbody form[data-clinic]').forEach((f) => {
        const branch = f.dataset.clinic;
        f.onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(f);
          const { error: e1 } = await sb.from('clinics').update({ slot_minutes: Number(fd.get('slot')), capacity: Math.max(1, Math.min(20, Number(fd.get('capacity')))) }).eq('branch', branch);
          if (e1) return toast(await errText(e1), true);
          const up = [], del = [];
          for (const wd of [0, 1, 2, 3, 4, 5, 6]) {
            if (fd.get('open-' + wd)) {
              const o = fd.get('opens-' + wd), c = fd.get('closes-' + wd);
              if (!o || !c || c <= o) return toast(L().errors.generic, true);
              up.push({ branch, weekday: wd, opens: o, closes: c });
            } else del.push(wd);
          }
          const r1 = up.length ? await sb.from('clinic_hours').upsert(up, { onConflict: 'branch,weekday' }) : { error: null };
          const r2 = del.length ? await sb.from('clinic_hours').delete().eq('branch', branch).in('weekday', del) : { error: null };
          if (r1.error || r2.error) return toast(await errText(r1.error || r2.error), true);
          toast(L().common.saved); refresh();
        };
        $$('[data-del-closure]', f).forEach((b) => { b.onclick = async () => { const { error } = await sb.from('clinic_closures').delete().eq('id', b.dataset.delClosure); if (error) return toast(await errText(error), true); refresh(); }; });
        $('[data-add-closure]', f).onclick = async () => {
          const day = f.elements.cday.value; if (!day) return;
          const { error } = await sb.from('clinic_closures').insert({ branch, day, reason: f.elements.creason.value.trim() || null });
          if (error) return toast(await errText(error), true);
          refresh();
        };
      });
    } };
  };

  // ---------------------------------------------------------------- lead drawer
  async function openLead(id) {
    S.open = id; S.events = [];
    renderDrawer(true);
    await loadLeadDetail();
    if (S.open === id) renderDrawer();
  }
  async function loadLeadDetail() {
    const l = S.leads.find((x) => x.id === S.open); if (!l) return;
    const { data: ev } = await sb.from('lead_events').select('*').eq('lead_id', l.id).order('created_at', { ascending: false }).limit(200);
    S.events = ev || [];
    await signPaths(photoItems(l).map((x) => x.path));
  }
  function closeDrawer() {
    S.open = null;
    const d = $('#drawer'), s = $('#scrim');
    if (d) { d.classList.remove('open'); setTimeout(() => d.remove(), 280); }
    if (s) { s.classList.remove('open'); setTimeout(() => s.remove(), 220); }
  }
  function renderDrawer(loading = false) {
    const l = S.leads.find((x) => x.id === S.open); if (!l) return closeDrawer();
    const t = L().lead;
    let d = $('#drawer'), s = $('#scrim');
    if (!d) {
      s = document.createElement('div'); s.className = 'scrim'; s.id = 'scrim'; s.onclick = closeDrawer; document.body.appendChild(s);
      d = document.createElement('aside'); d.className = 'drawer'; d.id = 'drawer'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); document.body.appendChild(d);
      requestAnimationFrame(() => { s.classList.add('open'); d.classList.add('open'); });
    }
    const appts = S.appts.filter((a) => a.lead_id === l.id).sort((a, b) => Date.parse(b.starts_at) - Date.parse(a.starts_at));
    const sla = slaInfo(l);
    const camp = S.campaigns.find((c) => c.id === l.campaign_id);
    const canAssign = S.staff.filter((x) => x.active && x.role !== 'doctor' && (x.role === 'admin' || x.branch === groupOf(l.branch)));
    const ans = Object.entries(l.answers || {}).filter(([k]) => k !== 'import').map(([k, v]) => `<dt>${esc(L().answers[k] || k.replace(/^q_/, '').replace(/_/g, ' '))}</dt><dd>${esc(L().answers[v] || (typeof v === 'string' ? v.replace(/^norwood-/, 'Norwood ').replace(/^ludwig-/, 'Ludwig ') : JSON.stringify(v)))}</dd>`).join('');
    const phoneDigits = (l.phone || '').replace(/[^\d]/g, '');
    const items = photoItems(l);
    d.innerHTML = `<div class="dr__h"><div class="dr__top"><div><div class="dr__nm">${flag(l.country)} ${esc(l.name)}</div><div class="dr__sub">${esc(svcName(l.service))} · ${esc(L().clinics[l.branch])}</div></div><button class="dr__x" id="drx" aria-label="${esc(L().common.close)}">✕</button></div>
        <div class="dr__actions"><a class="btn btn--primary btn--sm" id="callBtn" href="tel:${esc(l.phone)}">${ICON.phone}${esc(t.call)}</a><a class="btn btn--wa btn--sm" href="https://wa.me/${esc(phoneDigits)}" target="_blank" rel="noopener noreferrer">${ICON.wa}${esc(t.whatsapp)}</a>${isDoctor() || l.status === 'cold' ? '' : `<button class="btn btn--outline btn--sm" id="logBtn">${ICON.log}${esc(t.logOutcome)}</button>`}${S.convs.some((c) => c.lead_id === l.id) ? `<button class="btn btn--outline btn--sm" id="chatBtn">💬 ${esc(L().chat.openChat)}</button>` : ''}</div></div>
      <div class="dr__b">
        <div class="stages" aria-label="${esc(L().requestsView.colStage)}">${['new', 'contacted', 'qualified', 'booked', 'lost'].map((st) => `<span class="stage" style="--c:${stageColor(st)}"${l.status === st ? ' aria-current="step"' : ''}>${esc(L().stages[st])}</span>`).join('')}${l.status === 'partial' ? `<span class="stage" style="--c:var(--s-partial)" aria-current="step">${esc(L().stages.partial)}</span>` : ''}</div>
        ${isDoctor() ? `<p class="notice">🩺 ${esc(t.doctorView)}</p>` : ''}
        ${lossPanel(l)}
        ${l.noshow_at && l.status !== 'cold' ? `<p class="notice notice--bad">${esc(L().attend.noshowBanner(fmtDT(l.noshow_at)))}</p>` : ''}
        ${clientPanel(l)}
        ${postopPanel(l)}
        ${isAdmin() && (!GROUPS.includes(l.branch) || !S.staff.some((x) => x.active && x.role === 'coordinator' && x.branch === l.branch)) ? `<p class="notice">🏷 ${esc(t.adminQueue)}</p>` : ''}
        ${isAdmin() ? `<div class="field" style="margin:0"><label for="mvbr">${esc(t.moveBranch)}</label><select class="select" id="mvbr">${liveGroups().includes(l.branch) ? '' : `<option value="" selected>${esc(L().clinics[l.branch])}</option>`}${liveGroups().map((b) => `<option value="${b}"${l.branch === b ? ' selected' : ''}>${esc(L().clinics[b])}</option>`).join('')}</select></div>` : ''}
        ${sla ? `<div><span class="sla sla--${sla.cls}">⏱ ${esc(t.sla)}: ${esc(sla.txt)}</span></div>` : ''}
        <div class="panel"><div class="dl">
          <div><div class="k">${esc(t.phone)}</div><div class="v ltr tnum">${esc(l.phone)}</div></div>
          <div><div class="k">${esc(t.email)}</div><div class="v ltr">${esc(l.email || '—')}</div></div>
          <div><div class="k">${esc(t.country)}</div><div class="v">${flag(l.country)} ${esc(l.country || '—')} · ${esc((l.lang || '').toUpperCase())}</div></div>
          <div><div class="k">${esc(t.month)}</div><div class="v ltr">${esc(l.preferred_month || '—')}</div></div>
          <div><div class="k">${esc(t.age)} / ${esc(t.gender)}</div><div class="v"><span class="ltr">${esc(l.age_range || '—')}</span> · ${esc(l.gender ? t[l.gender] || l.gender : '—')}</div></div>
          <div><div class="k">${esc(t.value)}</div><div class="v tnum">${esc(money(l.estimated_value))}</div></div>
          <div><div class="k">${esc(t.followUp)}</div><div class="v">${l.next_follow_up ? esc(fmtDT(l.next_follow_up)) : '—'}</div></div>
          <div><div class="k">${esc(t.attempts)} · ${esc(t.firstResponse)}</div><div class="v">${l.contact_attempts || 0} · ${l.first_response_at ? esc(dur(Date.parse(l.first_response_at) - Date.parse(l.created_at))) : esc(t.notYet)}</div></div>
          <div><div class="k">${esc(t.source)}</div><div class="v">${esc(L().sources[l.source] || l.source)}${l.attribution?.utm_source ? ` · <span class="ltr">${esc(l.attribution.utm_source)}/${esc(l.attribution.utm_campaign || '')}</span>` : ''}</div></div>
          ${windowInfo(l)}
          <div><div class="k">${esc(t.created)}</div><div class="v">${esc(fmtDT(l.created_at))}</div></div>
          <div><div class="k">${esc(t.consent)}</div><div class="v ${l.consent_given ? 'good' : 'muted'}">${l.consent_given ? '✓ ' + esc(t.consentOk) + (l.consent_version ? ` (${esc(l.consent_version)})` : '') : esc(t.consentNo)}</div></div>
          ${l.lost_reason ? `<div><div class="k">${esc(t.lostReason)}</div><div class="v">${esc(L().lostReasons[l.lost_reason] || l.lost_reason)}</div></div>` : ''}
        </div>
        <div class="row2 mt"><div class="field" style="margin:0"><label for="own">${esc(t.owner)}</label><select class="select" id="own"${isDoctor() ? ' disabled' : ''}><option value="">${esc(L().common.unassigned)}</option>${canAssign.map((x) => `<option value="${x.user_id}"${l.assigned_to === x.user_id ? ' selected' : ''}>${esc(x.full_name || x.email || '—')}</option>`).join('')}</select></div>
          <div class="field" style="margin:0"><label for="camp">${esc(t.campaign)}</label><select class="select" id="camp"${isDoctor() ? ' disabled' : ''}><option value="">${esc(t.noCampaign)}</option>${S.campaigns.map((c) => `<option value="${c.id}"${l.campaign_id === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div></div></div>
        <div class="panel"><div class="sec-t">📅 ${esc(t.appointments)}</div>${appts.map((a) => { const tz = clinicTz(a.branch); return `<button class="appt-row" data-appt="${a.id}"><span class="grow"><b>${esc(fmtDate(a.starts_at, tz))}</b> · <span class="ltr tnum">${tzHM(new Date(a.starts_at), tz)}–${tzHM(new Date(a.ends_at), tz)}</span><div class="muted">${esc(L().clinics[a.branch])}</div></span>${apptPill(a.status)}</button>`; }).join('') || `<p class="empty">${esc(t.noAppts)}</p>`}</div>
        <div class="panel"><div class="sec-t">🖼 ${esc(t.photos)} (${items.length})<span class="sec-t__act">${items.length ? `<button class="btn btn--ghost btn--sm" id="openGal">${esc(L().photosView.openGallery)}</button>` : ''}<button class="btn btn--navy btn--sm" id="upPh">+ ${esc(L().photosView.upload)}</button></span></div>${items.length ? (loading ? `<p class="empty">${esc(L().common.loading)}</p>` : `<div class="photos">${items.slice(0, 8).map((it, i) => `<button class="photo" data-photo="${i}"><img src="${esc(S.urls.get(it.path)?.url || '')}" alt="${esc(kindLabel(it))}" loading="lazy"><span class="ph-tag">${esc(kindLabel(it))}</span></button>`).join('')}</div>`) : `<p class="empty">${esc(t.noPhotos)}</p>`}</div>
        ${ans ? `<div class="panel"><div class="sec-t">${esc(t.answers)}</div><dl class="answers">${ans}</dl></div>` : ''}
        ${l.answers?.import ? `<div class="panel"><div class="sec-t">⇪ ${esc(L().importView.fromFile)}</div><dl class="answers"><dt>${esc(L().importView.file)}</dt><dd>${esc(l.answers.import.file || '—')} · #${esc(l.answers.import.row ?? '')}</dd>${Object.entries(l.answers.import.extra || {}).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>` : ''}
        <div class="panel"><div class="sec-t">🕑 ${esc(t.timeline)}</div>
          <div class="noteform"><textarea class="textarea" id="note" placeholder="${esc(isDoctor() ? t.medicalPh : t.addNote)}" maxlength="4000"></textarea><button class="btn btn--navy btn--sm" id="addNote">${esc(isDoctor() ? t.addMedical : t.addNoteBtn)}</button></div>
          ${isAdmin() ? `<label class="chk" style="margin-top:8px"><input type="checkbox" id="noteMed"> 🩺 ${esc(t.asMedical)}</label>` : ''}
          <div class="tl mt">${loading ? `<p class="empty">${esc(L().common.loading)}</p>` : S.events.map(eventHTML).join('') || `<p class="empty">${esc(L().common.none)}</p>`}</div></div>
        ${S.me?.is_owner ? `<div class="toolbar" style="justify-content:flex-end;margin:4px 0 0"><button class="btn btn--danger btn--sm" type="button" id="eraseBtn">🗑 ${esc(L().erase.button)}</button></div>` : ''}
      </div>`;
    $('#drx').onclick = closeDrawer;
    bindClientPanel(l); bindLossPanel(l);
    $$('#drawer [data-podone]').forEach((b) => { b.onclick = () => openPostopDone(S.postop.find((f) => f.id === b.dataset.podone)); });
    if (!isDoctor() && $('#logBtn')) {
      $('#logBtn').onclick = () => openOutcome(l);
      // Calling opens the outcome form: the stage can only change with a logged result and comment.
      $('#callBtn').addEventListener('click', () => setTimeout(() => openOutcome(l, true), 400));
    }
    $('#own').onchange = async (e) => {
      if (!e.target.value) return;
      const { error } = await sb.rpc('crm_assign', { p_lead: l.id, p_user: e.target.value });
      if (error) { toast(await errText(error), true); return renderDrawer(); }
      toast(L().common.saved); await refresh();
    };
    const mv = $('#mvbr');
    if (mv) mv.onchange = async (e) => {
      if (!e.target.value) return;
      const { error } = await sb.rpc('crm_set_branch', { p_lead: l.id, p_branch: e.target.value });
      if (error) { toast(await errText(error), true); return renderDrawer(); }
      toast(t.moved); await refresh();
    };
    $('#camp').onchange = async (e) => {
      const { error } = await sb.from('leads').update({ campaign_id: e.target.value || null }).eq('id', l.id);
      if (error) return toast(await errText(error), true);
      toast(L().common.saved); refresh();
    };
    $('#addNote').onclick = async () => {
      const body = $('#note').value.trim(); if (body.length < 1) return;
      const kind = isDoctor() || $('#noteMed')?.checked ? 'medical' : 'note';
      const { error } = await sb.from('lead_events').insert({ lead_id: l.id, author: S.me.user_id, author_name: S.me.full_name || S.me.email, kind, body });
      if (error) return toast(await errText(error), true);
      await loadLeadDetail(); renderDrawer();
    };
    $$('#drawer [data-appt]').forEach((el) => { el.onclick = () => openAppt(el.dataset.appt); });
    $$('#drawer [data-photo]').forEach((el) => { el.onclick = () => viewer(items, +el.dataset.photo); });
    const og = $('#openGal'); if (og) og.onclick = () => openGallery(l.id);
    const cb = $('#chatBtn'); if (cb) cb.onclick = () => { const c = S.convs.filter((x) => x.lead_id === l.id).sort((a, b) => b.last_message_at.localeCompare(a.last_message_at))[0]; closeDrawer(); goChat(c.id); };
    $('#upPh').onclick = () => openUpload(l);
  }
  function eventHTML(e) {
    const m = e.meta || {}; const L1 = L();
    let head = '', color = 'var(--line)';
    if (e.kind === 'call' && m.outcome === 'lost_request') { head = L1.loss.eventReq; color = 'var(--s-lost)'; }
    else if (e.kind === 'system' && m.action === 'loss_decision') { head = L1.loss.eventDecision[m.decision] || m.decision; color = m.decision === 'confirm' ? 'var(--s-cold)' : 'var(--s-booked)'; }
    else if (m.action === 'postop') { head = L1.postop.event(L1.postop.cp[m.checkpoint] || m.checkpoint); color = 'var(--s-qualified)'; }
    else if (e.kind === 'medical' && m.action === 'review') { head = `🩺 ${L1.review.status[m.decision] || m.decision}`; color = REVIEW_COLOR[m.decision] || 'var(--s-qualified)'; }
    else if (e.kind === 'call') { head = `${L1.outcomes[m.outcome] || m.outcome}${m.from && m.to && m.from !== m.to ? ` · ${L1.stages[m.from] || m.from} → ${L1.stages[m.to] || m.to}` : ''}`; color = OUTCOME_COLOR[m.outcome] || 'var(--line)'; }
    else if (e.kind === 'appointment') { head = `${L1.apptActions[m.action] || m.action}`; color = APPT_COLOR[m.to] || 'var(--navy)'; }
    else if (e.kind === 'assignment') { head = `${L1.lead.owner} → ${e.body}`; color = 'var(--sand)'; }
    else if (e.kind === 'medical') { head = `🩺 ${L1.lead.medicalNote}`; color = 'var(--s-qualified)'; }
    else if (e.kind === 'photo') { head = `🖼 ${m.kind === 'follow_up' ? L1.photosView.month(m.follow_up_month) : L1.photosView.kinds[m.kind] || m.kind}`; color = 'var(--orange)'; }
    else if (e.kind === 'system' && ['profile', 'profile_edit', 'review_request', 'reactivate', 'cold'].includes(m.action)) { head = L1.review.events[m.action]; color = m.action === 'cold' ? 'var(--s-cold)' : 'var(--navy)'; }
    else if (e.kind === 'system' && m.action === 'meta_form') { head = `📣 ${L1.sources[m.source] || m.source} — ${m.repeat ? L1.meta.repeat : L1.meta.form}${m.campaign ? ` · ${m.campaign}` : ''}`; color = 'var(--s-new)'; }
    else if (e.kind === 'system' && (m.action === 'chat_link' || m.action === 'chat_new')) { head = `💬 ${m.action === 'chat_new' ? L1.chat.evNew : L1.chat.evLink} — ${L1.chat.ch[m.channel] || m.channel}`; color = 'var(--s-new)'; }
    else if (e.kind === 'system' && m.action === 'manual') { head = `➕ ${L1.addLead.event(L1.sources[m.source] || m.source)}`; color = 'var(--s-new)'; }
    else head = e.kind === 'note' ? '📝' : e.kind;
    const extra = [];
    if (m.follow_up) extra.push(`↻ ${fmtDT(m.follow_up)}`);
    if (m.appointment_start && m.branch) extra.push(`📅 ${fmtDT(m.appointment_start, clinicTz(m.branch))} (${L1.clinicShort[m.branch]})`);
    if (e.kind === 'appointment' && m.action === 'reschedule' && m.start) extra.push(`📅 ${fmtDT(m.start)}`);
    if (m.lost_reason) extra.push(L1.lostReasons[m.lost_reason] || m.lost_reason);
    return `<div class="ev" style="--c:${color}"><div class="h"><b>${esc(head)}</b><span>${esc(e.author_name || '—')} · ${esc(fmtDT(e.created_at))}</span></div>${e.kind === 'assignment' || (e.kind === 'photo' && e.body === m.kind) || (e.kind === 'system' && (m.action === 'manual' || (['profile', 'profile_edit', 'review_request', 'reactivate', 'cold'].includes(m.action) && ['profile', 'review', 'reactivated', 'cold'].includes(e.body)) || m.action === 'chat_link' || m.action === 'chat_new')) ? '' : `<div class="b">${esc(e.body)}</div>`}${extra.length ? `<div class="muted" style="font-size:.82rem;margin-top:4px">${extra.map(esc).join(' · ')}</div>` : ''}</div>`;
  }

  // ---------------------------------------------------------------- forced call outcome
  // Why a start slot cannot take a booking of `need` consecutive slots: 'past' | 'full' | 'noFit' | '' (bookable).
  function slotProblem(slots, i, need, now, mine) {
    if (Date.parse(slots[i].slot_start) <= now) return 'past';
    if (slots[i].booked - mine(slots[i]) >= slots[i].capacity) return 'full';
    for (let k = 1; k < need; k++) {
      const x = slots[i + k];
      if (!x || Date.parse(x.slot_start) !== Date.parse(slots[i + k - 1].slot_end)) return 'noFit';
      if (x.booked - mine(x) >= x.capacity) return 'noFit';
    }
    return '';
  }
  // Doctor-schedule slots: day chips (only days with published times) and the chosen day's slots.
  // st.bslots = future rows of crm_block_slots; mine(s) = 1 when the appointment being moved sits in that slot.
  function blockPicker(st, { daysEl, slotsEl, tz, mine = () => 0, onPick }) {
    const t = L().outcome;
    const list = st.bslots || [];
    const dayOf = (s) => tzYMD(new Date(s.slot_start), tz);
    const days = [...new Set(list.map(dayOf))];
    if (!days.length) { daysEl.innerHTML = ''; slotsEl.innerHTML = `<p class="empty">${esc(t.noSchedule)}</p>`; return; }
    const freeOf = (s) => s.capacity - s.booked + mine(s);
    const freeOn = (d) => list.filter((s) => dayOf(s) === d && freeOf(s) > 0).length;
    if (!days.includes(st.day)) st.day = days.find((d) => freeOn(d) > 0) || days[0];
    daysEl.innerHTML = days.map((d) => { const n = freeOn(d); return `<button type="button" class="day" data-day="${d}" aria-pressed="${d === st.day}"><b>${esc(fmtDate(d + 'T12:00:00Z', 'UTC'))}</b><small class="${n ? '' : 'bad'}">${esc(n ? t.free(n) : t.full)}</small></button>`; }).join('');
    const draw = () => {
      slotsEl.innerHTML = list.filter((s) => dayOf(s) === st.day).map((s) => {
        const f = freeOf(s); const op = s.kind === 'operation';
        return `<button type="button" class="slot${op ? ' slot--wide' : ''}" data-slot="${esc(s.slot_start)}" aria-pressed="${st.slot === s.slot_start}"${f > 0 ? '' : ' disabled'}><span class="ltr tnum">${tzHM(new Date(s.slot_start), tz)}${op ? '–' + tzHM(new Date(s.slot_end), tz) : ''}</span><small>${esc(f > 0 ? t.free(f) : t.full)}</small></button>`;
      }).join('');
      $$('.slot', slotsEl).forEach((b) => { b.onclick = () => { st.slot = b.dataset.slot; $$('.slot', slotsEl).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); onPick(); }; });
    };
    $$('.day', daysEl).forEach((b) => { b.onclick = () => { st.day = b.dataset.day; st.slot = null; $$('.day', daysEl).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); draw(); onPick(); }; });
    draw();
  }
  async function fetchBlockSlots(branch, kind) {
    const tz = clinicTz(branch);
    const { data, error } = await sb.rpc('crm_block_slots', { p_branch: branch, p_kind: kind, p_from: tzYMD(new Date(), tz), p_days: 42 });
    if (error) throw error;
    const now = Date.now();
    return (data || []).filter((s) => Date.parse(s.slot_start) > now);
  }

  function openOutcome(l, fromCall = false) {
    if ($('.modal-wrap')) return;
    const t = L().outcome;
    const tomorrow = new Date(startOfLocalDay(1).getTime() + 10 * HOUR);
    // Where this lead can be booked: the locations of its group (Egypt → Rehab / Sheraton), or any location for an unsure lead.
    const group = groupOf(l.branch);
    const locs = GROUPS.includes(group) ? myLocations().filter((b) => groupOf(b) === group) : myLocations();
    const withKinds = locs.some(isBlocks);
    const st = { outcome: null, kind: 'consultation', branch: locs[0] || 'turkey', date: null, minutes: SERVICE_MINUTES[l.service] || 60, slot: null, slots: [], bslots: [], day: null, loaded: false };
    const tz0 = clinicTz(st.branch);
    st.date = addDays(tzYMD(new Date(), tz0), 1);
    const allowed = (b) => !(withKinds && isBlocks(b) && st.kind === 'operation' && !OP_LOCATIONS.includes(b));
    const naLimit = noAnswers(l) >= NO_ANSWER_MAX;
    const opOk = l.review_status === 'approved';   // operations are booked only after the doctor's approval
    const lossReq = !canEditSchedule();             // sales cannot close a lead: "lost" becomes a request to the doctor
    const lossPending = l.loss_status === 'pending';
    const oLabel = (o) => (o === 'lost' && lossReq ? L().loss.reqLabel : L().outcomes[o]);
    openModal(`<div class="modal__h"><div><h2>${esc(t.title)} — ${esc(l.name)}</h2><p>${esc(t.sub)}</p></div></div>
      <form class="modal__b" id="ocf" novalidate>
        <div class="field"><span class="k">${esc(t.result)}</span><div class="seg" role="group">${OUTCOMES.map((o) => `<button type="button" data-outcome="${o}" aria-pressed="false" style="--c:${OUTCOME_COLOR[o]}"${(o === 'no_answer' && naLimit) || (o === 'lost' && lossPending) ? ' disabled' : ''}><span class="dot" style="--c:${OUTCOME_COLOR[o]}"></span>${esc(oLabel(o))}</button>`).join('')}</div>${naLimit ? `<p class="notice" style="margin-top:8px">${esc(t.naLimit(NO_ANSWER_MAX))}</p>` : ''}${lossPending ? `<p class="notice" style="margin-top:8px">⏳ ${esc(L().loss.pendingBtn)}</p>` : ''}<p class="seg-hint" id="ochint"></p></div>
        <div id="obooked" hidden>
          ${withKinds ? `<div class="field"><span class="k">${esc(t.kind)}</span><div class="seg" role="group">${KINDS.map((k) => `<button type="button" data-kind="${k}" aria-pressed="${st.kind === k}" style="--c:${KIND_COLOR[k]}"${k === 'operation' && !opOk ? ' disabled' : ''}><span class="dot" style="--c:${KIND_COLOR[k]}"></span>${esc(L().kinds[k])}</button>`).join('')}</div>${opOk ? '' : `<p class="seg-hint">${esc(t.opNeedsApproval)}</p>`}</div>` : ''}
          <div class="field" id="olocf"${locs.length > 1 ? '' : ' hidden'}><span class="k">${esc(t.clinic)}</span><div class="seg" role="group" id="olocs"></div><p class="seg-hint" id="olochint"></p></div>
          <div id="ohours"><div class="row2"><div class="field"><label for="odate">${esc(t.date)}</label><input class="input" type="date" id="odate" value="${st.date}" min="${tzYMD(new Date(), tz0)}"></div>
            <div class="field"><label for="omin">${esc(t.duration)}</label><select class="select" id="omin">${DURATIONS.map((m) => `<option value="${m}"${st.minutes === m ? ' selected' : ''}>${esc(t.mins[m])}</option>`).join('')}</select></div></div></div>
          <div class="field" id="odaysf" hidden><span class="k">${esc(t.day)}</span><div class="days" id="odays"></div></div>
          <div class="field"><span class="k">${esc(t.slots)} <span class="muted" id="otz"></span></span><div class="slots" id="oslots"></div></div>
          ${isAdmin() ? `<div class="field" id="ocustomf"><label for="ocustom">${esc(t.adminTime)}</label><input class="input ltr" type="time" id="ocustom" style="max-width:180px"></div>` : ''}
          <div class="field"><label for="oval">${esc(t.value)}</label><input class="input tnum" type="number" min="0" step="50" id="oval" value="${esc(l.estimated_value ?? '')}" style="max-width:220px"></div>
        </div>
        <div id="olost" hidden><div class="field"><label for="oreason">${esc(t.reason)}</label><select class="select" id="oreason"><option value="">—</option>${Object.entries(L().lostReasons).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div></div>
        <div id="ofollow" hidden><div class="field"><label for="ofu">${esc(t.followUp)}</label><input class="input" type="datetime-local" id="ofu" value="${localInput(tomorrow)}"><div class="presets">${Object.entries(t.presets).map(([k, v]) => `<button type="button" class="btn btn--ghost btn--sm" data-preset="${k}">${esc(v)}</button>`).join('')}</div></div></div>
        <div class="field"><label for="ocomment">${esc(t.comment)}</label><textarea class="textarea" id="ocomment" maxlength="4000" placeholder="${esc(t.commentPh)}" required></textarea></div>
        <p class="form-err" id="oerr" role="alert"></p>
      </form>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(fromCall ? t.notCalled : L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="ocf" id="osave" disabled>${esc(t.save)}</button></div>`, { dismissable: false });

    const custom = () => (!isBlocks(st.branch) && $('#ocustom')?.value) || '';
    const validate = () => {
      const c = $('#ocomment').value.trim();
      let ok = !!st.outcome && c.length >= 3;
      if (st.outcome === 'booked') ok = ok && (!!st.slot || !!custom());
      if (st.outcome === 'lost') ok = ok && !!$('#oreason').value;
      if (['no_answer', 'contacted', 'qualified'].includes(st.outcome) && l.status !== 'booked') ok = ok && !!$('#ofu').value;
      $('#osave').disabled = !ok;
    };
    const renderLocs = () => {
      if (!allowed(st.branch)) st.branch = locs.find(allowed) || st.branch;
      $('#olocs').innerHTML = locs.map((b) => `<button type="button" data-loc="${b}" aria-pressed="${st.branch === b}"${allowed(b) ? '' : ' disabled'}>${esc(L().clinics[b])}</button>`).join('');
      $('#olochint').textContent = withKinds && st.kind === 'operation' ? t.opOnly : '';
      $$('#olocs [data-loc]').forEach((b) => { b.onclick = () => { st.branch = b.dataset.loc; renderLocs(); loadSlots(); }; });
    };
    const loadHourSlots = async (box, tz) => {
      const { data, error } = await sb.rpc('crm_availability', { p_branch: st.branch, p_from: st.date, p_days: 1 });
      if (error) { box.innerHTML = `<p class="form-err">${esc(await errText(error))}</p>`; return; }
      st.slots = data || [];
      if (!st.slots.length) { box.innerHTML = `<p class="empty">${esc(t.closed)}</p>`; return; }
      const slotMin = (Date.parse(st.slots[0].slot_end) - Date.parse(st.slots[0].slot_start)) / MIN;
      const need = Math.max(1, Math.ceil(st.minutes / slotMin));
      const now = Date.now();
      box.innerHTML = st.slots.map((s, i) => {
        const why = slotProblem(st.slots, i, need, now, () => 0);
        return `<button type="button" class="slot" data-slot="${esc(s.slot_start)}" aria-pressed="false"${why ? ' disabled' : ''}><span class="ltr tnum">${tzHM(new Date(s.slot_start), tz)}</span><small>${why ? esc(t[why]) : esc(t.free(s.capacity - s.booked))}</small></button>`;
      }).join('');
      if (!$$('#oslots .slot:not([disabled])').length) box.insertAdjacentHTML('beforeend', `<p class="empty" style="grid-column:1/-1">${esc(t.noSlots)}</p>`);
      $$('#oslots .slot').forEach((b) => { b.onclick = () => { st.slot = b.dataset.slot; $$('#oslots .slot').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); const cu = $('#ocustom'); if (cu) cu.value = ''; validate(); }; });
    };
    const loadSlots = async () => {
      st.loaded = true; st.slot = null;
      const blocks = isBlocks(st.branch); const tz = clinicTz(st.branch);
      $('#ohours').hidden = blocks; $('#odaysf').hidden = !blocks;
      const cf = $('#ocustomf'); if (cf) cf.hidden = blocks;
      $('#otz').textContent = `(${tz})`;
      const box = $('#oslots'); box.innerHTML = `<p class="empty">${esc(L().common.loading)}</p>`;
      if (blocks) {
        $('#odays').innerHTML = '';
        try { st.bslots = await fetchBlockSlots(st.branch, st.kind); } catch (e) { box.innerHTML = `<p class="form-err">${esc(await errText(e))}</p>`; return validate(); }
        blockPicker(st, { daysEl: $('#odays'), slotsEl: box, tz, onPick: validate });
      } else await loadHourSlots(box, tz);
      validate();
    };
    $$('[data-outcome]').forEach((b) => {
      b.onclick = () => {
        st.outcome = b.dataset.outcome;
        $$('[data-outcome]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        $('#ochint').textContent = st.outcome === 'lost' ? (lossReq ? L().loss.reqHint : L().loss.doctorHint) : L().outcomeHint[st.outcome];
        $('#obooked').hidden = st.outcome !== 'booked';
        $('#olost').hidden = st.outcome !== 'lost';
        $('#ofollow').hidden = !['no_answer', 'contacted', 'qualified'].includes(st.outcome);
        if (st.outcome === 'booked' && !st.loaded) { renderLocs(); loadSlots(); }
        validate();
      };
    });
    $$('[data-kind]').forEach((b) => { b.onclick = () => { st.kind = b.dataset.kind; st.day = null; $$('[data-kind]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); renderLocs(); loadSlots(); }; });
    $$('[data-preset]').forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.preset; let d;
        if (k === 'h2') d = new Date(Date.now() + 2 * HOUR);
        else if (k === 'tomorrow') d = new Date(startOfLocalDay(1).getTime() + 10 * HOUR);
        else if (k === 'd3') d = new Date(startOfLocalDay(3).getTime() + 10 * HOUR);
        else d = new Date(startOfLocalDay(7).getTime() + 10 * HOUR);
        $('#ofu').value = localInput(d); validate();
      };
    });
    $('#odate').onchange = (e) => { st.date = e.target.value; loadSlots(); };
    $('#omin').onchange = (e) => { st.minutes = Number(e.target.value); loadSlots(); };
    const cu = $('#ocustom'); if (cu) cu.oninput = () => { if (cu.value) { st.slot = null; $$('#oslots .slot').forEach((x) => x.setAttribute('aria-pressed', 'false')); } validate(); };
    ['#ocomment', '#ofu', '#oreason'].forEach((id) => { const el = $(id); if (el) { el.addEventListener('input', validate); el.addEventListener('change', validate); } });
    $('#ocomment').focus();

    $('#ocf').onsubmit = async (e) => {
      e.preventDefault(); if ($('#osave').disabled) return;
      const btn = $('#osave'); btn.disabled = true; btn.textContent = t.saving; $('#oerr').textContent = '';
      const params = { p_lead: l.id, p_outcome: st.outcome, p_comment: $('#ocomment').value.trim() };
      if (['no_answer', 'contacted', 'qualified'].includes(st.outcome) && $('#ofu').value) params.p_follow_up = new Date($('#ofu').value).toISOString();
      if (st.outcome === 'booked') {
        const cust = custom();
        params.p_appt_start = cust ? zoned(st.date, cust, clinicTz(st.branch)).toISOString() : st.slot;
        params.p_branch = st.branch;
        if (isBlocks(st.branch)) params.p_kind = st.kind; else params.p_appt_minutes = st.minutes;
        const v = $('#oval').value; if (v !== '') params.p_value = Number(v);
      }
      if (st.outcome === 'lost') params.p_lost_reason = $('#oreason').value;
      const { error } = st.outcome === 'lost' && lossReq
        ? await sb.rpc('crm_loss_request', { p_lead: l.id, p_reason: params.p_lost_reason, p_comment: params.p_comment })
        : await sb.rpc('crm_log_contact', params);
      if (error) { $('#oerr').textContent = await errText(error); btn.disabled = false; btn.textContent = t.save; if (/SLOT_FULL|NO_SLOT/.test(error.message)) loadSlots(); return; }
      closeModal(); toast(st.outcome === 'lost' && lossReq ? L().loss.sent : t.done);
      await refresh({ quiet: true }); await loadLeadDetail(); renderDrawer();
    };
  }

  // ---------------------------------------------------------------- add a client by hand (phone call or walk-in)
  const canAdd = () => !!S.me && !isDoctor() && (isAdmin() || liveGroups().includes(S.me.branch));
  // A lead is a name and a number from any channel; the client profile ("New client") is filled later on the call.
  const ADD_SOURCES = ['whatsapp', 'instagram', 'facebook', 'phone', 'walk_in', 'referral', 'other'];
  const ADD_SERVICES = ['hair-transplant', 'beard-moustache-transplant', 'scar-hair-transplant', 'stem-cell-hair-therapy', 'g-cell-hair-therapy', 'regenera-activa', 'prp-hair-treatment', 'hair-mesotherapy'];
  // Numbers typed the Egyptian way (010…, 0020…, Arabic digits) become +20…; anything else must start with + and the country code.
  function addPhone(raw) {
    let p = String(raw || '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[\s\-().]/g, '').replace(/^00/, '+');
    if (/^01[0125]\d{8}$/.test(p)) p = '+2' + p;
    else if (/^20\d{10}$/.test(p)) p = '+' + p;
    return p;
  }
  function openAddLead() {
    const t = L().addLead;
    const groups = liveGroups();
    const pickBranch = isAdmin() && groups.length > 1;
    const st = { source: 'whatsapp' };
    openModal(`<div class="modal__h"><div><h2>+ ${esc(t.title)}</h2><p>${esc(t.sub)}</p></div></div>
      <form class="modal__b" id="alf" novalidate>
        <div class="row2"><div class="field"><label for="aln">${esc(t.name)}</label><input class="input" id="aln" maxlength="120" autocomplete="off" required></div>
          <div class="field"><label for="alp">${esc(t.phone)}</label><input class="input ltr" id="alp" dir="ltr" inputmode="tel" autocomplete="off" placeholder="010 1234 5678" required><span class="hint" id="alph">${esc(t.phoneHint)}</span></div></div>
        <div class="field"><span class="k">${esc(t.source)}</span><div class="seg seg--sm" role="group">${ADD_SOURCES.map((s) => `<button type="button" data-src="${s}" aria-pressed="${st.source === s}">${esc(L().sources[s])}</button>`).join('')}</div></div>
        <div class="row2"><div class="field"><label for="als">${esc(t.service)}</label><select class="select" id="als"><option value="">${esc(t.serviceNone)}</option>${ADD_SERVICES.map((k) => `<option value="${k}">${esc(L().services[k] || k)}</option>`).join('')}</select></div>
          ${pickBranch ? `<div class="field"><label for="alb">${esc(t.branch)}</label><select class="select" id="alb">${groups.map((g) => `<option value="${g}">${esc(L().clinics[g])}</option>`).join('')}</select></div>` : ''}</div>
        <div class="field"><label for="alnote">${esc(t.notes)}</label><textarea class="textarea" id="alnote" maxlength="2000" placeholder="${esc(t.notesPh)}"></textarea></div>
        <p class="form-err" id="alerr" role="alert"></p><div id="aldup"></div>
      </form>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="alf" id="alsave">${esc(t.save)}</button></div>`);
    $$('[data-src]').forEach((b) => { b.onclick = () => { st.source = b.dataset.src; $$('[data-src]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); }; });
    $('#alp').addEventListener('blur', () => { const p = addPhone($('#alp').value); if (p) $('#alp').value = p; });
    $('#aln').focus();
    $('#alf').onsubmit = async (e) => {
      e.preventDefault(); $('#alerr').textContent = ''; $('#aldup').innerHTML = '';
      const name = $('#aln').value.trim(); const phone = addPhone($('#alp').value);
      if (name.length < 2) { $('#alerr').textContent = L().errors.BAD_NAME; return $('#aln').focus(); }
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) { $('#alerr').textContent = L().errors.BAD_PHONE; return $('#alp').focus(); }
      const btn = $('#alsave'); btn.disabled = true;
      const { data, error } = await sb.rpc('crm_create_lead', { p_name: name, p_phone: phone, p_source: st.source, p_service: $('#als').value || null,
        p_branch: pickBranch ? $('#alb').value : null, p_notes: $('#alnote').value.trim() || null, p_lang: 'ar' });
      btn.disabled = false;
      if (error) { $('#alerr').textContent = await errText(error); return; }
      if (data?.duplicate) {
        $('#aldup').innerHTML = `<p class="notice">${esc(data.id ? t.duplicate(data.name || '') : t.dupHidden)}</p>${data.id ? `<button class="btn btn--navy btn--sm mt" type="button" id="alopen">${esc(t.open)}</button>` : ''}`;
        const o = $('#alopen'); if (o) o.onclick = async () => { closeModal(); await refresh({ quiet: true }); openLead(data.id); };
        return;
      }
      closeModal(); toast(t.saved);
      await refresh({ quiet: true }); openLead(data.id);
    };
  }


  // ---------------------------------------------------------------- quick entry (WhatsApp contacts until Meta is connected)
  // One contact per Enter, or a pasted list (one "name – number" per line). Stays open; results listed under the box.
  function quickAddHTML() {
    const t = L().quickAdd;
    return `<form class="panel qa-box no-print" id="qaf" novalidate>
      <div class="qa-row"><b class="qa-title">⚡ ${esc(t.title)}</b>
        <input class="input" id="qan" placeholder="${esc(t.name)}" maxlength="120" autocomplete="off" aria-label="${esc(t.name)}">
        <input class="input ltr" id="qap" dir="ltr" inputmode="tel" placeholder="010 1234 5678" autocomplete="off" aria-label="${esc(t.phone)}">
        <select class="select" id="qas" aria-label="${esc(L().addLead.source)}">${ADD_SOURCES.map((k) => `<option value="${k}">${esc(L().sources[k])}</option>`).join('')}</select>
        <button class="btn btn--primary btn--sm" type="submit" id="qago">${esc(t.add)}</button>
        <button class="linkbtn" type="button" id="qalist">${esc(t.pasteList)}</button></div>
      <div id="qabulk" hidden><textarea class="textarea" id="qat" placeholder="${esc(t.listPh)}"></textarea><div class="toolbar" style="margin:8px 0 0"><button class="btn btn--navy btn--sm" type="button" id="qabulkgo">${esc(t.addAll)}</button><span class="hint">${esc(t.listHint)}</span></div></div>
      <ul class="qa-log" id="qalog" aria-live="polite"></ul></form>`;
  }
  // "أحمد علي - 010 1234 5678", "Ahmed, +20 10…", "01012345678 Mona" → { name, phone } (phone = the longest run of digits).
  function parseContact(line) {
    const norm = String(line).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
    const m = norm.match(/(\+|00)?[\d][\d\s\-().]{6,}\d/g);
    if (!m) return null;
    const raw = m.sort((a, b) => b.replace(/\D/g, '').length - a.replace(/\D/g, '').length)[0];
    const name = norm.replace(raw, ' ').replace(/[-–—,;:|\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    return { name, phone: addPhone(raw) };
  }
  function bindQuickAdd() {
    const f = $('#qaf'); if (!f) return;
    const t = L().quickAdd;
    const log = (cls, html) => { const li = document.createElement('li'); li.className = cls; li.innerHTML = html; $('#qalog').prepend(li); while ($('#qalog').children.length > 30) $('#qalog').lastChild.remove(); };
    const save = async (name, phone, source) => {
      if (name.length < 2) { log('bad', `✕ ${esc(phone || '—')} — ${esc(L().errors.BAD_NAME)}`); return false; }
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) { log('bad', `✕ ${esc(name)} — ${esc(L().errors.BAD_PHONE)}`); return false; }
      const { data, error } = await sb.rpc('crm_create_lead', { p_name: name, p_phone: phone, p_source: source, p_lang: 'ar' });
      if (error) { log('bad', `✕ ${esc(name)} — ${esc(await errText(error))}`); return false; }
      if (data?.duplicate) { log('dup', `⚠ ${esc(name)} <span class="ltr">${esc(phone)}</span> — ${esc(data.id ? t.dup(data.name || '') : L().addLead.dupHidden)}${data.id ? ` <button class="linkbtn" type="button" data-lead="${data.id}">${esc(t.open)}</button>` : ''}`); return false; }
      log('ok', `✓ ${esc(name)} <span class="ltr">${esc(phone)}</span> — ${esc(t.added)}`);
      return true;
    };
    const bindLog = () => $$('#qalog [data-lead]').forEach((b) => { b.onclick = () => openLead(b.dataset.lead); });
    f.onsubmit = async (e) => {
      e.preventDefault();
      const name = $('#qan').value.trim().replace(/\s+/g, ' '); const phone = addPhone($('#qap').value);
      $('#qago').disabled = true;
      const ok = await save(name, phone, $('#qas').value);
      $('#qago').disabled = false; bindLog();
      if (ok) { $('#qan').value = ''; $('#qap').value = ''; $('#qan').focus(); await refresh({ quiet: true }); }
    };
    $('#qan').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#qap').focus(); } });
    $('#qalist').onclick = () => { $('#qabulk').hidden = !$('#qabulk').hidden; if (!$('#qabulk').hidden) $('#qat').focus(); };
    $('#qabulkgo').onclick = async () => {
      const lines = $('#qat').value.split(/\n+/).map((x) => x.trim()).filter(Boolean);
      if (!lines.length) return;
      $('#qabulkgo').disabled = true; let n = 0;
      for (const line of lines.slice(0, 200)) {
        const c = parseContact(line);
        if (!c) { log('bad', `✕ ${esc(line.slice(0, 60))} — ${esc(t.noNumber)}`); continue; }
        if (await save(c.name, c.phone, $('#qas').value)) n++;
      }
      $('#qabulkgo').disabled = false; bindLog();
      toast(t.bulkDone(n, lines.length)); if (n) { $('#qat').value = ''; await refresh({ quiet: true }); }
    };
  }

  // ---------------------------------------------------------------- problem reports (any staff → admin Telegram + Settings)
  function openReport() {
    const t = L().report;
    openModal(`<div class="modal__h"><div><h2>🛠 ${esc(t.title)}</h2><p>${esc(t.sub)}</p></div></div>
      <form class="modal__b" id="rpf" novalidate><div class="field"><label for="rpt">${esc(t.label)}</label><textarea class="textarea" id="rpt" maxlength="2000" placeholder="${esc(t.ph)}" style="min-height:140px"></textarea></div><p class="form-err" id="rperr" role="alert"></p></form>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="rpf" id="rpsave">${esc(t.send)}</button></div>`);
    $('#rpt').focus();
    $('#rpf').onsubmit = async (e) => {
      e.preventDefault();
      const body = $('#rpt').value.trim();
      if (body.length < 3) { $('#rperr').textContent = L().errors.COMMENT_REQUIRED; return; }
      $('#rpsave').disabled = true;
      const { error } = await sb.functions.invoke('crm-daily', { body: { action: 'feedback', body, page: S.view } });
      $('#rpsave').disabled = false;
      if (error) { $('#rperr').textContent = await errText(error); return; }
      closeModal(); toast(t.sent);
      if (isAdmin()) refresh({ quiet: true });
    };
  }
  function reportsPanel() {
    if (!isAdmin()) return '';
    const t = L().report; const list = S.feedback || [];
    const open = list.filter((f) => !f.done_at).length;
    return `<div class="panel fb" style="margin-bottom:18px"><h3>🛠 ${esc(t.panel)}<span class="ct">${esc(t.openCount(open))}</span></h3><div class="list">${list.slice(0, 60).map((f) => `<div class="li${f.done_at ? ' is-done' : ''}"><span class="grow"><span class="t">${esc(f.body)}</span><span class="s">${esc(f.author_name || '—')} · ${esc(L().roles[f.role] || f.role || '')} · ${esc(fmtDT(f.created_at))}${f.page ? ' · ' + esc(L().tabs[f.page] || f.page) : ''}</span></span><button class="btn btn--ghost btn--sm" type="button" data-fb="${f.id}" data-fb-done="${f.done_at ? 1 : 0}">${esc(f.done_at ? t.reopen : t.done)}</button></div>`).join('') || `<p class="empty">${esc(t.none)}</p>`}</div></div>`;
  }


  // ---------------------------------------------------------------- lead → client → doctor approval
  const doctorReplied = (l) => !isDoctor() && (l.review_status === 'approved' || l.review_status === 'consult') && !['booked', 'lost', 'cold'].includes(l.status);
  const leadRow = (l, extra = '') => `<button class="li" data-lead="${l.id}"><span class="avatar">${esc(initials(l.name))}</span><span class="grow"><span class="t">${esc(l.name)} ${flag(l.country)}</span><span class="s">${esc(svcName(l.service))} · ${esc(staffName(l.assigned_to))}</span></span>${extra}</button>`;
  const reviewPill = (l) => (l.review_status ? `<span class="pill" style="--c:${REVIEW_COLOR[l.review_status]}">${esc(L().review.status[l.review_status])}</span>` : '');
  const noAnswers = (l) => S.events.filter((e) => e.lead_id === l.id && e.kind === 'call' && e.meta?.outcome === 'no_answer' && e.created_at >= (l.window_start || l.created_at)).length;
  function windowInfo(l) {
    const t = L().leadWindow;
    if (l.status === 'cold') return `<div><div class="k">${esc(t.label)}</div><div class="v muted">❄ ${esc(t.cold(fmtDate(l.cold_at || l.window_start)))}</div></div>`;
    if (l.profile_at || ['booked', 'partial', 'spam'].includes(l.status)) return '';
    const end = Date.parse(l.window_start || l.created_at) + WINDOW_DAYS * DAY;
    const left = Math.max(0, Math.ceil((end - Date.now()) / DAY));
    return `<div><div class="k">${esc(t.label)}</div><div class="v${left <= 14 ? ' bad' : ''}">${esc(t.until(fmtDate(new Date(end).toISOString()), left))}</div></div>`;
  }
  function clientPanel(l) {
    const t = L().review; const sales = !isDoctor();
    if (l.status === 'cold') return `<div class="panel cp cp--cold"><p>❄ ${esc(L().leadWindow.coldNotice)}</p>${sales && canSeePrevious() ? `<button class="btn btn--navy btn--sm" type="button" id="reactBtn">${esc(L().leadWindow.reactivate)}</button>` : ''}</div>`;
    if (['partial', 'spam'].includes(l.status)) return '';
    if (!l.profile_at) return sales ? `<div class="panel cp"><div class="grow"><b>${esc(t.leadOnly)}</b><p class="muted">${esc(t.leadOnlySub)}</p></div><button class="btn btn--primary" type="button" id="profBtn">+ ${esc(t.newClient)}</button></div>` : '';
    const closed = ['lost', 'cold'].includes(l.status);
    const st = l.review_status;
    const decided = st && st !== 'pending';
    const by = decided ? staffName(l.reviewed_by) : st === 'pending' ? staffName(l.review_requested_by) : '';
    let head = `<div class="cp__h"><b>👤 ${esc(t.client)}</b>${reviewPill(l)}${sales ? `<button class="linkbtn" type="button" id="profEdit">${esc(t.editAnswers)}</button>` : ''}</div>`;
    let bodyHTML = '';
    if (st === 'pending') bodyHTML += `<p class="muted">⏳ ${esc(t.waitingSince(dur(Date.now() - Date.parse(l.review_requested_at)), by))}</p>`;
    if (decided) bodyHTML += `<div class="cp__note" style="--c:${REVIEW_COLOR[st]}"><b>${esc(t.decisionBy(by, fmtDT(l.reviewed_at)))}</b><div>${esc(l.review_note || '')}</div></div>`;
    if (sales && !closed && (!st || st === 'consult' || st === 'rejected')) bodyHTML += `<button class="btn btn--navy btn--sm" type="button" id="revReq">🩺 ${esc(st ? t.resend : t.send)}</button>`;
    if (canEditSchedule() && st) {
      bodyHTML += `<div class="cp__decide"><div class="field" style="margin:8px 0 6px"><label for="revNote">${esc(t.noteLabel)}</label><textarea class="textarea" id="revNote" maxlength="2000" placeholder="${esc(t.notePh)}">${esc(decided ? l.review_note || '' : '')}</textarea></div>
        <div class="seg seg--sm" role="group">${['approved', 'consult', 'rejected'].map((d) => `<button type="button" data-decide="${d}" style="--c:${REVIEW_COLOR[d]}" aria-pressed="${st === d}">${esc(t.decide[d])}</button>`).join('')}</div><p class="form-err" id="revErr" role="alert"></p></div>`;
    }
    return `<div class="panel cp${st === 'pending' && canEditSchedule() ? ' cp--hot' : ''}">${head}${bodyHTML}</div>`;
  }
  // Sales asked to close the lead as lost: only the doctor (can_schedule) confirms it (→ previous clients) or keeps it.
  function lossPanel(l) {
    const t = L().loss;
    if (l.loss_status === 'pending') {
      const why = `<div class="cp__note" style="--c:var(--s-lost)"><b>${esc(t.reason)}: ${esc(L().lostReasons[l.loss_reason] || l.loss_reason || '—')}</b><div>${esc(l.loss_comment || '')}</div></div>`;
      const decide = canEditSchedule() ? `<div class="cp__decide"><div class="field" style="margin:8px 0 6px"><label for="lossNote">${esc(t.noteLabel)}</label><textarea class="textarea" id="lossNote" maxlength="2000" placeholder="${esc(t.notePh)}"></textarea></div>
        <div class="seg seg--sm" role="group"><button type="button" data-loss="confirm" style="--c:var(--s-lost)" aria-pressed="false">${esc(t.confirm)}</button><button type="button" data-loss="keep" style="--c:var(--s-booked)" aria-pressed="false">${esc(t.keep)}</button></div><p class="form-err" id="lossErr" role="alert"></p></div>` : '';
      return `<div class="panel cp${canEditSchedule() ? ' cp--hot' : ''}"><div class="cp__h"><b>⚠ ${esc(t.pending(staffName(l.loss_requested_by), dur(Date.now() - Date.parse(l.loss_requested_at))))}</b></div>${why}${decide}</div>`;
    }
    if (l.loss_status === 'kept') return `<div class="panel cp"><div class="cp__note" style="--c:var(--s-booked)"><b>${esc(t.kept(staffName(l.loss_decided_by), fmtDT(l.loss_decided_at)))}</b><div>${esc(l.loss_note || '')}</div></div></div>`;
    return '';
  }
  function bindLossPanel(l) {
    const t = L().loss;
    $$('#drawer [data-loss]').forEach((b) => {
      b.onclick = async () => {
        const note = $('#lossNote').value.trim();
        if (note.length < 3) { $('#lossErr').textContent = L().review.noteRequired; return $('#lossNote').focus(); }
        $$('#drawer [data-loss]').forEach((x) => { x.disabled = true; });
        const { error } = await sb.rpc('crm_loss_decide', { p_lead: l.id, p_decision: b.dataset.loss, p_note: note });
        $$('#drawer [data-loss]').forEach((x) => { x.disabled = false; });
        if (error) { $('#lossErr').textContent = await errText(error); return; }
        toast(b.dataset.loss === 'confirm' ? t.confirmed : t.keptDone); await refresh({ quiet: true }); await loadLeadDetail(); renderDrawer();
      };
    });
  }
  function postopPanel(l) {
    const t = L().postop;
    const fs = S.postop.filter((f) => f.lead_id === l.id).sort((a, b) => a.due_on.localeCompare(b.due_on));
    if (!fs.length) return '';
    return `<div class="panel"><div class="sec-t">🩺 ${esc(t.panel)} · ${esc(t.opDate)}: ${esc(fmtDate(fs[0].op_date + 'T12:00:00Z', 'UTC'))}</div><div class="list">${fs.map((f) => `<div class="li li--static"><span class="grow"><span class="t">${esc(t.cp[f.checkpoint])} · ${esc(fmtDate(f.due_on + 'T12:00:00Z', 'UTC'))}</span>${f.done_at ? `<span class="s">${esc(f.done_name || '')}: ${esc(f.note || '')}</span>` : ''}</span>${postopChip(f)}${f.done_at ? '' : `<button class="btn btn--navy btn--sm" type="button" data-podone="${f.id}">${esc(t.markDone)}</button>`}</div>`).join('')}</div></div>`;
  }
  function bindClientPanel(l) {
    const t = L().review;
    const pb = $('#profBtn'); if (pb) pb.onclick = () => openProfile(l);
    const pe = $('#profEdit'); if (pe) pe.onclick = () => openProfile(l);
    const ra = $('#reactBtn'); if (ra) ra.onclick = async () => {
      const { error } = await sb.rpc('crm_lead_reactivate', { p_lead: l.id });
      if (error) return toast(await errText(error), true);
      toast(L().leadWindow.reactivated); await refresh({ quiet: true }); await loadLeadDetail(); renderDrawer();
    };
    const rq = $('#revReq'); if (rq) rq.onclick = async () => {
      rq.disabled = true;
      const { error } = await sb.rpc('crm_review_request', { p_lead: l.id });
      rq.disabled = false;
      if (error) return toast(await errText(error), true);
      toast(t.sent); await refresh({ quiet: true }); await loadLeadDetail(); renderDrawer();
    };
    $$('#drawer [data-decide]').forEach((b) => {
      b.onclick = async () => {
        const note = $('#revNote').value.trim();
        if (note.length < 3) { $('#revErr').textContent = t.noteRequired; return $('#revNote').focus(); }
        $$('#drawer [data-decide]').forEach((x) => { x.disabled = true; });
        const { error } = await sb.rpc('crm_review_decide', { p_lead: l.id, p_decision: b.dataset.decide, p_note: note });
        $$('#drawer [data-decide]').forEach((x) => { x.disabled = false; });
        if (error) { $('#revErr').textContent = await errText(error); return; }
        toast(t.decided); await refresh({ quiet: true }); await loadLeadDetail(); renderDrawer();
      };
    });
    const er = $('#eraseBtn'); if (er) er.onclick = () => openErase(l);
  }

  // The website assessment questions, filled by sales during the call ("New client").
  const SVC_CATEGORY = { 'hair-transplant': 'transplant', 'beard-moustache-transplant': 'transplant', 'scar-hair-transplant': 'transplant',
    'stem-cell-hair-therapy': 'treatment', 'g-cell-hair-therapy': 'treatment', 'regenera-activa': 'treatment', 'prp-hair-treatment': 'treatment', 'hair-mesotherapy': 'treatment' };
  const AGES = ['18–24', '25–34', '35–44', '45–54', '55–64', '65+'];
  const STAGE_SERVICES = ['hair-transplant', 'stem-cell-hair-therapy', 'g-cell-hair-therapy', 'regenera-activa', 'prp-hair-treatment', 'hair-mesotherapy'];
  function openProfile(l) {
    const t = L().profile; const a = l.answers || {};
    const st = { category: l.category || (SVC_CATEGORY[l.service] || null), service: l.service || null, goal: a.goal || null, prior: a.prior || null,
      age: l.age_range || null, gender: l.gender || null, stage: a.stage || null, month: l.preferred_month || null };
    const now = new Date();
    const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(now.getFullYear(), now.getMonth() + i, 1); return [`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, new Intl.DateTimeFormat(L().locale, { month: 'long', year: 'numeric' }).format(d)]; });
    const seg = (key, opts, label, cls = '') => `<div class="field"><span class="k">${esc(label)}</span><div class="seg seg--sm ${cls}" role="group" data-seg="${key}">${opts.map(([v, txt]) => `<button type="button" data-v="${esc(v)}" aria-pressed="${st[key] === v}">${txt}</button>`).join('')}</div></div>`;
    openModal(`<div class="modal__h"><div><h2>👤 ${esc(l.profile_at ? t.editTitle : t.title)} — ${esc(l.name)}</h2><p>${esc(t.sub)}</p></div></div>
      <form class="modal__b" id="prf" novalidate>
        ${seg('category', [['transplant', esc(t.cat.transplant)], ['treatment', esc(t.cat.treatment)], ['unsure', esc(t.cat.unsure)]], t.category)}
        <div class="field" id="prsvcf"><label for="prsvc">${esc(t.service)}</label><select class="select" id="prsvc"></select></div>
        ${seg('goal', ['improve_appearance', 'restore_function', 'correct_previous_treatment', 'unsure'].map((v) => [v, esc(L().answers[v])]), t.goal)}
        ${seg('prior', ['no', 'yes', 'unsure'].map((v) => [v, esc(L().answers[v])]), t.prior)}
        ${seg('age', AGES.map((v) => [v, `<span class="ltr">${esc(v)}</span>`]), t.age)}
        ${seg('gender', ['male', 'female', 'undisclosed'].map((v) => [v, esc(t.genders[v])]), t.gender)}
        <div class="field" id="prstagef"><span class="k">${esc(t.stage)}</span><div class="stages-pick" id="prstage"></div></div>
        <div class="field"><label for="prmonth">${esc(t.month)}</label><select class="select" id="prmonth"><option value="">—</option>${months.map(([v, txt]) => `<option value="${v}"${st.month === v ? ' selected' : ''}>${esc(txt)}</option>`).join('')}<option value="unsure"${st.month === 'unsure' ? ' selected' : ''}>${esc(t.monthUnsure)}</option></select></div>
        <div class="field"><label for="premail">${esc(t.email)}</label><input class="input ltr" id="premail" type="email" dir="ltr" value="${esc(l.email || '')}" placeholder="name@gmail.com"></div>
        <div class="field"><label for="prnote">${esc(t.note)}</label><textarea class="textarea" id="prnote" maxlength="2000" placeholder="${esc(t.notePh)}"></textarea></div>
        <label class="chk prconsent"><input type="checkbox" id="prconsent"${l.consent_given ? ' checked' : ''}> ${esc(t.consent)}</label>
        <p class="hint">${esc(t.photosHint)}</p>
        <p class="form-err" id="prerr" role="alert"></p>
      </form>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="prf" id="prsave">${esc(l.profile_at ? t.saveEdit : t.save)}</button></div>`, { dismissable: false });
    const drawServices = () => {
      const list = Object.keys(SVC_CATEGORY).filter((k) => !st.category || st.category === 'unsure' || SVC_CATEGORY[k] === st.category);
      $('#prsvcf').hidden = st.category === 'unsure';
      if (st.service && !list.includes(st.service)) st.service = null;
      $('#prsvc').innerHTML = `<option value="">—</option>${list.map((k) => `<option value="${k}"${st.service === k ? ' selected' : ''}>${esc(svcName(k))}</option>`).join('')}`;
    };
    const drawStages = () => {
      const show = st.category === 'unsure' || st.category === 'treatment' || STAGE_SERVICES.includes(st.service);
      $('#prstagef').hidden = !show; if (!show) { st.stage = null; return; }
      const female = st.gender === 'female';
      const opts = female ? [1, 2, 3].map((n) => `ludwig-${n}`) : [1, 2, 3, 4, 5, 6, 7].map((n) => `norwood-${n}`);
      if (st.stage && st.stage !== 'unsure' && !opts.includes(st.stage)) st.stage = null;
      $('#prstage').innerHTML = opts.map((v) => `<button type="button" class="stg" data-stage="${v}" aria-pressed="${st.stage === v}"><img src="assets/img/stages/${v}.svg" alt="" width="64" height="64"><span>${esc(v.replace('norwood-', 'Norwood ').replace('ludwig-', 'Ludwig '))}</span></button>`).join('')
        + `<button type="button" class="stg stg--txt" data-stage="unsure" aria-pressed="${st.stage === 'unsure'}">${esc(L().answers.unsure)}</button>`;
      $$('#prstage [data-stage]').forEach((b) => { b.onclick = () => { st.stage = b.dataset.stage; $$('#prstage [data-stage]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); }; });
    };
    $$('#prf [data-seg]').forEach((g) => {
      $$('[data-v]', g).forEach((b) => {
        b.onclick = () => {
          st[g.dataset.seg] = b.dataset.v; $$('[data-v]', g).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
          if (g.dataset.seg === 'category') { drawServices(); drawStages(); }
          if (g.dataset.seg === 'gender') drawStages();
        };
      });
    });
    $('#prsvc').onchange = (e) => { st.service = e.target.value || null; drawStages(); };
    drawServices(); drawStages();
    $('#prf').onsubmit = async (e) => {
      e.preventDefault(); $('#prerr').textContent = '';
      st.month = $('#prmonth').value || null;
      const miss = [];
      if (!st.category) miss.push(t.category); if (st.category !== 'unsure' && !st.service) miss.push(t.service);
      if (!st.goal) miss.push(t.goal); if (!st.prior) miss.push(t.prior); if (!st.age) miss.push(t.age); if (!st.gender) miss.push(t.gender);
      if (!$('#prstagef').hidden && !st.stage) miss.push(t.stage); if (!st.month) miss.push(t.month);
      if (miss.length) { $('#prerr').textContent = t.missing(miss.join('، ')); return; }
      if (!$('#prconsent').checked) { $('#prerr').textContent = L().errors.CONSENT_REQUIRED; return; }
      const btn = $('#prsave'); btn.disabled = true;
      const { error } = await sb.rpc('crm_client_profile', { p_lead: l.id, p_category: st.category, p_service: st.category === 'unsure' ? null : st.service,
        p_goal: st.goal, p_prior: st.prior, p_age: st.age, p_gender: st.gender, p_stage: $('#prstagef').hidden ? null : st.stage, p_month: st.month,
        p_email: $('#premail').value.trim() || null, p_consent: true, p_note: $('#prnote').value.trim() || null });
      btn.disabled = false;
      if (error) { $('#prerr').textContent = await errText(error); return; }
      closeModal(); toast(t.saved);
      await refresh({ quiet: true }); await loadLeadDetail(); renderDrawer();
    };
  }

  // Erase everything of a patient (their key: the client file, plus any other file with the same phone number).
  function openErase(l) {
    const t = L().erase; const word = t.word;
    openModal(`<div class="modal__h"><div><h2>🗑 ${esc(t.title)} — ${esc(l.name)}</h2><p>${esc(t.sub)}</p></div></div>
      <form class="modal__b" id="erf" novalidate><p class="notice">${esc(t.warn)}</p>
        <div class="field mt"><label for="erreason">${esc(t.reason)}</label><input class="input" id="erreason" maxlength="300" placeholder="${esc(t.reasonPh)}"></div>
        <div class="field"><label for="erword">${esc(t.type(word))}</label><input class="input" id="erword" autocomplete="off"></div><p class="form-err" id="errerr" role="alert"></p></form>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--danger" type="submit" form="erf" id="ergo">${esc(t.go)}</button></div>`);
    $('#erf').onsubmit = async (e) => {
      e.preventDefault();
      if ($('#erword').value.trim() !== word) { $('#errerr').textContent = t.type(word); return; }
      $('#ergo').disabled = true;
      try {
        const r = await adminCall({ action: 'erase_patient', lead_id: l.id, reason: $('#erreason').value.trim() || null });
        closeModal(); closeDrawer(); toast(t.done(r.records, r.files)); await refresh({ quiet: true });
      } catch (err) { $('#ergo').disabled = false; $('#errerr').textContent = await errText(err); }
    };
  }

  // Telegram alerts for the doctor: open the clinic bot with a one-time code, press Start, then confirm here.
  async function openTelegramLink() {
    const t = L().tg;
    let data; try { ({ data } = await sb.functions.invoke('crm-daily', { body: { action: 'tg_link_start' } })); } catch { data = null; }
    if (!data?.url) return toast(L().errors.generic, true);
    openModal(`<div class="modal__h"><div><h2>🔔 ${esc(t.title)}</h2><p>${esc(t.sub)}</p></div></div>
      <div class="modal__b"><ol class="tg-steps"><li>${esc(t.step1)} <a class="btn btn--navy btn--sm" href="${esc(data.url)}" target="_blank" rel="noopener noreferrer">${esc(t.open)}</a></li><li>${esc(t.step2)}</li><li>${esc(t.step3)}</li></ol><p class="form-err" id="tgerr" role="alert"></p></div>
      <div class="modal__f"><button class="linkbtn spacer" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="button" id="tgcheck">${esc(t.check)}</button></div>`);
    $('#tgcheck').onclick = async () => {
      $('#tgcheck').disabled = true;
      const { data: r } = await sb.functions.invoke('crm-daily', { body: { action: 'tg_link_check' } });
      $('#tgcheck').disabled = false;
      if (!r?.linked) { $('#tgerr').textContent = t.notYet; return; }
      S.me.telegram_chat_id = 'linked'; closeModal(); toast(t.done); renderShell(); renderView();
    };
  }

  // Doctor: cases waiting for approval (oldest first), then recent decisions.
  VIEWS.cases = () => {
    const t = L().review;
    return { title: t.casesTitle, sub: t.casesSub, body: () => {
      const pending = S.leads.filter((l) => l.review_status === 'pending').sort((a, b) => Date.parse(a.review_requested_at) - Date.parse(b.review_requested_at));
      const done = S.leads.filter((l) => l.review_status && l.review_status !== 'pending').sort((a, b) => Date.parse(b.reviewed_at) - Date.parse(a.reviewed_at)).slice(0, 30);
      const losses = S.leads.filter((l) => l.loss_status === 'pending').sort((a, b) => Date.parse(a.loss_requested_at) - Date.parse(b.loss_requested_at));
      const lo = L().loss;
      const lossBox = `<div class="panel mb"><h3>⚠ ${esc(lo.listTitle)}<span class="ct">${losses.length}</span></h3><div class="list">${losses.map((l) => leadRow(l, `<span class="chip">${esc(L().lostReasons[l.loss_reason] || l.loss_reason)} · ${esc(dur(Date.now() - Date.parse(l.loss_requested_at)))}</span>`)).join('') || `<p class="empty">${esc(lo.none)}</p>`}</div></div>`;
      const tg = S.me.telegram_chat_id ? '' : `<p class="notice mb">🔔 ${esc(L().tg.hint)} <button class="linkbtn" type="button" id="tgFromCases">${esc(L().tg.menu)}</button></p>`;
      return `${tg}${lossBox}<div class="grid grid--2"><div class="panel"><h3>⏳ ${esc(t.pendingList)}<span class="ct">${pending.length}</span></h3><div class="list">${pending.map((l) => leadRow(l, `<span class="chip">${esc(dur(Date.now() - Date.parse(l.review_requested_at)))}</span>`)).join('') || `<p class="empty">${esc(t.nonePending)}</p>`}</div></div>
        <div class="panel"><h3>✔ ${esc(t.doneList)}<span class="ct">${done.length}</span></h3><div class="list">${done.map((l) => leadRow(l, reviewPill(l))).join('') || `<p class="empty">${esc(L().common.none)}</p>`}</div></div></div>`;
    }, bindBody: () => { const b = $('#tgFromCases'); if (b) b.onclick = () => openTelegramLink(); } };
  };

  // Previous clients (status 'cold'): old leads imported from Excel and leads past their 90-day window.
  // The clinic admin / Dr. Ahmed select some and assign them to a sales person, where they appear as new leads.
  VIEWS.cold = () => {
    const t = L().leadWindow;
    if (!S.prevSel) S.prevSel = new Set();
    const sellers = () => S.staff.filter((x) => x.active && x.role === 'coordinator');
    return { title: t.coldTitle, sub: t.coldSub,
      tools: `<div class="toolbar no-print prev-tools"><input class="input" id="coldq" placeholder="${esc(L().common.search)}" value="${esc(S.coldQ || '')}" style="max-width:300px">
        <span class="grow"></span><span class="chip" id="prevCount"></span>
        <select class="select" id="prevTo" aria-label="${esc(t.assignTo)}" style="max-width:220px">${sellers().map((x) => `<option value="${x.user_id}">${esc(x.full_name || x.email)}</option>`).join('')}</select>
        <button class="btn btn--primary btn--sm" type="button" id="prevGo">${esc(t.assignBtn)}</button></div>`,
      bind: () => {
        $('#coldq').oninput = (e) => { S.coldQ = e.target.value; refreshBody(); };
        $('#prevGo').onclick = async () => {
          const ids = [...S.prevSel]; const to = $('#prevTo').value;
          if (!ids.length) return toast(t.pickFirst, true);
          if (!to) return toast(L().errors.BAD_ASSIGNEE, true);
          $('#prevGo').disabled = true;
          const { data, error } = await sb.rpc('crm_previous_assign', { p_leads: ids, p_user: to });
          $('#prevGo').disabled = false;
          if (error) return toast(await errText(error), true);
          S.prevSel.clear(); toast(t.assigned(data || 0, staffName(to))); await refresh({ quiet: true }); updatePrevCount();
        };
        updatePrevCount();
      },
      body: () => {
        const list = prevList();
        const all = list.length && list.every((l) => S.prevSel.has(l.id));
        return `<p class="muted" style="margin:0 0 10px">${esc(t.coldCount(list.length))}</p>
          <div class="tablewrap"><table class="prev"><thead><tr><th style="width:36px"><input type="checkbox" id="prevAll" aria-label="${esc(t.selectAll)}"${all ? ' checked' : ''}></th><th>${esc(t.colName)}</th><th>${esc(L().lead.phone)}</th><th>${esc(L().lead.source)}</th><th>${esc(t.since)}</th></tr></thead><tbody>
          ${list.slice(0, 500).map((l) => `<tr><td><input type="checkbox" data-sel="${l.id}"${S.prevSel.has(l.id) ? ' checked' : ''} aria-label="${esc(l.name)}"></td><td><button class="linkbtn" type="button" data-lead="${l.id}">${esc(l.name)}</button>${l.answers?.import?.file ? `<div class="muted" style="font-size:.78rem">⇪ ${esc(l.answers.import.file)}</div>` : ''}</td><td class="ltr tnum">${esc(l.phone)}</td><td>${esc(L().sources[l.source] || l.source)}</td><td>${esc(fmtDate(l.cold_at || l.window_start || l.created_at))}</td></tr>`).join('')}
          </tbody></table></div>${list.length ? '' : `<p class="empty">${esc(t.coldEmpty)}</p>`}${list.length > 500 ? `<p class="muted">${esc(t.first500)}</p>` : ''}`;
      },
      bindBody: () => {
        $$('#vbody [data-sel]').forEach((c) => { c.onchange = () => { if (c.checked) S.prevSel.add(c.dataset.sel); else S.prevSel.delete(c.dataset.sel); updatePrevCount(); }; });
        const al = $('#prevAll');
        if (al) al.onchange = () => { prevList().slice(0, 500).forEach((l) => { if (al.checked) S.prevSel.add(l.id); else S.prevSel.delete(l.id); }); refreshBody(); updatePrevCount(); };
      } };
  };
  function prevList() {
    const q = (S.coldQ || '').trim().toLowerCase();
    return S.leads.filter((l) => l.status === 'cold' && (!q || `${l.name} ${l.phone}`.toLowerCase().includes(q)))
      .sort((a, b) => Date.parse(b.cold_at || b.created_at) - Date.parse(a.cold_at || a.created_at));
  }
  function updatePrevCount() {
    const c = $('#prevCount'); if (!c) return;
    const ids = new Set(S.leads.filter((l) => l.status === 'cold').map((l) => l.id));
    [...S.prevSel].forEach((id) => { if (!ids.has(id)) S.prevSel.delete(id); });
    c.textContent = L().leadWindow.selected(S.prevSel.size);
  }

  // ---------------------------------------------------------------- appointment actions
  function openAppt(id) {
    const a = S.appts.find((x) => x.id === id); if (!a) return;
    const l = S.leads.find((x) => x.id === a.lead_id); const t = L().apptModal; const tz = clinicTz(a.branch);
    const closed = ['completed', 'cancelled', 'no_show'].includes(a.status);
    const started = Date.parse(a.starts_at) <= Date.now();
    const actions = isDoctor() || a.status === 'completed' ? [] : closed ? ['reschedule'] : ['complete', 'no_show', 'confirm', 'reschedule', 'cancel'].filter((x) => !(x === 'confirm' && a.status === 'confirmed') && (started || !['complete', 'no_show'].includes(x)));
    const st = { action: null, date: tzYMD(new Date(a.starts_at), tz), minutes: Math.round((Date.parse(a.ends_at) - Date.parse(a.starts_at)) / MIN), slot: null, bslots: [], day: null };
    const blk = !!a.kind && isBlocks(a.branch);   // booked into the doctor's schedule: reschedule picks another published slot
    openModal(`<div class="modal__h"><div><h2>${esc(t.title)} — ${esc(l?.name || '—')}</h2><p>${a.kind ? esc(L().kinds[a.kind]) + ' · ' : ''}${esc(L().clinics[a.branch])} · ${esc(fmtLongDay(st.date))} · <span class="ltr">${tzHM(new Date(a.starts_at), tz)}–${tzHM(new Date(a.ends_at), tz)}</span></p></div></div>
      <form class="modal__b" id="apf" novalidate>
        <div class="dl" style="margin-bottom:14px"><div><div class="k">${esc(t.status)}</div><div class="v">${apptPill(a.status)}</div></div><div><div class="k">${esc(L().lead.service)}</div><div class="v">${esc(svcName(a.service || l?.service))}</div></div></div>
        ${actions.length ? `<div class="field"><span class="k">${esc(t.action)}</span><div class="seg">${actions.map((x) => `<button type="button" data-act="${x}" aria-pressed="false" style="--c:${x === 'cancel' || x === 'no_show' ? 'var(--bad)' : x === 'reschedule' ? 'var(--s-new)' : 'var(--s-booked)'}">${esc(L().apptActions[x])}</button>`).join('')}</div>${started ? '' : `<p class="seg-hint">${esc(L().attend.notYet)}</p>`}</div>
        <div id="aresched" hidden>${blk ? `<div class="field"><span class="k">${esc(L().outcome.day)}</span><div class="days" id="adays"></div></div><div class="slots" id="aslots"></div></div>` : `<div class="row2"><div class="field"><label for="adate">${esc(t.newDate)}</label><input class="input" type="date" id="adate" value="${st.date}" min="${tzYMD(new Date(), tz)}"></div><div class="field"><label for="amin">${esc(L().outcome.duration)}</label><select class="select" id="amin">${DURATIONS.map((m) => `<option value="${m}"${st.minutes === m ? ' selected' : ''}>${esc(L().outcome.mins[m])}</option>`).join('')}</select></div></div><div class="slots" id="aslots"></div></div>`}
        <div id="arev" hidden><div class="row2"><div class="field"><label for="arevv">${esc(t.revenue)}</label><input class="input tnum" type="number" min="0" id="arevv"></div><div class="field"><label for="acur">${esc(t.currency)}</label><select class="select" id="acur">${['EGP', 'EUR', 'USD', 'TRY', 'GBP'].map((k) => `<option>${k}</option>`).join('')}</select></div></div></div>
        <div class="field"><label for="acom">${esc(t.comment)}</label><textarea class="textarea" id="acom" maxlength="4000"></textarea></div>
        <p class="form-err" id="aerr" role="alert"></p>` : ''}
      </form>
      <div class="modal__f">${l ? `<button class="linkbtn spacer" type="button" id="aopen">${esc(t.openLead)}</button>` : '<span class="spacer"></span>'}<button class="btn btn--ghost" type="button" data-close>${esc(L().common.close)}</button>${actions.length ? `<button class="btn btn--primary" type="submit" form="apf" id="asave" disabled>${esc(t.save)}</button>` : ''}</div>`);
    const ao = $('#aopen'); if (ao) ao.onclick = () => { closeModal(); openLead(l.id); };
    if (!actions.length) return;
    const validate = () => { $('#asave').disabled = !(st.action && $('#acom').value.trim().length >= 3 && (st.action !== 'reschedule' || st.slot)); };
    const loadSlots = async () => {
      st.slot = null; const box = $('#aslots'); box.innerHTML = `<p class="empty">${esc(L().common.loading)}</p>`;
      if (blk) {
        try { st.bslots = await fetchBlockSlots(a.branch, a.kind); } catch (e) { box.innerHTML = `<p class="form-err">${esc(await errText(e))}</p>`; return validate(); }
        const active = ['scheduled', 'confirmed'].includes(a.status);
        blockPicker(st, { daysEl: $('#adays'), slotsEl: box, tz, mine: (s) => (active && s.block_id === a.block_id && Date.parse(s.slot_start) === Date.parse(a.starts_at) ? 1 : 0), onPick: validate });
        return validate();
      }
      const { data, error } = await sb.rpc('crm_availability', { p_branch: a.branch, p_from: st.date, p_days: 1 });
      if (error) { box.innerHTML = `<p class="form-err">${esc(await errText(error))}</p>`; return; }
      const slots = data || [];
      if (!slots.length) { box.innerHTML = `<p class="empty">${esc(L().outcome.closed)}</p>`; validate(); return; }
      const slotMin = (Date.parse(slots[0].slot_end) - Date.parse(slots[0].slot_start)) / MIN; const need = Math.max(1, Math.ceil(st.minutes / slotMin));
      // The appointment being moved still occupies its old slot; count it as free for itself.
      const mine = (s) => (Date.parse(a.starts_at) < Date.parse(s.slot_end) && Date.parse(a.ends_at) > Date.parse(s.slot_start) && ['scheduled', 'confirmed'].includes(a.status) ? 1 : 0);
      box.innerHTML = slots.map((s, i) => {
        const why = slotProblem(slots, i, need, Date.now(), mine);
        return `<button type="button" class="slot" data-slot="${esc(s.slot_start)}" aria-pressed="false"${why ? ' disabled' : ''}><span class="ltr tnum">${tzHM(new Date(s.slot_start), tz)}</span><small>${why ? esc(L().outcome[why]) : esc(L().outcome.free(s.capacity - s.booked + mine(s)))}</small></button>`;
      }).join('');
      $$('#aslots .slot').forEach((b) => { b.onclick = () => { st.slot = b.dataset.slot; $$('#aslots .slot').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); validate(); }; });
      validate();
    };
    $$('[data-act]').forEach((b) => { b.onclick = () => { st.action = b.dataset.act; $$('[data-act]').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); $('#aresched').hidden = st.action !== 'reschedule'; $('#arev').hidden = st.action !== 'complete'; if (st.action === 'reschedule') loadSlots(); validate(); }; });
    if (!blk) {
      $('#adate').onchange = (e) => { st.date = e.target.value; loadSlots(); };
      $('#amin').onchange = (e) => { st.minutes = Number(e.target.value); loadSlots(); };
    }
    $('#acom').addEventListener('input', validate);
    $('#apf').onsubmit = async (e) => {
      e.preventDefault(); if ($('#asave').disabled) return;
      $('#asave').disabled = true;
      const p = { p_id: a.id, p_action: st.action, p_comment: $('#acom').value.trim() };
      if (st.action === 'reschedule') { p.p_start = st.slot; if (!blk) p.p_minutes = st.minutes; }
      if (st.action === 'complete' && $('#arevv').value !== '') { p.p_revenue = Number($('#arevv').value); p.p_currency = $('#acur').value; }
      const { error } = await sb.rpc('crm_appointment_update', p);
      if (error) { $('#aerr').textContent = await errText(error); $('#asave').disabled = false; return; }
      closeModal(); toast(st.action === 'complete' && a.kind === 'operation' ? L().attend.opDone : t.done); await refresh({ quiet: true });
      if (S.open) { await loadLeadDetail(); renderDrawer(); }
    };
  }

  // ---------------------------------------------------------------- photos (library, gallery, compare, upload)
  // A patient's photos: CRM uploads (before / after / follow-up / other) newest first, then the website assessment photos.
  function photoItems(l) {
    const crm = S.lphotos.filter((p) => p.lead_id === l.id)
      .sort((a, b) => b.taken_on.localeCompare(a.taken_on) || b.created_at.localeCompare(a.created_at));
    const assess = (l.photo_paths || []).filter(Boolean).map((path) => ({ path, kind: 'assessment', taken_on: l.created_at.slice(0, 10) }));
    return [...crm, ...assess];
  }
  const kindLabel = (it) => (it.kind === 'follow_up' ? L().photosView.month(it.follow_up_month) : L().photosView.kinds[it.kind] || it.kind);
  async function signPaths(paths) {
    const now = Date.now();
    const need = [...new Set(paths)].filter((p) => p && !(S.urls.get(p)?.exp > now + 5 * MIN));
    for (let i = 0; i < need.length; i += 100) {
      const { data } = await sb.storage.from('lead-photos').createSignedUrls(need.slice(i, i + 100), 3600);
      (data || []).forEach((x) => { if (x.signedUrl) S.urls.set(x.path, { url: x.signedUrl, exp: now + 3600e3 }); });
    }
  }
  const addMonths = (iso, m) => { const d = new Date(iso); d.setMonth(d.getMonth() + m); return d; };
  // Treated patients (last completed appointment) whose 3/6/12-month follow-up photos are missing.
  function followupsDue() {
    const last = new Map();
    for (const a of S.treated) if (!last.has(a.lead_id) || a.starts_at > last.get(a.lead_id).starts_at) last.set(a.lead_id, a);
    const out = [];
    for (const [leadId, a] of last) {
      const l = S.leads.find((x) => x.id === leadId); if (!l) continue;
      if (S.f.clinic !== 'all' && l.branch !== S.f.clinic) continue;
      for (const m of FU_DUE) {
        const due = addMonths(a.starts_at, m);
        if (due.getTime() > Date.now()) continue;
        if (S.lphotos.some((p) => p.lead_id === leadId && p.kind === 'follow_up' && p.follow_up_month >= m)) continue;
        out.push({ l, m, due, treated: a.starts_at }); break;
      }
    }
    return out.sort((a, b) => a.due - b.due);
  }

  VIEWS.photos = () => {
    const P = L().photosView;
    return { title: P.title, sub: P.sub, tools: toolsHTML({ owner: false }), body: () => {
      const q = S.f.q.trim().toLowerCase();
      const lastTreat = new Map(); S.treated.forEach((a) => { if (!lastTreat.has(a.lead_id) || a.starts_at > lastTreat.get(a.lead_id)) lastTreat.set(a.lead_id, a.starts_at); });
      const rows = visibleLeads({ includeIncomplete: true }).map((l) => ({ l, items: photoItems(l), t: lastTreat.get(l.id) }))
        .filter((r) => r.items.length || r.t)
        .sort((a, b) => (b.items[0]?.taken_on || b.t || '').localeCompare(a.items[0]?.taken_on || a.t || ''));
      const due = q ? [] : followupsDue();
      const counts = (items) => PHOTO_KINDS.map((k) => [k, items.filter((x) => x.kind === k).length]).filter(([, n]) => n).map(([k, n]) => `<span class="chip">${esc(P.kinds[k])} ${n}</span>`).join('');
      return `${q ? '' : `<div class="panel"><h3>⏰ ${esc(P.due)}<span class="ct">${due.length}</span></h3><p class="muted" style="margin:-6px 0 8px">${esc(P.dueSub)}</p><div class="list">${due.slice(0, 20).map((d) => `<div class="li"><span class="avatar">${esc(initials(d.l.name))}</span><button class="grow linklike" data-gallery="${d.l.id}"><span class="t">${esc(d.l.name)} ${flag(d.l.country)}</span><span class="s">${esc(P.month(d.m))} · ${esc(P.dueOn(fmtDate(d.due.toISOString())))} · ${esc(L().clinicShort[d.l.branch])}</span></button><button class="btn btn--navy btn--sm" data-upload="${d.l.id}" data-month="${d.m}">+ ${esc(P.upload)}</button></div>`).join('') || `<p class="empty">${esc(P.noDue)}</p>`}</div></div>`}
        <h3 class="mt" style="font-size:1.05rem;margin-bottom:10px">${esc(P.patients)} <span class="muted" style="font-size:.85rem">(${rows.length})</span></h3>
        <div class="pgrid">${rows.slice(0, 120).map((r) => `<button class="pcard" data-gallery="${r.l.id}"><span class="pcard__img">${r.items[0] ? `<img data-thumb="${esc(r.items[0].path)}" alt="${esc(r.l.name)}">` : '<span class="pcard__none">🖼</span>'}<span class="ph-tag">${esc(P.count(r.items.length))}</span></span><span class="pcard__b"><b>${flag(r.l.country)} ${esc(r.l.name)}</b><span class="muted">${esc(svcName(r.l.service))} · ${esc(L().clinicShort[r.l.branch])}</span>${r.t ? `<span class="muted">${esc(P.treated)}: ${esc(fmtDate(r.t, clinicTz(r.l.branch)))}</span>` : ''}<span class="pcard__chips">${counts(r.items)}</span></span></button>`).join('') || `<p class="empty">${esc(P.noPatients)}</p>`}</div>`;
    },
    bindBody: async () => {
      $$('#vbody [data-gallery]').forEach((el) => { el.onclick = () => openGallery(el.dataset.gallery); });
      $$('#vbody [data-upload]').forEach((el) => { el.onclick = () => { const l = S.leads.find((x) => x.id === el.dataset.upload); if (l) openUpload(l, { kind: 'follow_up', month: +el.dataset.month }); }; });
      const imgs = $$('#vbody img[data-thumb]');
      await signPaths(imgs.map((i) => i.dataset.thumb));
      imgs.forEach((i) => { const u = S.urls.get(i.dataset.thumb)?.url; if (u) i.src = u; });
    } };
  };

  async function openGallery(leadId) {
    const l = S.leads.find((x) => x.id === leadId); if (!l) return;
    const P = L().photosView;
    const st = { filter: 'all', compare: false, picked: [] };
    await signPaths(photoItems(l).map((x) => x.path));
    const draw = () => {
      const all = photoItems(l);
      const list = st.filter === 'all' ? all : all.filter((x) => x.kind === st.filter);
      const kinds = PHOTO_KINDS.filter((k) => all.some((x) => x.kind === k));
      const groups = PHOTO_KINDS.filter((k) => list.some((x) => x.kind === k)).map((k) => {
        const gi = list.filter((x) => x.kind === k);
        return `<div class="ggroup"><div class="sec-t">${esc(P.kinds[k])} <span class="muted">(${gi.length})</span></div><div class="ggrid">${gi.map((it) => { const idx = list.indexOf(it); const picked = st.picked.includes(idx); return `<button class="gitem${picked ? ' picked' : ''}" data-i="${idx}"><img src="${esc(S.urls.get(it.path)?.url || '')}" alt="${esc(kindLabel(it))}" loading="lazy"><span class="gcap"><b>${esc(kindLabel(it))}</b> · ${esc(fmtDate(it.taken_on + 'T12:00:00Z', 'UTC'))}${it.caption ? `<br>${esc(it.caption)}` : ''}</span></button>`; }).join('')}</div></div>`;
      }).join('');
      $('.modal').innerHTML = `<div class="modal__h"><div><h2>🖼 ${esc(l.name)} ${flag(l.country)}</h2><p>${esc(svcName(l.service))} · ${esc(L().clinics[l.branch])} · ${esc(P.count(all.length))}</p></div></div>
        <div class="modal__b"><div class="toolbar"><div class="chips-row"><button class="fchip" data-f="all" aria-pressed="${st.filter === 'all'}">${esc(P.all)}</button>${kinds.map((k) => `<button class="fchip" data-f="${k}" aria-pressed="${st.filter === k}">${esc(P.kinds[k])}</button>`).join('')}</div></div>
        ${st.compare ? `<p class="notice">↔ ${esc(P.compareHint)} (${st.picked.length}/2)</p>` : ''}
        ${groups || `<p class="empty">${esc(L().lead.noPhotos)}</p>`}</div>
        <div class="modal__f"><button class="btn btn--ghost btn--sm spacer" id="gCompare" aria-pressed="${st.compare}"${all.length < 2 ? ' disabled' : ''}>↔ ${esc(P.compare)}</button><button class="btn btn--navy btn--sm" id="gUpload">+ ${esc(P.upload)}</button><button class="btn btn--ghost btn--sm" data-close>${esc(L().common.close)}</button></div>`;
      $$('.modal [data-f]').forEach((b) => { b.onclick = () => { st.filter = b.dataset.f; st.picked = []; draw(); }; });
      $$('.modal [data-i]').forEach((b) => {
        b.onclick = () => {
          const i = +b.dataset.i;
          if (!st.compare) return viewer(list, i);
          st.picked = st.picked.includes(i) ? st.picked.filter((x) => x !== i) : [...st.picked, i].slice(-2);
          if (st.picked.length === 2) { const [a, c] = st.picked.map((x) => list[x]); st.picked = []; st.compare = false; draw(); return compareView(a, c); }
          draw();
        };
      });
      $('#gCompare').onclick = () => { st.compare = !st.compare; st.picked = []; draw(); };
      $('#gUpload').onclick = () => openUpload(l, { after: () => openGallery(l.id) });
    };
    openModal('<div></div>');
    $('.modal').classList.add('modal--wide');
    draw();
  }

  // Full-screen viewer with previous/next, keyboard and swipe.
  function viewer(items, index) {
    let i = index;
    const el = document.createElement('div'); el.className = 'lb'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
    const P = L().photosView; const rtl = L().dir === 'rtl';
    const draw = () => {
      const it = items[i];
      el.innerHTML = `<figure class="lb__fig"><img src="${esc(S.urls.get(it.path)?.url || '')}" alt="${esc(kindLabel(it))}"><figcaption><b>${esc(kindLabel(it))}</b> · ${esc(fmtDate(it.taken_on + 'T12:00:00Z', 'UTC'))}${it.caption ? ` · ${esc(it.caption)}` : ''}${it.uploaded_name ? ` · ${esc(P.by)} ${esc(it.uploaded_name)}` : ''} <span class="ltr">(${i + 1}/${items.length})</span></figcaption></figure>
        <button class="lb__btn lb__x" data-x aria-label="${esc(L().common.close)}">✕</button>
        ${items.length > 1 ? `<button class="lb__btn lb__prev" data-prev aria-label="${esc(L().common.prev)}">${rtl ? '›' : '‹'}</button><button class="lb__btn lb__next" data-next aria-label="${esc(L().common.next)}">${rtl ? '‹' : '›'}</button>` : ''}
        ${isAdmin() && it.id ? `<button class="btn btn--danger btn--sm lb__del" data-del>${esc(P.del)}</button>` : ''}`;
    };
    const move = (d) => { i = (i + d + items.length) % items.length; draw(); };
    const close = () => { el.remove(); document.removeEventListener('keydown', key); };
    const key = (e) => { if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') move(rtl ? -1 : 1); if (e.key === 'ArrowLeft') move(rtl ? 1 : -1); };
    el.addEventListener('click', async (e) => {
      if (e.target === el || e.target.closest('[data-x]')) return close();
      if (e.target.closest('[data-prev]')) return move(-1);
      if (e.target.closest('[data-next]')) return move(1);
      if (e.target.closest('[data-del]')) {
        const it = items[i]; if (!window.confirm(P.delConfirm)) return;
        const { error } = await sb.from('lead_photos').delete().eq('id', it.id);
        if (error) return toast(await errText(error), true);
        await sb.storage.from('lead-photos').remove([it.path]);
        S.lphotos = S.lphotos.filter((x) => x.id !== it.id); toast(P.deleted); close();
        if ($('.modal--wide')) openGallery(it.lead_id); if (S.open) renderDrawer(); refreshBody();
      }
    });
    let x0 = null;
    el.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    el.addEventListener('touchend', (e) => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) move((dx < 0) !== rtl ? 1 : -1); x0 = null; });
    document.addEventListener('keydown', key);
    draw(); document.body.appendChild(el);
  }

  function compareView(a, b) {
    const [x, y] = [a, b].sort((p, q) => p.taken_on.localeCompare(q.taken_on));
    const el = document.createElement('div'); el.className = 'lb lb--compare'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true');
    const fig = (it) => `<figure class="lb__fig"><img src="${esc(S.urls.get(it.path)?.url || '')}" alt="${esc(kindLabel(it))}"><figcaption><b>${esc(kindLabel(it))}</b> · ${esc(fmtDate(it.taken_on + 'T12:00:00Z', 'UTC'))}</figcaption></figure>`;
    el.innerHTML = `<div class="cmp">${fig(x)}${fig(y)}</div><button class="lb__btn lb__x" aria-label="${esc(L().common.close)}">✕</button>`;
    const close = () => { el.remove(); document.removeEventListener('keydown', key); };
    const key = (e) => { if (e.key === 'Escape') close(); };
    el.addEventListener('click', (e) => { if (e.target === el || e.target.closest('.lb__x')) close(); });
    document.addEventListener('keydown', key); document.body.appendChild(el);
  }

  // Resize to max 2400 px and re-encode as JPEG: smaller uploads and no EXIF/GPS metadata.
  async function prepImage(file) {
    const ok = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
    const ext0 = (file.name.split('.').pop() || '').toLowerCase();
    if (!ok.includes(file.type) && !['heic', 'heif'].includes(ext0)) throw new Error('badType');
    try {
      const bmp = await createImageBitmap(file);
      const k = Math.min(1, 2400 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
      if (!blob) throw new Error('encode');
      return { blob, ext: 'jpg', type: 'image/jpeg' };
    } catch {
      // Browser cannot decode (e.g. HEIC outside Safari): upload the original if it fits the bucket rules.
      if (file.size > 10 * 1024 * 1024) throw new Error('tooLarge');
      const type = ok.includes(file.type) ? file.type : 'image/heic';
      return { blob: file, ext: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif' }[type], type };
    }
  }

  function openUpload(l, opts = {}) {
    const P = L().photosView;
    const today = new Date().toISOString().slice(0, 10);
    openModal(`<div class="modal__h"><div><h2>${esc(P.uploadTitle)} — ${esc(l.name)}</h2><p>${esc(svcName(l.service))} · ${esc(L().clinics[l.branch])}</p></div></div>
      <form class="modal__b" id="upf" novalidate>
        <div class="row2"><div class="field"><label for="upk">${esc(P.kind)}</label><select class="select" id="upk">${['before', 'after', 'follow_up', 'other'].map((k) => `<option value="${k}"${(opts.kind || 'before') === k ? ' selected' : ''}>${esc(P.kinds[k])}</option>`).join('')}</select></div>
          <div class="field" id="upmw"><label for="upm">${esc(P.followMonth)}</label><select class="select" id="upm">${FU_MONTHS.map((m) => `<option value="${m}"${(opts.month || 3) === m ? ' selected' : ''}>${esc(P.month(m))}</option>`).join('')}</select></div></div>
        <div class="row2"><div class="field"><label for="upd">${esc(P.takenOn)}</label><input class="input" type="date" id="upd" value="${today}" max="${today}"></div>
          <div class="field"><label for="upc">${esc(P.caption)}</label><input class="input" id="upc" maxlength="300"></div></div>
        <div class="field"><label for="upfiles">${esc(P.files)}</label><input class="input" type="file" id="upfiles" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif" multiple><span class="hint">${esc(P.filesHint)}</span></div>
        <div class="upprev" id="upprev"></div>
        <p class="form-err" id="uperr" role="alert"></p><p class="muted" id="upstat"></p>
      </form>
      <div class="modal__f"><span class="spacer"></span><button class="btn btn--ghost" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="submit" form="upf" id="upgo">${esc(P.upload)}</button></div>`);
    const syncKind = () => { $('#upmw').hidden = $('#upk').value !== 'follow_up'; };
    $('#upk').onchange = syncKind; syncKind();
    $('#upfiles').onchange = () => {
      $('#upprev').innerHTML = Array.from($('#upfiles').files).slice(0, 12).map((f) => `<span class="chip">${esc(f.name.slice(0, 28))} · ${(f.size / 1048576).toFixed(1)} MB</span>`).join('');
    };
    $('#upf').onsubmit = async (e) => {
      e.preventDefault();
      const files = Array.from($('#upfiles').files);
      if (!files.length) { $('#uperr').textContent = P.noFiles; return; }
      const kind = $('#upk').value, month = kind === 'follow_up' ? Number($('#upm').value) : null;
      const taken = $('#upd').value || today, caption = $('#upc').value.trim() || null;
      $('#upgo').disabled = true; $('#uperr').textContent = '';
      let done = 0;
      for (const [n, f] of files.entries()) {
        $('#upstat').textContent = P.uploading(n + 1, files.length);
        try {
          const img = await prepImage(f);
          const path = `${l.id}/crm/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${img.ext}`;
          const up = await sb.storage.from('lead-photos').upload(path, img.blob, { contentType: img.type, upsert: false });
          if (up.error) throw up.error;
          const { data: row, error } = await sb.from('lead_photos').insert({ lead_id: l.id, path, kind, follow_up_month: month, taken_on: taken, caption, uploaded_by: S.me.user_id, uploaded_name: S.me.full_name || S.me.email }).select().single();
          if (error) throw error;
          S.lphotos.unshift(row); done++;
        } catch (err) {
          $('#uperr').textContent = P[err.message] || await errText(err);
        }
      }
      $('#upgo').disabled = false; $('#upstat').textContent = '';
      if (!done) return;
      toast(P.uploaded(done)); closeModal();
      if (S.open === l.id) { await loadLeadDetail(); renderDrawer(); }
      refreshBody();
      opts.after?.();
    };
  }

  // ---------------------------------------------------------------- import old leads (Excel / CSV)
  const canImport = () => !!S.me && (isAdmin() || (S.me.role === 'coordinator' && GROUPS.includes(S.me.branch)));
  const IMP_FIELDS = ['name', 'phone', 'email', 'service', 'status', 'created', 'notes', 'country'];
  const IMP_MAX = 5000, IMP_CHUNK = 500;
  const arNorm = (s) => String(s ?? '').replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 1632).replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 1776);
  const hdrKey = (s) => arNorm(s).toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[ً-ْـ]/g, '').replace(/[^a-z0-9؀-ۿ]/g, '');
  const IMP_SYN = {
    name: ['name', 'fullname', 'clientname', 'patientname', 'customername', 'customer', 'client', 'patient', 'الاسم', 'اسم', 'اسمالعميل', 'اسمالمريض', 'العميل', 'المريض', 'الاسمبالكامل', 'الاسمالكامل'],
    phone: ['phone', 'mobile', 'mobilenumber', 'phonenumber', 'phoneno', 'tel', 'telephone', 'whatsapp', 'whatsappnumber', 'number', 'cell', 'contact', 'رقم', 'الرقم', 'رقمالهاتف', 'الهاتف', 'هاتف', 'الموبايل', 'موبايل', 'رقمالموبايل', 'تليفون', 'التليفون', 'رقمالتليفون', 'جوال', 'الجوال', 'رقمالجوال', 'واتساب', 'واتس', 'رقمالواتس', 'رقمالواتساب', 'محمول', 'المحمول'],
    email: ['email', 'emailaddress', 'mail', 'البريد', 'الايميل', 'ايميل', 'البريدالالكتروني'],
    service: ['service', 'procedure', 'treatment', 'operation', 'interest', 'interestedin', 'الخدمه', 'العمليه', 'نوعالعمليه', 'الاجراء', 'نوعالخدمه', 'العلاج', 'الخدمهالمطلوبه'],
    status: ['status', 'stage', 'state', 'leadstatus', 'الحاله', 'المرحله', 'الوضع', 'حالهالعميل'],
    created: ['date', 'createdat', 'created', 'datecreated', 'leaddate', 'createddate', 'التاريخ', 'تاريخ', 'تاريخالتسجيل', 'تاريخالطلب', 'تاريخالتواصل', 'تاريخالاضافه'],
    notes: ['notes', 'note', 'comment', 'comments', 'remarks', 'feedback', 'ملاحظات', 'ملاحظه', 'تعليق', 'التعليق', 'الملاحظات', 'التعليقات'],
    country: ['country', 'nationality', 'الدوله', 'البلد', 'الجنسيه'],
  };
  const IMP_STAGE = [
    ['lost', ['notinterested', 'غيرمهتم', 'lost', 'cancel', 'ملغي', 'الغاء', 'مرفوض', 'رفض', 'لايرغب', 'خساره', 'مفقود', 'غيرمناسب', 'wrongnumber', 'رقمخطا']],
    ['booked', ['booked', 'reserved', 'done', 'operated', 'completed', 'تمالحجز', 'محجوز', 'حجز', 'تمتالعمليه', 'عملالعمليه', 'تمالعلاج']],
    ['qualified', ['qualified', 'interested', 'hot', 'مهتم', 'مؤهل', 'محتمل', 'مهتمجدا']],
    ['contacted', ['contacted', 'followup', 'noanswer', 'تمالتواصل', 'تواصل', 'متابعه', 'لميرد', 'مردش', 'فيانتظار']],
    ['new', ['new', 'جديد', 'لميتمالتواصل']],
  ];
  const PHONE_CC = { 20: 'EG', 90: 'TR', 966: 'SA', 971: 'AE', 965: 'KW', 974: 'QA', 973: 'BH', 968: 'OM', 962: 'JO', 961: 'LB', 964: 'IQ', 963: 'SY', 970: 'PS', 218: 'LY', 249: 'SD', 212: 'MA', 216: 'TN', 213: 'DZ', 49: 'DE', 44: 'GB', 33: 'FR', 34: 'ES', 39: 'IT', 31: 'NL', 1: 'US', 7: 'RU' };

  // Local numbers → E.164. Egypt mobiles 01x…, Türkiye mobiles 05x…; international numbers kept (00 → +).
  function normPhone(raw) {
    const parts = arNorm(raw).split(/[\/,;|\n]+|\s{2,}/).map((p) => p.trim()).filter((p) => p.replace(/\D/g, '').length >= 8);
    if (!parts.length) return { phone: null, others: [] };
    const fix = (p) => {
      let d = p.replace(/[^\d+]/g, '');
      if (d.startsWith('00')) d = '+' + d.slice(2);
      if (d.startsWith('+')) return /^\+[1-9]\d{7,14}$/.test(d) ? d.replace(/^\+20 ?0/, '+20') : null;
      if (/^01[0125]\d{8}$/.test(d)) return '+20' + d.slice(1);
      if (/^1[0125]\d{8}$/.test(d)) return '+20' + d;
      if (/^05\d{9}$/.test(d)) return '+90' + d.slice(1);
      if (/^5\d{9}$/.test(d)) return '+90' + d;
      if (/^0/.test(d)) return null;                       // other local numbers: country unknown
      return /^[1-9]\d{10,14}$/.test(d) ? '+' + d : null;   // written with country code but without +
    };
    return { phone: fix(parts[0]), others: parts.slice(1).map(fix).filter(Boolean) };
  }
  const ccOf = (phone) => { const d = phone.slice(1); for (const n of [3, 2, 1]) { const c = PHONE_CC[d.slice(0, n)]; if (c) return c; } return null; };
  function normDate(raw) {
    const s = arNorm(raw).trim(); if (!s) return null;
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    let y, mo, d;
    if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
    else if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) {
      let a = +m[1], b = +m[2]; y = +m[3]; if (y < 100) y += 2000;
      if (b > 12 && a <= 12) [a, b] = [b, a];             // m/d/y written US style
      [d, mo] = [a, b];                                    // default: day/month/year (Egypt)
    } else if (/^\d{5}(\.\d+)?$/.test(s) && +s > 30000 && +s < 80000) return new Date(Math.round((+s - 25569) * DAY)).toISOString().slice(0, 10);
    else return null;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000) return null;
    const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return Number.isNaN(Date.parse(iso)) ? null : iso;
  }
  function normStage(raw, def) {
    const k = hdrKey(raw); if (!k) return def;
    for (const [st, words] of IMP_STAGE) if (words.some((w) => k === w || k.includes(w))) return st;
    return def;
  }
  function autoMap(headers, data) {
    const keys = headers.map(hdrKey); const map = {}; const used = new Set();
    for (const f of IMP_FIELDS) {
      const syn = IMP_SYN[f];
      let i = keys.findIndex((k, j) => !used.has(j) && syn.includes(k));
      if (i < 0) i = keys.findIndex((k, j) => !used.has(j) && k.length >= 3 && syn.some((w) => w.length >= 4 && k.includes(w)));
      if (i >= 0) { map[f] = i; used.add(i); } else map[f] = -1;
    }
    if (map.phone < 0) {                                   // no phone header → the column that looks like phone numbers
      const sample = data.slice(0, 30);
      const i = headers.findIndex((_, j) => !used.has(j) && sample.filter((r) => arNorm(r[j]).replace(/\D/g, '').length >= 8).length >= sample.length * 0.6);
      if (i >= 0) map.phone = i;
    }
    return map;
  }
  function buildRows(st) {
    const seen = new Set();
    return st.data.map((r, n) => {
      const get = (f) => (st.map[f] >= 0 ? String(r[st.map[f]] ?? '').trim() : '');
      const { phone, others } = normPhone(get('phone'));
      const extra = {};
      st.headers.forEach((h, j) => { if (!Object.values(st.map).includes(j) && String(r[j] ?? '').trim() && Object.keys(extra).length < 20) extra[String(h || `#${j + 1}`).slice(0, 60)] = String(r[j]).trim().slice(0, 200); });
      if (others.length) extra[L().importView.otherPhones] = others.join(' / ');
      const cc = (get('country').match(/^[A-Za-z]{2}$/) ? get('country').toUpperCase() : null) || (phone && ccOf(phone)) || null;
      const row = { name: get('name').replace(/\s+/g, ' ').slice(0, 120), phone, email: get('email'), service: get('service'), status: normStage(get('status'), st.def), created: normDate(get('created')), notes: get('notes'), country: cc, extra };
      let issue = null;
      if (row.name.length < 2) issue = 'NAME'; else if (!phone) issue = 'PHONE'; else if (seen.has(phone)) issue = 'DUP_FILE';
      if (phone) seen.add(phone);
      return { n: n + 2, row, issue, raw: r };                // n = spreadsheet row number (header is row 1)
    });
  }

  async function openImport() {
    const t = L().importView;
    const st = { previous: canSeePrevious(), branch: isAdmin() ? (S.f.clinic !== 'all' && liveGroups().includes(S.f.clinic) ? S.f.clinic : liveGroups()[0]) : S.me.branch, def: 'new', file: null, headers: [], data: [], map: {}, rows: [], res: null };
    const { data: hist } = await sb.from('lead_imports').select('*').order('created_at', { ascending: false }).limit(8);
    openModal(`<div class="modal__h"><div><h2>${esc(t.title)}</h2><p>${esc(t.sub)}</p></div></div><div class="modal__b" id="impb"></div><div class="modal__f" id="impf"></div>`, { dismissable: false });
    $('.modal').classList.add('modal--wide');
    const issueTxt = (k) => t.issues[k] || k;

    const step1 = () => {
      $('#impb').innerHTML = `
        <div class="row2"><div class="field"><label for="ibr">${esc(t.branch)}</label><select class="select" id="ibr"${isAdmin() ? '' : ' disabled'}>${liveGroups().map((b) => `<option value="${b}"${st.branch === b ? ' selected' : ''}>${esc(L().clinics[b])}</option>`).join('')}</select><span class="hint">${esc(t.branchHint)}</span></div>
          <div class="field"><label for="idef">${esc(t.defStage)}</label><select class="select" id="idef">${['new', 'contacted', 'qualified', 'booked', 'lost'].map((s) => `<option value="${s}"${st.def === s ? ' selected' : ''}>${esc(L().stages[s])}</option>`).join('')}</select><span class="hint">${esc(t.defStageHint)}</span></div></div>
        ${canSeePrevious() ? `<div class="field"><span class="k">${esc(t.dest)}</span><div class="seg seg--sm" role="group"><button type="button" data-dest="prev" aria-pressed="${st.previous}">${esc(t.destPrev)}</button><button type="button" data-dest="new" aria-pressed="${!st.previous}">${esc(t.destNew)}</button></div><span class="hint" id="idesth">${esc(st.previous ? t.destPrevHint : t.destNewHint)}</span></div>` : ''}
        <div class="field"><label for="ifile">${esc(t.file)}</label><input class="input" type="file" id="ifile" accept=".xlsx,.xlsm,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"><span class="hint">${esc(t.fileHint)}</span></div>
        <p class="muted"><button class="linkbtn" type="button" id="itpl">⤓ ${esc(t.template)}</button> — ${esc(t.templateHint)}</p>
        <p class="form-err" id="ierr" role="alert"></p>
        ${(hist || []).length ? `<div class="sec-t mt">${esc(t.history)}</div><div class="tablewrap"><table><thead><tr><th>${esc(t.file)}</th><th>${esc(t.branch)}</th><th>${esc(t.added)}</th><th>${esc(t.dups)}</th><th>${esc(t.bad)}</th><th></th></tr></thead><tbody>${hist.map((h) => `<tr><td><b>${esc(h.file_name || '—')}</b><div class="muted">${esc(h.by_name || '')} · ${esc(fmtDT(h.created_at))}</div></td><td>${esc(L().clinicShort[h.branch])}</td><td class="num-cell">${h.inserted}</td><td class="num-cell">${h.duplicates}</td><td class="num-cell">${h.invalid}</td><td>${h.undone_at ? `<span class="muted">${esc(t.undone(h.undone_count || 0))}</span>` : (isAdmin() || h.created_by === S.me.user_id) && h.inserted ? `<button class="btn btn--ghost btn--sm" data-undo="${h.id}">${esc(t.undo)}</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
      $('#impf').innerHTML = `<span class="spacer"></span><button class="btn btn--ghost" type="button" data-close>${esc(L().common.close)}</button>`;
      $('#ibr').onchange = (e) => { st.branch = e.target.value; };
      $$('#impb [data-dest]').forEach((b) => {
        b.onclick = () => {
          st.previous = b.dataset.dest === 'prev';
          $$('#impb [data-dest]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
          $('#idesth').textContent = st.previous ? t.destPrevHint : t.destNewHint;
        };
      });
      $('#idef').onchange = (e) => { st.def = e.target.value; };
      $('#itpl').onclick = () => download('elite-crm-import-template.csv', [t.tplHeaders, t.tplExample]);
      $$('[data-undo]').forEach((b) => { b.onclick = () => undo(b.dataset.undo); });
      $('#ifile').onchange = async (e) => {
        const f = e.target.files[0]; if (!f) return;
        $('#ierr').textContent = '';
        try {
          const { rows } = await window.CRM_SHEET.readFile(f);
          const hi = rows.findIndex((r) => r.filter((c) => c).length >= 2);
          st.headers = rows[hi].map((h) => String(h || '').trim());
          st.data = rows.slice(hi + 1).filter((r) => r.some((c) => String(c).trim()));
          if (!st.data.length) throw new Error('EMPTY');
          if (st.data.length > IMP_MAX) throw new Error('TOO_MANY_ROWS');
          st.file = f.name.slice(0, 200); st.map = autoMap(st.headers, st.data);
          step2();
        } catch (err) { $('#ierr').textContent = t.errors[err.message] || t.errors.READ; e.target.value = ''; }
      };
    };

    const step2 = () => {
      st.rows = buildRows(st);
      const ok = st.rows.filter((r) => !r.issue), bad = st.rows.filter((r) => r.issue);
      const byStage = {}; ok.forEach((r) => { byStage[r.row.status] = (byStage[r.row.status] || 0) + 1; });
      const opt = (f) => `<option value="-1">${esc(t.notInFile)}</option>${st.headers.map((h, j) => `<option value="${j}"${st.map[f] === j ? ' selected' : ''}>${esc(h || `#${j + 1}`)}${st.data[0]?.[j] ? ` — ${esc(String(st.data[0][j]).slice(0, 24))}` : ''}</option>`).join('')}`;
      $('#impb').innerHTML = `
        <p><b>${esc(st.file)}</b> · ${esc(t.rowsFound(st.data.length))} · ${esc(L().clinics[st.branch])}</p>
        <div class="sec-t">${esc(t.mapping)}</div><p class="muted">${esc(t.mappingHint)}</p>
        <div class="imp-map">${IMP_FIELDS.map((f) => `<div class="field"><label for="m_${f}">${esc(t.fields[f])}${f === 'name' || f === 'phone' ? ' *' : ''}</label><select class="select" id="m_${f}" data-f="${f}">${opt(f)}</select></div>`).join('')}</div>
        <div class="imp-sum"><span class="chip good">✓ ${esc(t.ready(ok.length))}</span>${bad.length ? `<span class="chip bad">✕ ${esc(t.skipped(bad.length))}</span>` : ''}${Object.entries(byStage).map(([s, n]) => `<span class="chip">${esc(L().stages[s])}: ${n}</span>`).join('')}</div>
        <div class="sec-t mt">${esc(t.preview)}</div>
        <div class="tablewrap"><table class="imp-t"><thead><tr><th>#</th><th>${esc(t.fields.name)}</th><th>${esc(t.fields.phone)}</th><th>${esc(t.fields.service)}</th><th>${esc(t.fields.status)}</th><th>${esc(t.fields.created)}</th><th>${esc(t.fields.notes)}</th><th></th></tr></thead><tbody>${[...bad.slice(0, 15), ...ok.slice(0, 25)].sort((a, b) => a.n - b.n).map((r) => `<tr class="${r.issue ? 'imp-bad' : ''}"><td class="muted tnum">${r.n}</td><td>${esc(r.row.name || '—')}</td><td><span class="ltr tnum">${esc(r.row.phone || r.raw[st.map.phone] || '—')}</span></td><td>${esc(r.row.service || '—')}</td><td>${pill(r.row.status)}</td><td class="tnum">${esc(r.row.created || '—')}</td><td class="imp-note">${esc((r.row.notes || '').slice(0, 60))}</td><td>${r.issue ? `<span class="bad">${esc(issueTxt(r.issue))}</span>` : '✓'}</td></tr>`).join('')}</tbody></table></div>
        ${st.data.length > 40 ? `<p class="muted">${esc(t.previewNote)}</p>` : ''}
        <p class="form-err" id="ierr" role="alert"></p><p class="muted" id="istat"></p>`;
      $('#impf').innerHTML = `<button class="btn btn--ghost" type="button" id="iback">${esc(t.back)}</button>${bad.length ? `<button class="btn btn--ghost" type="button" id="ibad">⤓ ${esc(t.downloadBad)}</button>` : ''}<span class="spacer"></span><button class="btn btn--ghost" type="button" data-close>${esc(L().common.cancel)}</button><button class="btn btn--primary" type="button" id="igo"${ok.length ? '' : ' disabled'}>${esc(t.importN(ok.length))}</button>`;
      $$('[data-f]').forEach((s) => { s.onchange = () => { st.map[s.dataset.f] = Number(s.value); step2(); }; });
      $('#iback').onclick = step1;
      if ($('#ibad')) $('#ibad').onclick = () => download('elite-crm-import-problems.csv', [[t.colRow, t.colIssue, ...st.headers], ...bad.map((r) => [r.n, issueTxt(r.issue), ...st.headers.map((_, j) => r.raw[j] ?? '')])]);
      $('#igo').onclick = () => run(ok);
    };

    const run = async (ok) => {
      $('#igo').disabled = true; $('#iback').disabled = true; $('#ierr').textContent = '';
      let batch = null, inserted = 0; const dups = [], bad = [];
      try {
        for (let i = 0; i < ok.length; i += IMP_CHUNK) {
          $('#istat').textContent = t.progress(Math.min(i + IMP_CHUNK, ok.length), ok.length);
          const part = ok.slice(i, i + IMP_CHUNK);
          const { data, error } = await sb.rpc('crm_import_leads', { p_branch: st.branch, p_rows: part.map((r) => ({ ...r.row, n: r.n })), p_file: st.file, p_batch: batch, p_offset: i, p_previous: st.previous });
          if (error) throw error;
          batch = data.batch; inserted += data.inserted;
          // Server row numbers are positions in what was sent → map back to spreadsheet rows.
          data.duplicates.forEach((d) => dups.push(ok[d.row - 1]));
          data.invalid.forEach((d) => bad.push({ ...ok[d.row - 1], issue: d.reason }));
        }
      } catch (err) {
        $('#ierr').textContent = (t.errors[String(err.message || '').match(/[A-Z_]{5,}/)?.[0]] || await errText(err)) + (inserted ? ' ' + t.partial(inserted) : '');
      }
      $('#istat').textContent = '';
      st.res = { batch, inserted, dups, bad };
      if (inserted) await refresh({ quiet: true });
      step3();
    };

    const step3 = () => {
      const r = st.res; const before = st.rows.filter((x) => x.issue);
      const problems = [...before, ...r.bad.map((x) => x), ...r.dups.map((x) => ({ ...x, issue: 'DUP_DB' }))].sort((a, b) => a.n - b.n);
      $('#impb').innerHTML = `
        <div class="imp-done"><div class="big tnum">${r.inserted}</div><div>${esc(t.doneAdded(L().clinics[st.branch]))}</div></div>
        <div class="imp-sum">${r.dups.length ? `<span class="chip">${esc(t.doneDup(r.dups.length))}</span>` : ''}${before.length + r.bad.length ? `<span class="chip bad">${esc(t.skipped(before.length + r.bad.length))}</span>` : ''}</div>
        <p class="muted">${esc(t.doneHint)}</p><p class="form-err" id="ierr" role="alert"></p>`;
      $('#impf').innerHTML = `${problems.length ? `<button class="btn btn--ghost" type="button" id="ibad">⤓ ${esc(t.downloadBad)}</button>` : ''}${r.batch && r.inserted ? `<button class="btn btn--ghost" type="button" id="iundo">${esc(t.undo)}</button>` : ''}<span class="spacer"></span><button class="btn btn--primary" type="button" data-close>${esc(L().common.close)}</button>`;
      if ($('#ibad')) $('#ibad').onclick = () => download('elite-crm-import-problems.csv', [[t.colRow, t.colIssue, ...st.headers], ...problems.map((x) => [x.n, issueTxt(x.issue), ...st.headers.map((_, j) => x.raw[j] ?? '')])]);
      if ($('#iundo')) $('#iundo').onclick = () => undo(r.batch);
    };

    const undo = async (id) => {
      if (!confirm(t.undoConfirm)) return;
      const { data, error } = await sb.rpc('crm_import_undo', { p_batch: id });
      if (error) { toast(t.errors[String(error.message).match(/[A-Z_]{5,}/)?.[0]] || await errText(error), true); return; }
      toast(t.undoneToast(data.deleted, data.kept)); closeModal(); await refresh({ quiet: true });
    };

    function download(name, rows) {
      const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
      const blob = new Blob(['﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }
    step1();
  }

  // ---------------------------------------------------------------- modal
  function openModal(html, { dismissable = true } = {}) {
    closeModal();
    const w = document.createElement('div'); w.className = 'modal-wrap';
    w.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
    $('#modal-root').appendChild(w);
    w.addEventListener('click', (e) => { if (e.target.closest('[data-close]') || (dismissable && e.target === w)) closeModal(); });
    w._key = (e) => { if (e.key === 'Escape' && dismissable && !$('.lb')) closeModal(); };
    document.addEventListener('keydown', w._key);
    const first = w.querySelector('input:not([type=hidden]), select, textarea, button'); if (first && dismissable) first.focus();
  }
  function closeModal() { $$('.modal-wrap').forEach((w) => { document.removeEventListener('keydown', w._key); w.remove(); }); }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('.modal-wrap') && !$('.lb') && S.open) closeDrawer(); });

  // ---------------------------------------------------------------- timers
  let tick, poll;
  function startTimers() {
    stopTimers();
    // SLA timers move every 30 s; data refreshes every refreshSeconds (quietly — never touches open forms).
    tick = setInterval(() => { if (['overview', 'clients', 'requests'].includes(S.view) && !document.activeElement?.closest('#vbody')) refreshBody(); updateBadges(); }, 30e3);
    poll = setInterval(() => { if (!document.hidden) refresh({ quiet: true }); }, (C.refreshSeconds || 60) * 1e3);
    startInboxLive();
  }
  function stopTimers() { clearInterval(tick); clearInterval(poll); stopInboxLive(); }

  // ---------------------------------------------------------------- sign out after 5 hours without activity
  const IDLE_MS = 5 * HOUR, IDLE_KEY = 'crm-last-active';
  // Read before the auth client restores the session (its SIGNED_IN event would refresh the timestamp).
  const BOOT_ACTIVE = (() => { try { return Number(localStorage.getItem(IDLE_KEY)) || 0; } catch { return 0; } })();
  let lastActive = Date.now();
  const readActive = () => { try { return Number(localStorage.getItem(IDLE_KEY)) || lastActive; } catch { return lastActive; } };
  const markActive = () => {
    const now = Date.now(); if (now - lastActive < 30e3) return;
    lastActive = now; try { localStorage.setItem(IDLE_KEY, String(now)); } catch { /* storage blocked: memory only */ }
  };
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach((ev) => window.addEventListener(ev, markActive, { passive: true, capture: true }));
  async function idleCheck() {
    if (!S.user) return;
    if (Date.now() - Math.max(lastActive, readActive()) > IDLE_MS) {
      S.idleOut = true; await doLogout();
    }
  }
  setInterval(idleCheck, 60e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) idleCheck(); });

  // ---------------------------------------------------------------- boot
  (async () => {
    applyLang();
    const { data } = await sb.auth.getSession();
    if (!data.session) return renderLogin();
    // A session left idle for more than 5 hours (browser closed or asleep) must sign in again.
    if (BOOT_ACTIVE && Date.now() - BOOT_ACTIVE > IDLE_MS) { S.idleOut = true; await doLogout(); return; }
    lastActive = 0; markActive();
    await afterLogin(data.session);
  })();
})();
