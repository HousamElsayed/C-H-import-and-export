-- Elite+ CRM: lead → client → doctor approval → booking, the 90-day window and cold leads, patient erasure log.
--
-- Flow
--   lead (name + number) → sales calls → "New client": the assessment questions filled on the call (crm_client_profile)
--   → operations: "Send to doctor" (crm_review_request, Telegram alert to the doctor) → doctor decides
--     (crm_review_decide: approved / consult first / not suitable) → sales books. Consultations need no approval.
--   Not interested: closed with a comment any time; 3 "no answer" calls (any days) → the next result must be a real one
--   or closing. 90 days after a lead enters (or is reactivated) it moves to "cold" unless it became a client in progress.

alter table public.leads drop constraint if exists leads_status_check;
alter table public.leads add constraint leads_status_check
  check (status in ('partial', 'new', 'contacted', 'qualified', 'booked', 'lost', 'spam', 'cold'));

alter table public.leads add column if not exists window_start timestamptz;
update public.leads set window_start = created_at where window_start is null;
alter table public.leads alter column window_start set default now();
alter table public.leads alter column window_start set not null;
alter table public.leads add column if not exists cold_at timestamptz;
alter table public.leads add column if not exists profile_at timestamptz;
alter table public.leads add column if not exists profile_by uuid;
alter table public.leads add column if not exists review_status text
  check (review_status is null or review_status in ('pending', 'approved', 'consult', 'rejected'));
alter table public.leads add column if not exists review_requested_at timestamptz;
alter table public.leads add column if not exists review_requested_by uuid;
alter table public.leads add column if not exists reviewed_at timestamptz;
alter table public.leads add column if not exists reviewed_by uuid;
alter table public.leads add column if not exists review_note text check (review_note is null or char_length(review_note) <= 2000);
-- Website leads arrive with the assessment already answered: they are clients from the start.
update public.leads set profile_at = created_at where profile_at is null and source = 'web' and not is_partial and category is not null;
create index if not exists leads_review_idx on public.leads (review_status) where review_status is not null;

-- Who reviews cases: the accounts that run the doctor's schedule (Dr. Ahmed). Telegram linking for alerts.
alter table public.staff add column if not exists tg_link_token text;

-- 1. The assessment answers, filled by sales during the call. Same keys and values as the website form.
create or replace function public.crm_client_profile(p_lead uuid, p_category text, p_service text, p_goal text, p_prior text,
  p_age text, p_gender text, p_stage text, p_month text, p_email text, p_consent boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads; v_answers jsonb; v_email text;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if l.status = 'cold' then raise exception 'LEAD_COLD'; end if;
  if p_consent is not true then raise exception 'CONSENT_REQUIRED'; end if;
  if p_category is null or p_category not in ('transplant', 'treatment', 'unsure') then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_category <> 'unsure' and (p_service is null or p_service !~ '^[a-z0-9-]{1,60}$') then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_goal is null or p_goal not in ('improve_appearance', 'restore_function', 'correct_previous_treatment', 'unsure') then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_prior is null or p_prior not in ('no', 'yes', 'unsure') then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_age is null or p_age not in ('18–24', '25–34', '35–44', '45–54', '55–64', '65+') then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_gender is null or p_gender not in ('female', 'male', 'undisclosed') then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_stage is not null and p_stage !~ '^(norwood-[1-7]|ludwig-[1-3]|unsure)$' then raise exception 'PROFILE_INCOMPLETE'; end if;
  if p_month is null or p_month !~ '^(\d{4}-(0[1-9]|1[0-2])|unsure)$' then raise exception 'PROFILE_INCOMPLETE'; end if;
  v_email := lower(btrim(coalesce(p_email, '')));
  if v_email = '' then v_email := null;
  elsif v_email !~ '^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$' then raise exception 'BAD_EMAIL'; end if;

  v_answers := (coalesce(l.answers, '{}'::jsonb) - 'goal' - 'prior' - 'stage')
    || jsonb_build_object('goal', p_goal, 'prior', p_prior)
    || case when p_stage is not null then jsonb_build_object('stage', p_stage) else '{}'::jsonb end;

  update public.leads set
    category = p_category, service = case when p_category = 'unsure' then null else p_service end,
    age_range = p_age, gender = p_gender, preferred_month = p_month, email = coalesce(v_email, email),
    answers = v_answers,
    consent_given = true, consent_at = coalesce(consent_at, now()), consent_version = coalesce(consent_version, 'verbal-v1'),
    consent_text = coalesce(consent_text, 'Verbal consent on the phone, recorded by ' || coalesce(me.full_name, me.email)),
    profile_at = coalesce(profile_at, now()), profile_by = coalesce(profile_by, me.user_id),
    status = case when status in ('new', 'contacted') then 'qualified' else status end,
    first_response_at = coalesce(first_response_at, now()), last_contact_at = now(),
    assigned_to = coalesce(assigned_to, me.user_id::text)
  where id = l.id;

  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', coalesce(nullif(btrim(p_note), ''), 'profile'),
          jsonb_build_object('action', case when l.profile_at is null then 'profile' else 'profile_edit' end));
  return jsonb_build_object('ok', true);
