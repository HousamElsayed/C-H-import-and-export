-- Sales people (role coordinator) see and work on their own leads only. Admins and the doctor are unchanged.
-- A lead nobody owns is visible to admins only (new leads are assigned automatically by private.leads_route()).
-- Photos, timeline, post-operation follow-ups and photo files follow the lead: their policies read public.leads
-- through the caller's own row-level security.
-- Chats follow the owner of the linked lead, else the person the chat is assigned to; a chat nobody owns yet stays
-- visible to the whole sales team so that someone answers it.

create or replace function private.lead_can_see(b text, owner text) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.staff_can_see(b) and exists (
    select 1 from public.staff s where s.user_id = auth.uid() and s.active
      and (s.role <> 'coordinator' or owner = s.user_id::text));
$$;
create or replace function private.lead_id_can_see(p_lead uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.leads l where l.id = p_lead and private.lead_can_see(l.branch, l.assigned_to));
$$;
create or replace function private.inbox_can_see(b text, chat_owner uuid, p_lead uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.staff_can_see(b) and exists (
    select 1 from public.staff s where s.user_id = auth.uid() and s.active and s.role <> 'doctor'
      and (s.role <> 'coordinator'
           or coalesce((select l.assigned_to from public.leads l where l.id = p_lead), chat_owner::text, s.user_id::text) = s.user_id::text));
$$;
revoke all on function private.lead_can_see(text, text), private.lead_id_can_see(uuid), private.inbox_can_see(text, uuid, uuid) from public, anon;
grant execute on function private.lead_can_see(text, text), private.lead_id_can_see(uuid), private.inbox_can_see(text, uuid, uuid) to authenticated;

drop policy leads_staff_select on public.leads;
create policy leads_staff_select on public.leads for select to authenticated
  using (private.lead_can_see(branch, assigned_to) and (status <> 'cold' or private.can_see_previous()));
drop policy leads_staff_update on public.leads;
create policy leads_staff_update on public.leads for update to authenticated
  using (private.lead_can_see(branch, assigned_to) and not private.is_doctor() and (status <> 'cold' or private.can_see_previous()))
  with check (private.lead_can_see(branch, assigned_to) and not private.is_doctor());

drop policy appointments_read on public.appointments;
create policy appointments_read on public.appointments for select to authenticated
  using (private.staff_can_see(branch) and private.lead_id_can_see(lead_id));

drop policy conversations_read on public.conversations;
create policy conversations_read on public.conversations for select to authenticated
  using (private.inbox_can_see(branch, assigned_to, lead_id));
drop policy messages_read on public.messages;
create policy messages_read on public.messages for select to authenticated
  using (exists (select 1 from public.conversations c where c.id = messages.conversation_id
                 and private.inbox_can_see(c.branch, c.assigned_to, c.lead_id)));
drop policy inbox_media_read on storage.objects;
create policy inbox_media_read on storage.objects for select to authenticated
  using (bucket_id = 'inbox-media' and exists (select 1 from public.conversations c
         where c.id::text = split_part(objects.name, '/', 1) and private.inbox_can_see(c.branch, c.assigned_to, c.lead_id)));
drop policy inbox_media_upload on storage.objects;
create policy inbox_media_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'inbox-media' and split_part(name, '/', 2) = 'out' and exists (select 1 from public.conversations c
         where c.id::text = split_part(objects.name, '/', 1) and private.inbox_can_see(c.branch, c.assigned_to, c.lead_id)));

-- Server functions: the same rule (full definitions).
CREATE OR REPLACE FUNCTION public.crm_assign(p_lead uuid, p_user uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads; t public.staff;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  select * into t from public.staff where user_id = p_user and active and role <> 'doctor';
  if not found then raise exception 'BAD_ASSIGNEE'; end if;
  if not (t.role = 'admin' or t.branch = l.branch or (t.branch = 'egypt' and l.branch in ('egypt', 'rehab', 'sheraton'))) then
    raise exception 'BAD_ASSIGNEE';
  end if;
  update public.leads set assigned_to = p_user::text where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'assignment', coalesce(t.full_name, t.email),
          jsonb_build_object('from', l.assigned_to, 'to', p_user));
