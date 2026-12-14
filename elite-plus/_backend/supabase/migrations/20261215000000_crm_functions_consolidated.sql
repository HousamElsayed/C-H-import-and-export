-- Readable source of the CRM functions that earlier migrations changed by text replacement
-- (replace(pg_get_functiondef(...))). Each body below is copied verbatim from the live database on
-- 2026-12-14, so applying this file changes nothing; from now on edit these functions HERE (or in a newer
-- migration with the full definition), never by text replacement again.
-- Functions: crm_log_contact, crm_appointment_update, crm_assign, crm_set_branch, crm_lead_reactivate,
-- crm_create_lead, crm_import_leads, crm_block_save, crm_block_delete, crm_blocks_copy_week.
-- create or replace keeps the existing grants (execute → authenticated).

-- Call outcome: the only way a lead's stage changes. "lost" is the doctor's decision (can_schedule) → previous clients;
-- sales use crm_loss_request instead. Booking creates the appointment (doctor-schedule blocks or opening hours).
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
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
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
end $function$
;

-- Appointment actions: confirm / complete ("showed up") / no_show / cancel / reschedule.
-- Attendance only after the start; a completed operation starts the 4 post-op follow-ups; no_show flags the lead for a call.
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
  if not found or not private.staff_can_see(a.branch) then raise exception 'NOT_FOUND'; end if;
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
end $function$
;

-- Assign a lead to a sales person (admins: anyone; Egypt sales group covers Rehab / Sheraton).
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
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  select * into t from public.staff where user_id = p_user and active and role <> 'doctor';
  if not found then raise exception 'BAD_ASSIGNEE'; end if;
  if not (t.role = 'admin' or t.branch = l.branch or (t.branch = 'egypt' and l.branch in ('egypt', 'rehab', 'sheraton'))) then
    raise exception 'BAD_ASSIGNEE';
  end if;
  update public.leads set assigned_to = p_user::text where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'assignment', coalesce(t.full_name, t.email),
          jsonb_build_object('from', l.assigned_to, 'to', p_user));
end $function$
;

-- Admin moves a lead to the other sales group (Egypt / Türkiye); the least-loaded coordinator there takes it.
CREATE OR REPLACE FUNCTION public.crm_set_branch(p_lead uuid, p_branch text, p_comment text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; l public.leads; v_owner uuid;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role = 'admin';
  if not found then raise exception 'FORBIDDEN'; end if;
  if p_branch not in ('egypt', 'turkey') then raise exception 'BRANCH_REQUIRED'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  if l.branch = p_branch then return jsonb_build_object('branch', p_branch, 'assigned_to', l.assigned_to); end if;
  if exists (select 1 from public.appointments a where a.lead_id = l.id and a.status in ('scheduled', 'confirmed')) then
    raise exception 'HAS_APPOINTMENT';
  end if;
  select s.user_id into v_owner from public.staff s
   where s.active and s.role = 'coordinator' and s.branch = p_branch
   order by (select count(*) from public.leads x where x.assigned_to = s.user_id::text and x.status in ('new', 'contacted', 'qualified')), s.created_at
   limit 1;
  update public.leads set branch = p_branch, assigned_to = v_owner::text where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'system',
          coalesce(nullif(btrim(p_comment), ''), 'branch'), jsonb_build_object('action', 'branch', 'from', l.branch, 'to', p_branch, 'assigned_to', v_owner));
  return jsonb_build_object('branch', p_branch, 'assigned_to', v_owner);
end $function$
;

-- A previous client (status cold) gets a new 90-day window (can_see_previous only).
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
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if l.status <> 'cold' then raise exception 'NOT_COLD'; end if;
  update public.leads set status = 'contacted', window_start = now(), cold_at = null, lost_reason = null,
         next_follow_up = now(), contact_attempts = 0, assigned_to = coalesce(assigned_to, me.user_id::text)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', 'reactivated', jsonb_build_object('action', 'reactivate'));
  return jsonb_build_object('ok', true);
end $function$
;