end $$;

-- 2. Send an operation case to the doctor. The doctor's Telegram alert goes out from the database (pg_net → crm-daily).
create or replace function public.crm_review_request(p_lead uuid, p_comment text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if l.status in ('cold', 'lost', 'spam', 'partial') then raise exception 'LEAD_CLOSED'; end if;
  if l.profile_at is null then raise exception 'PROFILE_REQUIRED'; end if;
  if l.review_status = 'pending' then raise exception 'REVIEW_PENDING'; end if;
  if l.review_status = 'approved' then raise exception 'ALREADY_APPROVED'; end if;
  update public.leads set review_status = 'pending', review_requested_at = now(), review_requested_by = me.user_id,
         reviewed_at = null, reviewed_by = null, review_note = null
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', coalesce(nullif(btrim(p_comment), ''), 'review'),
          jsonb_build_object('action', 'review_request'));
  begin
    perform net.http_post(
      url := 'https://wrkotkzgdzlpbbsgcoug.supabase.co/functions/v1/crm-daily',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'crm_cron_secret')),
      body := jsonb_build_object('action', 'review_alert', 'lead_id', l.id));
  exception when others then null;  -- the case is in the CRM list even if the alert cannot be queued
  end;
  return jsonb_build_object('ok', true);
end $$;

