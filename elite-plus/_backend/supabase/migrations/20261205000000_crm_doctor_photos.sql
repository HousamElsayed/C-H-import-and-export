-- Doctor role + photo features.
-- Doctors: read patient files and photos of their clinic, add medical notes and upload photos.
--          They cannot change stages, book, assign, or edit sales fields.
-- Photos:  staff upload before/after/follow-up photos to the private bucket under <lead_id>/crm/<file>;
--          metadata lives in lead_photos. Assessment photos from the website stay in leads.photo_paths.

alter table public.staff drop constraint if exists staff_role_check;
alter table public.staff add constraint staff_role_check check (role in ('admin', 'coordinator', 'doctor'));

create or replace function private.is_doctor() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.staff s where s.user_id = auth.uid() and s.active and s.role = 'doctor');
$$;
revoke all on function private.is_doctor() from public;
grant execute on function private.is_doctor() to authenticated;

-- Doctors cannot edit sales fields on the lead (value, campaign).
drop policy if exists leads_staff_update on public.leads;
create policy leads_staff_update on public.leads for update to authenticated
  using (private.staff_can_see(branch) and not private.is_doctor())
  with check (private.staff_can_see(branch) and not private.is_doctor());

-- Medical notes: written by doctors (or admins), visible to everyone who can see the patient.
alter table public.lead_events drop constraint if exists lead_events_kind_check;
alter table public.lead_events add constraint lead_events_kind_check
  check (kind in ('note', 'medical', 'status', 'assignment', 'booking', 'call', 'appointment', 'system', 'photo'));
drop policy if exists events_staff_insert on public.lead_events;
create policy events_staff_insert on public.lead_events for insert to authenticated
  with check (author = auth.uid()
    and (kind = 'note' or (kind = 'medical' and (private.is_doctor() or private.is_admin())))
    and exists (select 1 from public.leads l where l.id = lead_id and private.staff_can_see(l.branch)));

-- Photo metadata.
create table if not exists public.lead_photos (
  id              uuid primary key default gen_random_uuid(),
  lead_id         uuid not null references public.leads (id) on delete cascade,
  path            text not null unique check (path ~ '^[0-9a-f-]{36}/crm/[A-Za-z0-9._-]{1,120}$'),
  kind            text not null check (kind in ('before', 'after', 'follow_up', 'other')),
  follow_up_month smallint check (follow_up_month is null or follow_up_month between 1 and 36),
  taken_on        date not null default current_date,
  caption         text check (caption is null or char_length(caption) <= 300),
  uploaded_by     uuid references auth.users (id),
  uploaded_name   text,
  created_at      timestamptz not null default now(),
  check ((kind = 'follow_up') = (follow_up_month is not null)),
  check (split_part(path, '/', 1) = lead_id::text)
);
create index if not exists lead_photos_lead_idx on public.lead_photos (lead_id, taken_on desc);
alter table public.lead_photos enable row level security;
grant select, insert on public.lead_photos to authenticated;
grant delete on public.lead_photos to authenticated;
create policy lead_photos_read on public.lead_photos for select to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_id and private.staff_can_see(l.branch)));
create policy lead_photos_add on public.lead_photos for insert to authenticated
  with check (uploaded_by = auth.uid()
    and exists (select 1 from public.leads l where l.id = lead_id and private.staff_can_see(l.branch)));
create policy lead_photos_admin_delete on public.lead_photos for delete to authenticated using (private.is_admin());

-- Timeline entry for each uploaded photo (who added what, when).
create or replace function private.lead_photos_log() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (new.lead_id, new.uploaded_by, new.uploaded_name, 'photo', coalesce(nullif(new.caption, ''), new.kind),
          jsonb_build_object('photo_id', new.id, 'kind', new.kind, 'follow_up_month', new.follow_up_month, 'taken_on', new.taken_on));
  return new;
end $$;
revoke all on function private.lead_photos_log() from public, anon, authenticated;
drop trigger if exists lead_photos_log on public.lead_photos;
create trigger lead_photos_log after insert on public.lead_photos for each row execute function private.lead_photos_log();

-- Storage: staff upload only under <lead they can see>/crm/…; only admins delete. (Reads use lead_photos_staff_read.)
drop policy if exists lead_photos_staff_upload on storage.objects;
create policy lead_photos_staff_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'lead-photos' and split_part(name, '/', 2) = 'crm'
    and exists (select 1 from public.leads l where l.id::text = split_part(storage.objects.name, '/', 1) and private.staff_can_see(l.branch)));
drop policy if exists lead_photos_admin_remove on storage.objects;
create policy lead_photos_admin_remove on storage.objects for delete to authenticated
  using (bucket_id = 'lead-photos' and private.is_admin());

-- Sales actions: doctors are refused; doctors cannot be a lead's owner.
create or replace function public.crm_log_contact(
  p_lead uuid, p_outcome text, p_comment text,
  p_follow_up timestamptz default null,
  p_appt_start timestamptz default null, p_appt_minutes int default null,
  p_branch text default null, p_lost_reason text default null, p_value numeric default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me public.staff; l public.leads; v_status text; v_branch text; v_appt uuid; v_tz text;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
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

create or replace function public.crm_appointment_update(
  p_id uuid, p_action text, p_comment text,
  p_start timestamptz default null, p_minutes int default null,
  p_revenue numeric default null, p_currency text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; a public.appointments; v_new text; v_active int;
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
    if p_start is null or p_minutes is null or p_minutes not between 15 and 720 then raise exception 'APPOINTMENT_REQUIRED'; end if;
    if p_start < now() - interval '1 hour' then raise exception 'APPOINTMENT_IN_PAST'; end if;
    if me.role <> 'admin' and not private.within_hours(a.branch, p_start, p_start + make_interval(mins => p_minutes)) then
      raise exception 'OUTSIDE_HOURS';
    end if;
    update public.appointments set starts_at = p_start, ends_at = p_start + make_interval(mins => p_minutes), status = 'scheduled'
     where id = a.id;
    update public.leads l set status = 'booked', treatment_date = (p_start at time zone c.timezone)::date
      from public.clinics c where l.id = a.lead_id and c.branch = a.branch;
    v_new := 'scheduled';
  else
    v_new := case p_action when 'confirm' then 'confirmed' when 'complete' then 'completed'
                           when 'no_show' then 'no_show' else 'cancelled' end;
    update public.appointments set status = v_new where id = a.id;
    if v_new = 'completed' and p_revenue is not null then
      update public.leads set revenue = p_revenue,
             revenue_currency = coalesce(nullif(upper(btrim(p_currency)), ''), revenue_currency, 'EUR')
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
                             'start', coalesce(p_start, a.starts_at), 'minutes', p_minutes, 'revenue', p_revenue));
  return jsonb_build_object('status', v_new);
end $$;

create or replace function public.crm_assign(p_lead uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads; t public.staff;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  select * into t from public.staff where user_id = p_user and active and role <> 'doctor';
  if not found then raise exception 'BAD_ASSIGNEE'; end if;
  if not (t.role = 'admin' or t.branch is null or t.branch = l.branch or l.branch = 'unsure') then raise exception 'BAD_ASSIGNEE'; end if;
  update public.leads set assigned_to = p_user::text where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'assignment', coalesce(t.full_name, t.email),
          jsonb_build_object('from', l.assigned_to, 'to', p_user));
end $$;
