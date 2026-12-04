-- Calls on abandoned (partial) forms keep is_partial: those rows have no recorded consent.
create or replace function public.crm_log_contact(
  p_lead uuid, p_outcome text, p_comment text,
  p_follow_up timestamptz default null,
  p_appt_start timestamptz default null, p_appt_minutes int default null,
  p_branch text default null, p_lost_reason text default null, p_value numeric default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me public.staff; l public.leads; v_status text; v_branch text; v_appt uuid; v_tz text;
begin
  select * into me from public.staff where user_id = auth.uid() and active;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if p_outcome is null or p_outcome not in ('no_answer', 'contacted', 'qualified', 'booked', 'lost') then raise exception 'BAD_OUTCOME'; end if;
  if char_length(coalesce(btrim(p_comment), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  if char_length(p_comment) > 4000 then raise exception 'COMMENT_TOO_LONG'; end if;
  if p_value is not null and p_value < 0 then raise exception 'BAD_VALUE'; end if;

  v_branch := case when l.branch = 'unsure' and p_branch in ('turkey', 'egypt') then p_branch else l.branch end;

  if p_outcome = 'booked' then
    if p_appt_start is null or p_appt_minutes is null then raise exception 'APPOINTMENT_REQUIRED'; end if;
    if p_appt_minutes not between 15 and 720 then raise exception 'BAD_DURATION'; end if;
    if v_branch not in ('turkey', 'egypt') then raise exception 'BRANCH_REQUIRED'; end if;
    if not private.staff_can_see(v_branch) then raise exception 'FORBIDDEN'; end if;
    if p_appt_start < now() - interval '1 hour' then raise exception 'APPOINTMENT_IN_PAST'; end if;
    if me.role <> 'admin' and not private.within_hours(v_branch, p_appt_start, p_appt_start + make_interval(mins => p_appt_minutes)) then
      raise exception 'OUTSIDE_HOURS';
    end if;
    insert into public.appointments (lead_id, branch, starts_at, ends_at, service, created_by)
    values (l.id, v_branch, p_appt_start, p_appt_start + make_interval(mins => p_appt_minutes), l.service, auth.uid())
    returning id into v_appt;
    select timezone into v_tz from public.clinics where branch = v_branch;
    v_status := 'booked';
  elsif p_outcome = 'lost' then
    if char_length(coalesce(btrim(p_lost_reason), '')) < 2 then raise exception 'LOST_REASON_REQUIRED'; end if;
    v_status := 'lost';
  elsif p_outcome = 'no_answer' then
    v_status := case when l.status in ('partial', 'new') then 'new' else l.status end;
  else
    -- A reserved patient stays reserved when they are simply called again.
    v_status := case when l.status = 'booked' then 'booked' else p_outcome end;
  end if;

  if v_status in ('new', 'contacted', 'qualified') and p_follow_up is null then raise exception 'FOLLOW_UP_REQUIRED'; end if;
  if p_follow_up is not null and p_follow_up < now() - interval '5 minutes' then raise exception 'FOLLOW_UP_IN_PAST'; end if;

  update public.leads set
    status            = v_status,
    branch            = v_branch,
    first_response_at = coalesce(first_response_at, now()),
    last_contact_at   = now(),
    contact_attempts  = contact_attempts + 1,
    next_follow_up    = case when v_status in ('lost') then null else p_follow_up end,
    booked_at         = case when p_outcome = 'booked' then now() else booked_at end,
    treatment_date    = case when p_outcome = 'booked' then (p_appt_start at time zone v_tz)::date else treatment_date end,
    lost_reason       = case when v_status = 'lost' then btrim(p_lost_reason) else null end,
    estimated_value   = coalesce(p_value, estimated_value),
    assigned_to       = coalesce(assigned_to, auth.uid()::text)
  where id = l.id;

  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'call', btrim(p_comment),
          jsonb_build_object('outcome', p_outcome, 'from', l.status, 'to', v_status, 'follow_up', p_follow_up,
                             'appointment_id', v_appt, 'appointment_start', p_appt_start, 'minutes', p_appt_minutes,
                             'branch', v_branch, 'lost_reason', p_lost_reason));
  return jsonb_build_object('status', v_status, 'appointment_id', v_appt);
end $$;