-- 3. The doctor's decision (accounts with can_schedule).
create or replace function public.crm_review_decide(p_lead uuid, p_decision text, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if p_decision is null or p_decision not in ('approved', 'consult', 'rejected') then raise exception 'BAD_DECISION'; end if;
  if char_length(coalesce(btrim(p_note), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  -- A pending case, or a decision the doctor revises.
  if l.review_status is null then raise exception 'NOT_PENDING'; end if;
  update public.leads set review_status = p_decision, reviewed_at = now(), reviewed_by = me.user_id, review_note = btrim(p_note)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'medical', btrim(p_note),
          jsonb_build_object('action', 'review', 'decision', p_decision));
  return jsonb_build_object('ok', true, 'decision', p_decision);
end $$;

-- 4. Bring a cold lead back for a cold-call campaign (new 90-day window).
create or replace function public.crm_lead_reactivate(p_lead uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if l.status <> 'cold' then raise exception 'NOT_COLD'; end if;
  update public.leads set status = 'contacted', window_start = now(), cold_at = null, lost_reason = null,
         next_follow_up = now(), contact_attempts = 0, assigned_to = coalesce(assigned_to, me.user_id::text)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', 'reactivated', jsonb_build_object('action', 'reactivate'));
  return jsonb_build_object('ok', true);
end $$;

-- 5. Nightly: leads past their 90-day window move to cold (kept for cold calls). Clients in progress never go cold.
create or replace function private.leads_to_cold() returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  with moved as (
    update public.leads l set status = 'cold', cold_at = now()
     where l.window_start < now() - interval '90 days'
       and (l.status = 'lost' or (l.status in ('new', 'contacted', 'qualified') and l.profile_at is null and l.review_status is null))
       and not exists (select 1 from public.appointments a where a.lead_id = l.id and a.status in ('scheduled', 'confirmed'))
    returning 1)
  select count(*) into n from moved;
  if n > 0 then
    insert into public.lead_events (lead_id, author_name, kind, body, meta)
    select l.id, 'CRM', 'system', 'cold', jsonb_build_object('action', 'cold') from public.leads l where l.cold_at > now() - interval '1 minute';
  end if;
  return n;
end $$;
select cron.unschedule(jobid) from cron.job where jobname = 'crm-leads-cold';
select cron.schedule('crm-leads-cold', '15 1 * * *', 'select private.leads_to_cold()');

-- 6. Erasure log (the erasure itself runs in the crm-admin function: storage files first, then the records).
create table if not exists public.erasure_log (
  id         uuid primary key default gen_random_uuid(),
  erased_at  timestamptz not null default now(),
  erased_by  uuid not null,
  by_name    text,
  records    int not null,
  files      int not null,
  reason     text check (reason is null or char_length(reason) <= 300)
);
alter table public.erasure_log enable row level security;
revoke all on public.erasure_log from anon, authenticated;
grant select on public.erasure_log to authenticated;
drop policy if exists erasure_log_admin on public.erasure_log;
create policy erasure_log_admin on public.erasure_log for select to authenticated using (private.is_admin());

-- 7. Calls: a 4th "no answer" in the current window is refused; operations need the doctor's approval; cold leads are read-only.
do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_log_contact(uuid,text,text,timestamptz,timestamptz,int,text,text,numeric,text)'::regprocedure);
  if position($a$  v_lead_branch := l.branch;$a$ in d) = 0 then raise exception 'pattern missing'; end if;
  d := replace(d, $a$  v_lead_branch := l.branch;$a$, $a$  v_lead_branch := l.branch;
  if l.status = 'cold' then raise exception 'LEAD_COLD'; end if;
  if p_outcome = 'no_answer' and (select count(*) from public.lead_events e
       where e.lead_id = l.id and e.kind = 'call' and e.meta ->> 'outcome' = 'no_answer' and e.created_at >= l.window_start) >= 3 then
    raise exception 'NO_ANSWER_LIMIT';
  end if;
  if p_outcome = 'booked' and p_kind = 'operation' and l.review_status is distinct from 'approved' then
    raise exception 'APPROVAL_REQUIRED';
  end if;$a$);
  execute d;
end $$;

revoke all on function public.crm_client_profile(uuid, text, text, text, text, text, text, text, text, text, boolean, text),
  public.crm_review_request(uuid, text), public.crm_review_decide(uuid, text, text), public.crm_lead_reactivate(uuid) from public, anon;
grant execute on function public.crm_client_profile(uuid, text, text, text, text, text, text, text, text, text, boolean, text),
  public.crm_review_request(uuid, text), public.crm_review_decide(uuid, text, text), public.crm_lead_reactivate(uuid) to authenticated;
revoke all on function private.leads_to_cold() from public, anon, authenticated;

-- 8. Manual leads: every channel a lead can come from (Meta channels are entered by hand until the integration exists).
do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_create_lead(text,text,text,text,text,text,text,text)'::regprocedure);
  if position($a$p_source not in ('phone', 'walk_in')$a$ in d) = 0 then raise exception 'pattern missing'; end if;
  execute replace(d, $a$p_source not in ('phone', 'walk_in')$a$, $a$p_source not in ('whatsapp', 'instagram', 'facebook', 'phone', 'walk_in', 'referral', 'other')$a$);
end $$;