end $function$;

CREATE OR REPLACE FUNCTION public.crm_client_profile(p_lead uuid, p_category text, p_service text, p_goal text, p_prior text, p_age text, p_gender text, p_stage text, p_month text, p_email text, p_consent boolean, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads; v_answers jsonb; v_email text;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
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
end $function$;

CREATE OR REPLACE FUNCTION public.crm_log_contact(p_lead uuid, p_outcome text, p_comment text, p_follow_up timestamp with time zone DEFAULT NULL::timestamp with time zone, p_appt_start timestamp with time zone DEFAULT NULL::timestamp with time zone, p_appt_minutes integer DEFAULT NULL::integer, p_branch text DEFAULT NULL::text, p_lost_reason text DEFAULT NULL::text, p_value numeric DEFAULT NULL::numeric, p_kind text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  me public.staff; l public.leads; v_status text; v_loc text; v_lead_branch text; v_appt uuid; v_tz text; v_mode text;
  v_block uuid; v_s timestamptz; v_e timestamptz;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  if p_outcome is null or p_outcome not in ('no_answer', 'contacted', 'qualified', 'booked', 'lost') then raise exception 'BAD_OUTCOME'; end if;
  if char_length(coalesce(btrim(p_comment), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  if char_length(p_comment) > 4000 then raise exception 'COMMENT_TOO_LONG'; end if;
  if p_value is not null and p_value < 0 then raise exception 'BAD_VALUE'; end if;
  v_lead_branch := l.branch;
  if l.status = 'cold' then raise exception 'LEAD_COLD'; end if;
  if p_outcome = 'no_answer' and (select count(*) from public.lead_events e
       where e.lead_id = l.id and e.kind = 'call' and e.meta ->> 'outcome' = 'no_answer' and e.created_at >= l.window_start) >= 3 then
    raise exception 'NO_ANSWER_LIMIT';
  end if;
  if p_outcome = 'booked' and p_kind = 'operation' and l.review_status is distinct from 'approved' then
    raise exception 'APPROVAL_REQUIRED';
  end if;

  if p_outcome = 'booked' then
    if p_appt_start is null then raise exception 'APPOINTMENT_REQUIRED'; end if;
    v_loc := coalesce(p_branch, case when l.branch in ('rehab', 'sheraton', 'turkey') then l.branch end);
    if v_loc is null or v_loc not in ('rehab', 'sheraton', 'turkey') then raise exception 'BRANCH_REQUIRED'; end if;
    if l.branch in ('egypt', 'rehab', 'sheraton', 'turkey') and private.branch_group(v_loc) <> private.branch_group(l.branch) then
      raise exception 'BAD_BRANCH';
    end if;
    if not private.staff_can_see(v_loc) then raise exception 'FORBIDDEN'; end if;
    if p_appt_start < now() - interval '1 hour' then raise exception 'APPOINTMENT_IN_PAST'; end if;
    select timezone, scheduling into v_tz, v_mode from public.clinics where branch = v_loc;
    if v_mode = 'blocks' then
      select x.block_id, x.slot_start, x.slot_end into v_block, v_s, v_e from private.block_slot(v_loc, p_kind, p_appt_start) x;
    else
      if p_appt_minutes is null or p_appt_minutes not between 15 and 720 then raise exception 'BAD_DURATION'; end if;
      v_s := p_appt_start; v_e := p_appt_start + make_interval(mins => p_appt_minutes);
      if me.role <> 'admin' and not private.within_hours(v_loc, v_s, v_e) then raise exception 'OUTSIDE_HOURS'; end if;
    end if;
    insert into public.appointments (lead_id, branch, starts_at, ends_at, service, created_by, kind, block_id)
    values (l.id, v_loc, v_s, v_e, l.service, auth.uid(), p_kind, v_block)
    returning id into v_appt;
    if l.branch not in ('egypt', 'rehab', 'sheraton', 'turkey') then v_lead_branch := private.branch_group(v_loc); end if;
    v_status := 'booked';
  elsif p_outcome = 'lost' then
    if char_length(coalesce(btrim(p_lost_reason), '')) < 2 then raise exception 'LOST_REASON_REQUIRED'; end if;
    if not me.can_schedule then raise exception 'LOSS_NEEDS_DOCTOR'; end if;
    v_status := 'cold';
  elsif p_outcome = 'no_answer' then
    v_status := case when l.status in ('partial', 'new') then 'new' else l.status end;
  else
    v_status := case when l.status = 'booked' then 'booked' else p_outcome end;
  end if;

  if v_status in ('new', 'contacted', 'qualified') and p_follow_up is null then raise exception 'FOLLOW_UP_REQUIRED'; end if;
  if p_follow_up is not null and p_follow_up < now() - interval '5 minutes' then raise exception 'FOLLOW_UP_IN_PAST'; end if;

  update public.leads set
    status            = v_status,
    branch            = v_lead_branch,
    first_response_at = coalesce(first_response_at, now()),
    last_contact_at   = now(),
    contact_attempts  = contact_attempts + 1,
    next_follow_up    = case when v_status in ('lost', 'cold') then null else p_follow_up end,
    cold_at           = case when v_status = 'cold' then now() else cold_at end,
    noshow_at         = null,
    loss_status       = case when loss_status = 'kept' then null else loss_status end,
    booked_at         = case when p_outcome = 'booked' then now() else booked_at end,
    treatment_date    = case when p_outcome = 'booked' then (v_s at time zone v_tz)::date else treatment_date end,
    lost_reason       = case when v_status in ('lost', 'cold') then btrim(p_lost_reason) else null end,
    estimated_value   = coalesce(p_value, estimated_value),
    assigned_to       = coalesce(assigned_to, auth.uid()::text)
  where id = l.id;

  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'call', btrim(p_comment),
          jsonb_build_object('outcome', p_outcome, 'from', l.status, 'to', v_status, 'follow_up', p_follow_up,
                             'appointment_id', v_appt, 'appointment_start', v_s, 'minutes',
                             case when v_s is not null then (extract(epoch from (v_e - v_s)) / 60)::int end,
                             'branch', coalesce(v_loc, l.branch), 'kind', p_kind, 'lost_reason', p_lost_reason));
  return jsonb_build_object('status', v_status, 'appointment_id', v_appt);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_review_request(p_lead uuid, p_comment text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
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
  exception when others then null;
  end;
  return jsonb_build_object('ok', true);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_review_decide(p_lead uuid, p_decision text, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  if p_decision is null or p_decision not in ('approved', 'consult', 'rejected') then raise exception 'BAD_DECISION'; end if;
  if char_length(coalesce(btrim(p_note), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  if l.review_status is null then raise exception 'NOT_PENDING'; end if;
  update public.leads set review_status = p_decision, reviewed_at = now(), reviewed_by = me.user_id, review_note = btrim(p_note)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'medical', btrim(p_note),
          jsonb_build_object('action', 'review', 'decision', p_decision));
  return jsonb_build_object('ok', true, 'decision', p_decision);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_loss_request(p_lead uuid, p_reason text, p_comment text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  if l.status in ('cold', 'lost', 'spam') then raise exception 'LEAD_CLOSED'; end if;
  if l.loss_status = 'pending' then raise exception 'LOSS_PENDING'; end if;
  if char_length(coalesce(btrim(p_reason), '')) < 2 then raise exception 'LOST_REASON_REQUIRED'; end if;
  if char_length(coalesce(btrim(p_comment), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  update public.leads set loss_status = 'pending', loss_reason = btrim(p_reason), loss_comment = btrim(p_comment),
         loss_requested_at = now(), loss_requested_by = me.user_id, loss_decided_at = null, loss_decided_by = null, loss_note = null,
         first_response_at = coalesce(first_response_at, now()), last_contact_at = now(), contact_attempts = contact_attempts + 1,
         next_follow_up = null, noshow_at = null, assigned_to = coalesce(assigned_to, me.user_id::text)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'call', btrim(p_comment),
          jsonb_build_object('outcome', 'lost_request', 'from', l.status, 'to', l.status, 'lost_reason', btrim(p_reason)));
  begin
    perform net.http_post(
      url := 'https://wrkotkzgdzlpbbsgcoug.supabase.co/functions/v1/crm-daily',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'crm_cron_secret')),
      body := jsonb_build_object('action', 'loss_alert', 'lead_id', l.id));
  exception when others then null;
  end;
  return jsonb_build_object('ok', true);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_loss_decide(p_lead uuid, p_decision text, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  if l.loss_status is distinct from 'pending' then raise exception 'NOT_PENDING'; end if;
  if p_decision is null or p_decision not in ('confirm', 'keep') then raise exception 'BAD_DECISION'; end if;
  if char_length(coalesce(btrim(p_note), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  if p_decision = 'confirm' then
    update public.leads set status = 'cold', cold_at = now(), lost_reason = l.loss_reason, loss_status = null,
           loss_decided_at = now(), loss_decided_by = me.user_id, loss_note = btrim(p_note), next_follow_up = null, noshow_at = null
     where id = l.id;
    update public.appointments set status = 'cancelled' where lead_id = l.id and status in ('scheduled', 'confirmed');
  else
    update public.leads set loss_status = 'kept', loss_decided_at = now(), loss_decided_by = me.user_id, loss_note = btrim(p_note),
           next_follow_up = now()
     where id = l.id;
  end if;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', btrim(p_note),
          jsonb_build_object('action', 'loss_decision', 'decision', p_decision, 'lost_reason', l.loss_reason));
  return jsonb_build_object('ok', true, 'decision', p_decision);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_followup_done(p_id uuid, p_note text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; f public.postop_followups; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into f from public.postop_followups where id = p_id for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  select * into l from public.leads where id = f.lead_id;
  if not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  if char_length(coalesce(btrim(p_note), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  update public.postop_followups set done_at = now(), done_by = me.user_id, done_name = coalesce(me.full_name, me.email), note = btrim(p_note)
   where id = f.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (f.lead_id, me.user_id, coalesce(me.full_name, me.email), case when me.can_schedule then 'medical' else 'note' end, btrim(p_note),
          jsonb_build_object('action', 'postop', 'checkpoint', f.checkpoint));
  return jsonb_build_object('ok', true);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_lead_reactivate(p_lead uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor' and can_see_previous;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  if l.status <> 'cold' then raise exception 'NOT_COLD'; end if;
  update public.leads set status = 'contacted', window_start = now(), cold_at = null, lost_reason = null,
         next_follow_up = now(), contact_attempts = 0, assigned_to = coalesce(assigned_to, me.user_id::text)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', 'reactivated', jsonb_build_object('action', 'reactivate'));
  return jsonb_build_object('ok', true);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_appointment_update(p_id uuid, p_action text, p_comment text, p_start timestamp with time zone DEFAULT NULL::timestamp with time zone, p_minutes integer DEFAULT NULL::integer, p_revenue numeric DEFAULT NULL::numeric, p_currency text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; a public.appointments; v_new text; v_active int; v_block uuid; v_s timestamptz; v_e timestamptz;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into a from public.appointments where id = p_id for update;
  if not found or not private.staff_can_see(a.branch) or not private.lead_id_can_see(a.lead_id) then raise exception 'NOT_FOUND'; end if;
  if p_action not in ('confirm', 'complete', 'no_show', 'cancel', 'reschedule') then raise exception 'BAD_ACTION'; end if;
  if char_length(coalesce(btrim(p_comment), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  if a.status = 'completed' or (a.status in ('cancelled', 'no_show') and p_action <> 'reschedule') then
    raise exception 'APPOINTMENT_CLOSED';
  end if;
  if p_revenue is not null and p_revenue < 0 then raise exception 'BAD_VALUE'; end if;

  if p_action = 'reschedule' then
    if p_start is null then raise exception 'APPOINTMENT_REQUIRED'; end if;
    if p_start < now() - interval '1 hour' then raise exception 'APPOINTMENT_IN_PAST'; end if;
    if a.kind is not null and (select scheduling from public.clinics where branch = a.branch) = 'blocks' then
      select x.block_id, x.slot_start, x.slot_end into v_block, v_s, v_e from private.block_slot(a.branch, a.kind, p_start, a.id) x;
    else
      if p_minutes is null or p_minutes not between 15 and 720 then raise exception 'APPOINTMENT_REQUIRED'; end if;
      v_s := p_start; v_e := p_start + make_interval(mins => p_minutes);
      if me.role <> 'admin' and not private.within_hours(a.branch, v_s, v_e) then raise exception 'OUTSIDE_HOURS'; end if;
    end if;
    update public.appointments set starts_at = v_s, ends_at = v_e, block_id = v_block, status = 'scheduled' where id = a.id;
    update public.leads set noshow_at = null where id = a.lead_id;
    update public.leads l set status = 'booked', treatment_date = (v_s at time zone c.timezone)::date
      from public.clinics c where l.id = a.lead_id and c.branch = a.branch;
    v_new := 'scheduled';
  else
    v_new := case p_action when 'confirm' then 'confirmed' when 'complete' then 'completed'
                           when 'no_show' then 'no_show' else 'cancelled' end;
    if v_new in ('completed', 'no_show') and a.starts_at > now() then raise exception 'NOT_YET'; end if;
    update public.appointments set status = v_new where id = a.id;
    if v_new = 'no_show' then update public.leads set noshow_at = now() where id = a.lead_id; end if;
    if v_new = 'completed' and a.kind = 'operation' then
      insert into public.postop_followups (lead_id, appointment_id, op_date, checkpoint, due_on)
      select a.lead_id, a.id, (a.starts_at at time zone c.timezone)::date, x.cp, ((a.starts_at at time zone c.timezone)::date + x.off)::date
        from public.clinics c, (values ('1w', interval '7 days'), ('1m', interval '1 month'), ('3m', interval '3 months'), ('6m', interval '6 months')) x(cp, off)
       where c.branch = a.branch
      on conflict do nothing;
    end if;
    if v_new = 'completed' and p_revenue is not null then
      update public.leads set revenue = p_revenue,
             revenue_currency = coalesce(nullif(upper(btrim(p_currency)), ''), revenue_currency, 'EGP')
       where id = a.lead_id;
    end if;
    if v_new in ('cancelled', 'no_show') then
      select count(*) into v_active from public.appointments
       where lead_id = a.lead_id and status in ('scheduled', 'confirmed');
      if v_active = 0 then
        update public.leads set status = 'qualified', treatment_date = null,
               next_follow_up = coalesce(next_follow_up, now() + interval '1 day')
         where id = a.lead_id and status = 'booked';
      end if;
    end if;
  end if;

  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (a.lead_id, auth.uid(), coalesce(me.full_name, me.email), 'appointment', btrim(p_comment),
          jsonb_build_object('action', p_action, 'appointment_id', a.id, 'from', a.status, 'to', v_new,
                             'start', coalesce(v_s, a.starts_at), 'minutes', p_minutes, 'revenue', p_revenue));
  return jsonb_build_object('status', v_new);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_create_lead(p_name text, p_phone text, p_source text, p_service text DEFAULT NULL::text, p_branch text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_lang text DEFAULT 'ar'::text, p_country text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; v_name text; v_phone text; v_branch text; v_country text; v_id uuid; v_dup public.leads; v_notes text; v_seen boolean;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  v_name := left(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'), 120);
  if char_length(v_name) < 2 then raise exception 'BAD_NAME'; end if;
  v_phone := regexp_replace(coalesce(p_phone, ''), '[\s\-().]', '', 'g');
  if v_phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'BAD_PHONE'; end if;
  if p_source is null or p_source not in ('whatsapp', 'instagram', 'facebook', 'phone', 'walk_in', 'referral', 'other') then
    raise exception 'BAD_SOURCE';
  end if;
  v_branch := coalesce(nullif(p_branch, ''), case when me.branch in ('egypt', 'turkey') then me.branch end, 'egypt');
  if v_branch not in ('egypt', 'turkey') then raise exception 'BAD_BRANCH'; end if;
  if me.role <> 'admin' and me.branch is distinct from v_branch then raise exception 'FORBIDDEN'; end if;

  select * into v_dup from public.leads where phone = v_phone order by created_at desc limit 1;
  if found then
    v_seen := private.lead_can_see(v_dup.branch, v_dup.assigned_to) and (v_dup.status <> 'cold' or private.can_see_previous());
    return jsonb_build_object('duplicate', true,
      'id', case when v_seen then v_dup.id end,
      'name', case when v_seen then v_dup.name end);
  end if;

  v_country := upper(coalesce(nullif(p_country, ''), case
    when v_phone like '+20%' then 'EG' when v_phone like '+90%' then 'TR' when v_phone like '+966%' then 'SA'
    when v_phone like '+971%' then 'AE' when v_phone like '+965%' then 'KW' when v_phone like '+974%' then 'QA'
    when v_phone like '+973%' then 'BH' when v_phone like '+968%' then 'OM' when v_phone like '+962%' then 'JO'
    when v_phone like '+964%' then 'IQ' when v_phone like '+218%' then 'LY' when v_phone like '+249%' then 'SD'
    when v_phone like '+44%' then 'GB' when v_phone like '+49%' then 'DE' when v_phone like '+1%' then 'US'
    else case when v_branch = 'turkey' then 'TR' else 'EG' end end));
  if v_country !~ '^[A-Z]{2}$' then v_country := 'EG'; end if;
  v_notes := left(nullif(btrim(coalesce(p_notes, '')), ''), 2000);

  insert into public.leads (id, status, lang, name, country, phone, service, branch, source, notes, assigned_to, sla_alerted_at)
  values (gen_random_uuid(), 'new', case when p_lang in ('ar', 'en', 'tr', 'de', 'es') then p_lang else 'ar' end, v_name, v_country, v_phone,
          left(nullif(btrim(coalesce(p_service, '')), ''), 120), v_branch, p_source, v_notes,
          case when me.role = 'coordinator' then me.user_id::text end, now())
  returning id into v_id;

  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (v_id, me.user_id, coalesce(me.full_name, me.email), 'system', 'manual', jsonb_build_object('action', 'manual', 'source', p_source));
  if v_notes is not null then
    insert into public.lead_events (lead_id, author, author_name, kind, body)
    values (v_id, me.user_id, coalesce(me.full_name, me.email), 'note', v_notes);
  end if;
  return jsonb_build_object('duplicate', false, 'id', v_id);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_inbox_assign(p_conversation uuid, p_user uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare c public.conversations;
begin
  select * into c from public.conversations where id = p_conversation for update;
  if not found or not private.inbox_can_see(c.branch, c.assigned_to, c.lead_id) then raise exception 'NOT_FOUND'; end if;
  if p_user is not null and not exists (select 1 from public.staff s where s.user_id = p_user and s.active and s.role <> 'doctor'
       and (s.role = 'admin' or s.branch = c.branch)) then raise exception 'BAD_ASSIGNEE'; end if;
  update public.conversations set assigned_to = p_user where id = c.id;
end $function$;

CREATE OR REPLACE FUNCTION public.crm_inbox_read(p_conversation uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  update public.conversations c set unread = 0 where c.id = p_conversation and private.inbox_can_see(c.branch, c.assigned_to, c.lead_id);
end $function$;

CREATE OR REPLACE FUNCTION public.crm_inbox_status(p_conversation uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_status not in ('open', 'closed') then raise exception 'BAD_STATUS'; end if;
  update public.conversations c set status = p_status where c.id = p_conversation and private.inbox_can_see(c.branch, c.assigned_to, c.lead_id);
  if not found then raise exception 'NOT_FOUND'; end if;
end $function$;

CREATE OR REPLACE FUNCTION public.crm_inbox_link(p_conversation uuid, p_lead uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare c public.conversations; l public.leads; me public.staff;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into c from public.conversations where id = p_conversation for update;
  if not found or not private.inbox_can_see(c.branch, c.assigned_to, c.lead_id) then raise exception 'NOT_FOUND'; end if;
  select * into l from public.leads where id = p_lead;
  if not found or not private.lead_can_see(l.branch, l.assigned_to) then raise exception 'NOT_FOUND'; end if;
  update public.conversations set lead_id = l.id where id = c.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', c.channel,
          jsonb_build_object('action', 'chat_link', 'channel', c.channel, 'conversation_id', c.id));
end $function$;

drop function private.inbox_can_see(text);