-- Manual lead ("عميل جديد" / quick add): name + phone; returns the existing lead on a duplicate phone.
CREATE OR REPLACE FUNCTION public.crm_create_lead(p_name text, p_phone text, p_source text, p_service text DEFAULT NULL::text, p_branch text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_lang text DEFAULT 'ar'::text, p_country text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; v_name text; v_phone text; v_branch text; v_country text; v_id uuid; v_dup public.leads; v_notes text;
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
    return jsonb_build_object('duplicate', true,
      'id', case when private.staff_can_see(v_dup.branch) then v_dup.id end,
      'name', case when private.staff_can_see(v_dup.branch) then v_dup.name end);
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
end $function$
;

-- Excel / CSV import in batches of up to 1000 rows; p_previous = import straight into "previous clients".
CREATE OR REPLACE FUNCTION public.crm_import_leads(p_branch text, p_rows jsonb, p_file text DEFAULT NULL::text, p_batch uuid DEFAULT NULL::uuid, p_offset integer DEFAULT 0, p_previous boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  me public.staff; v_batch uuid := coalesce(p_batch, gen_random_uuid());
  r jsonb; i int := 0; v_name text; v_phone text; v_email text; v_status text; v_created timestamptz;
  v_country text; v_notes text; v_id uuid; v_owner text; v_extra jsonb;
  n_ins int := 0; dup jsonb := '[]'; bad jsonb := '[]'; seen text[] := '{}';
begin
  select * into me from public.staff s where s.user_id = auth.uid() and s.active;
  if me.user_id is null or me.role = 'doctor' then raise exception 'FORBIDDEN'; end if;
  if p_branch is null or p_branch not in ('egypt', 'turkey') then raise exception 'BAD_BRANCH'; end if;
  if me.role <> 'admin' and me.branch is distinct from p_branch then raise exception 'FORBIDDEN'; end if;
  if p_previous and not me.can_see_previous then raise exception 'FORBIDDEN'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 1000 then raise exception 'TOO_MANY_ROWS'; end if;
  if p_batch is not null and not exists (select 1 from public.lead_imports b where b.id = p_batch and b.created_by = me.user_id
                                         and b.branch = p_branch and b.undone_at is null) then
    raise exception 'BAD_BATCH';
  end if;

  if p_batch is null then
    insert into public.lead_imports (id, created_by, by_name, branch, file_name)
    values (v_batch, me.user_id, coalesce(me.full_name, me.email), p_branch, left(nullif(trim(p_file), ''), 200));
  end if;

  for r in select value from jsonb_array_elements(p_rows) loop
    i := i + 1;
    v_name := left(regexp_replace(trim(coalesce(r ->> 'name', '')), '\s+', ' ', 'g'), 120);
    v_phone := trim(coalesce(r ->> 'phone', ''));
    if char_length(v_name) < 2 then bad := bad || jsonb_build_object('row', p_offset + i, 'reason', 'NAME'); continue; end if;
    if v_phone !~ '^\+[1-9][0-9]{7,14}$' then bad := bad || jsonb_build_object('row', p_offset + i, 'reason', 'PHONE'); continue; end if;
    if v_phone = any(seen) or exists (select 1 from public.leads l where l.phone = v_phone) then
      dup := dup || jsonb_build_object('row', p_offset + i, 'phone', v_phone); continue;
    end if;
    seen := seen || v_phone;

    v_status := coalesce(nullif(r ->> 'status', ''), 'new');
    if v_status not in ('new', 'contacted', 'qualified', 'booked', 'lost') then v_status := 'new'; end if;
    v_created := null;
    if coalesce(r ->> 'created', '') ~ '^\d{4}-\d{2}-\d{2}$' then
      begin v_created := ((r ->> 'created')::date + time '12:00') at time zone 'UTC'; exception when others then v_created := null; end;
      if v_created > now() or v_created < timestamptz '2000-01-01' then v_created := null; end if;
    end if;
    v_created := coalesce(v_created, now());
    v_email := lower(trim(coalesce(r ->> 'email', '')));
    if v_email !~ '^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$' then v_email := null; end if;
    v_country := upper(coalesce(r ->> 'country', ''));
    if v_country !~ '^[A-Z]{2}$' then v_country := case when p_branch = 'turkey' then 'TR' else 'EG' end; end if;
    v_notes := left(nullif(trim(coalesce(r ->> 'notes', '')), ''), 2000);
    v_extra := case when jsonb_typeof(r -> 'extra') = 'object' then r -> 'extra' else '{}' end;
    if char_length(v_extra::text) > 4000 then v_extra := '{}'; end if;

    v_owner := null;
    if p_previous then v_status := 'cold';
    elsif v_status in ('contacted', 'qualified') then
      select s.user_id::text into v_owner from public.staff s
       where s.active and s.role = 'coordinator' and s.branch = p_branch
       order by (select count(*) from public.leads l where l.assigned_to = s.user_id::text and l.status in ('new', 'contacted', 'qualified')), s.created_at
       limit 1;
    end if;

    insert into public.leads (id, created_at, status, lang, name, country, phone, email, service, branch, source,
                              notes, assigned_to, first_response_at, sla_alerted_at, booked_at, answers)
    values (gen_random_uuid(), v_created, v_status, case when p_branch = 'turkey' then 'en' else 'ar' end, v_name, v_country, v_phone,
            v_email, left(nullif(trim(coalesce(r ->> 'service', '')), ''), 120), p_branch, 'import', v_notes, v_owner,
            case when v_status <> 'new' then v_created end, now(), case when v_status = 'booked' then v_created end,
            jsonb_build_object('import', jsonb_build_object('batch', v_batch, 'row', case when coalesce(r ->> 'n', '') ~ '^\d{1,6}$' then (r ->> 'n')::int else p_offset + i end, 'file', left(p_file, 200), 'extra', v_extra)))
    returning id into v_id;
    if p_previous then update public.leads set cold_at = now() where id = v_id; end if;

    insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
    values (v_id, me.user_id, coalesce(me.full_name, me.email), 'system',
            'Imported from Excel' || coalesce(' · ' || left(p_file, 120), ''), jsonb_build_object('import_batch', v_batch));
    if v_notes is not null then
      insert into public.lead_events (lead_id, author, author_name, kind, body, created_at)
      values (v_id, me.user_id, coalesce(me.full_name, me.email), 'note', left(v_notes, 4000), v_created);
    end if;
    n_ins := n_ins + 1;
  end loop;

  update public.lead_imports b set rows_total = b.rows_total + i, inserted = b.inserted + n_ins,
         duplicates = b.duplicates + jsonb_array_length(dup), invalid = b.invalid + jsonb_array_length(bad)
   where b.id = v_batch;
  return jsonb_build_object('batch', v_batch, 'inserted', n_ins, 'duplicates', dup, 'invalid', bad);
end $function$
;

-- Doctor schedule (can_schedule only): add / edit a block of consultation slots or an operation day.
CREATE OR REPLACE FUNCTION public.crm_block_save(p_id uuid, p_branch text, p_kind text, p_day date, p_start time without time zone, p_end time without time zone, p_slot_minutes integer DEFAULT NULL::integer, p_capacity integer DEFAULT 1, p_note text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; c public.clinics; v_s timestamptz; v_e timestamptz; v_id uuid := p_id; old public.availability_blocks;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into c from public.clinics where branch = p_branch;
  if not found or c.scheduling <> 'blocks' or not private.staff_can_see(p_branch) then raise exception 'BAD_BRANCH'; end if;
  if p_kind is null or p_kind not in ('consultation', 'operation') then raise exception 'KIND_REQUIRED'; end if;
  if p_kind = 'operation' and p_branch not in ('sheraton', 'turkey') then raise exception 'OPERATION_LOCATION'; end if;
  if p_day is null or p_start is null or p_end is null or p_end <= p_start then raise exception 'BAD_TIME'; end if;
  if p_kind = 'consultation' and (p_slot_minutes is null or p_slot_minutes not between 10 and 240) then raise exception 'BAD_DURATION'; end if;
  if p_capacity is null or p_capacity not between 1 and 20 then raise exception 'BAD_CAPACITY'; end if;
  v_s := (p_day + p_start) at time zone c.timezone; v_e := (p_day + p_end) at time zone c.timezone;
  if v_e < now() then raise exception 'BLOCK_IN_PAST'; end if;
  if exists (select 1 from public.availability_blocks x
              where private.branch_group(x.branch) = private.branch_group(p_branch)
                and (v_id is null or x.id <> v_id) and x.starts_at < v_e and x.ends_at > v_s) then
    raise exception 'BLOCK_OVERLAP';
  end if;
  if v_id is not null then
    select * into old from public.availability_blocks where id = v_id for update;
    if not found or not private.staff_can_see(old.branch) then raise exception 'NOT_FOUND'; end if;
    if exists (select 1 from public.appointments a where a.block_id = v_id and a.status in ('scheduled', 'confirmed'))
       and (old.branch <> p_branch or old.kind <> p_kind or old.starts_at <> v_s or old.ends_at <> v_e
            or old.slot_minutes is distinct from case when p_kind = 'consultation' then p_slot_minutes end
            or p_capacity < old.capacity) then
      raise exception 'HAS_BOOKINGS';
    end if;
    update public.availability_blocks set branch = p_branch, kind = p_kind, starts_at = v_s, ends_at = v_e,
           slot_minutes = case when p_kind = 'consultation' then p_slot_minutes end, capacity = p_capacity,
           note = nullif(btrim(p_note), '') where id = v_id;
  else
    insert into public.availability_blocks (branch, kind, starts_at, ends_at, slot_minutes, capacity, note, created_by)
    values (p_branch, p_kind, v_s, v_e, case when p_kind = 'consultation' then p_slot_minutes end, p_capacity,
            nullif(btrim(p_note), ''), auth.uid())
    returning id into v_id;
  end if;
  return v_id;
end $function$
;

-- Delete a schedule block (refused while it has active bookings).
CREATE OR REPLACE FUNCTION public.crm_block_delete(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; b public.availability_blocks;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into b from public.availability_blocks where id = p_id for update;
  if not found or not private.staff_can_see(b.branch) then raise exception 'NOT_FOUND'; end if;
  if exists (select 1 from public.appointments a where a.block_id = p_id and a.status in ('scheduled', 'confirmed')) then
    raise exception 'HAS_BOOKINGS';
  end if;
  delete from public.availability_blocks where id = p_id;
end $function$
;

-- Copy one week's schedule blocks to another week (skips past and overlapping blocks).
CREATE OR REPLACE FUNCTION public.crm_blocks_copy_week(p_group text, p_from date, p_to date)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare me public.staff; r record; n int := 0; v_s timestamptz; v_e timestamptz; shift int := p_to - p_from;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  if p_group not in ('egypt', 'turkey') or not private.staff_can_see(p_group) then raise exception 'BAD_BRANCH'; end if;
  if shift = 0 or abs(shift) % 7 <> 0 then raise exception 'BAD_TIME'; end if;
  for r in select x.*, c.timezone from public.availability_blocks x join public.clinics c on c.branch = x.branch
            where private.branch_group(x.branch) = p_group
              and (x.starts_at at time zone c.timezone)::date between p_from and p_from + 6 order by x.starts_at loop
    v_s := ((r.starts_at at time zone r.timezone) + make_interval(days => shift)) at time zone r.timezone;
    v_e := ((r.ends_at at time zone r.timezone) + make_interval(days => shift)) at time zone r.timezone;
    continue when v_e < now();
    continue when exists (select 1 from public.availability_blocks x
                           where private.branch_group(x.branch) = p_group and x.starts_at < v_e and x.ends_at > v_s);
    insert into public.availability_blocks (branch, kind, starts_at, ends_at, slot_minutes, capacity, note, created_by)
    values (r.branch, r.kind, v_s, v_e, r.slot_minutes, r.capacity, r.note, auth.uid());
    n := n + 1;
  end loop;
  return n;
end $function$
;
