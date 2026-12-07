-- Elite+ CRM: Egypt works as one sales team over two locations, booked from the doctor's published schedule.
--   • Leads are Egypt or Türkiye (website form). Staff branch 'egypt' sees Egypt leads and both Egypt locations.
--   • Rehab = consultations only; Sheraton = consultations + operations.
--   • The doctor publishes availability blocks (date, location, type, time range, slot length, patients per slot).
--     Egypt bookings must land on a free slot of a block of the chosen type; Türkiye keeps opening hours + capacity.

-- 1. Branch scopes ----------------------------------------------------------------------------------------------
alter table public.staff drop constraint if exists staff_branch_check;
alter table public.staff add constraint staff_branch_check check (branch is null or branch in ('egypt', 'rehab', 'sheraton', 'turkey'));
alter table public.lead_imports drop constraint if exists lead_imports_branch_check;
alter table public.lead_imports add constraint lead_imports_branch_check check (branch in ('egypt', 'rehab', 'sheraton', 'turkey'));
alter table public.campaigns drop constraint if exists campaigns_branch_check;
alter table public.campaigns add constraint campaigns_branch_check check (branch is null or branch in ('egypt', 'rehab', 'sheraton', 'turkey'));

-- Egypt locations belong to the 'egypt' group.
create or replace function private.branch_group(b text) returns text language sql immutable set search_path = '' as $$
  select case when b in ('egypt', 'rehab', 'sheraton') then 'egypt' else b end;
$$;

create or replace function private.staff_can_see(target_branch text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.staff s
    where s.user_id = auth.uid() and s.active
      and (s.role = 'admin'
           or (s.branch is not null and s.branch = target_branch)
           or (s.branch = 'egypt' and target_branch in ('egypt', 'rehab', 'sheraton'))));
$$;

-- New Egypt leads go to the least-loaded Egypt coordinator.
create or replace function private.leads_route() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.campaign_id is null and coalesce(new.attribution ->> 'utm_campaign', '') <> '' then
    select c.id into new.campaign_id from public.campaigns c
     where lower(c.utm_campaign) = lower(new.attribution ->> 'utm_campaign') limit 1;
  end if;
  if new.status = 'new' and new.assigned_to is null and new.branch in ('egypt', 'rehab', 'sheraton', 'turkey')
     and (tg_op = 'INSERT' or old.status is distinct from 'new' or old.branch is distinct from new.branch) then
    select s.user_id::text into new.assigned_to
      from public.staff s
     where s.active and s.role = 'coordinator'
       and (s.branch = new.branch or (s.branch = 'egypt' and new.branch in ('rehab', 'sheraton')))
     order by (select count(*) from public.leads l
                where l.assigned_to = s.user_id::text and l.status in ('new', 'contacted', 'qualified')),
              s.created_at
     limit 1;
  end if;
  return new;
end $$;

-- Existing Rehab/Sheraton leads become Egypt leads (the location now lives on the appointment).
update public.leads set branch = 'egypt' where branch in ('rehab', 'sheraton');

-- 2. Doctor's availability blocks -------------------------------------------------------------------------------
alter table public.clinics add column if not exists scheduling text not null default 'hours'
  check (scheduling in ('hours', 'blocks'));
update public.clinics set scheduling = 'blocks' where branch in ('rehab', 'sheraton');

create table if not exists public.availability_blocks (
  id           uuid primary key default gen_random_uuid(),
  branch       text not null references public.clinics(branch),
  kind         text not null check (kind in ('consultation', 'operation')),
  starts_at    timestamptz not null,
  ends_at      timestamptz not null,
  slot_minutes int check (slot_minutes is null or slot_minutes between 10 and 240),
  capacity     int not null default 1 check (capacity between 1 and 20),
  note         text check (note is null or char_length(note) <= 300),
  created_by   uuid,
  created_at   timestamptz not null default now(),
  check (ends_at > starts_at and ends_at - starts_at <= interval '14 hours'),
  check (kind = 'operation' or slot_minutes is not null),
  check (kind = 'consultation' or branch in ('sheraton', 'turkey'))   -- operations only where they are performed
);
create index if not exists availability_blocks_branch_idx on public.availability_blocks (branch, starts_at);
alter table public.availability_blocks enable row level security;
revoke all on public.availability_blocks from anon, authenticated;
grant select on public.availability_blocks to authenticated;
drop policy if exists blocks_read on public.availability_blocks;
create policy blocks_read on public.availability_blocks for select to authenticated using (private.staff_can_see(branch));

alter table public.appointments add column if not exists kind text check (kind is null or kind in ('consultation', 'operation'));
alter table public.appointments add column if not exists block_id uuid references public.availability_blocks(id) on delete set null;
create index if not exists appointments_block_idx on public.appointments (block_id, starts_at) where block_id is not null;

-- Block-booked appointments are checked against their block (in block_slot), not against clinic capacity.
create or replace function private.appointments_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare cap int; peak int;
begin
  if new.status in ('cancelled', 'no_show', 'completed') then return new; end if;
  if new.block_id is not null then return new; end if;
  if tg_op = 'UPDATE' and new.starts_at = old.starts_at and new.ends_at = old.ends_at
     and new.branch = old.branch and old.status not in ('cancelled', 'no_show') then return new; end if;
  perform pg_advisory_xact_lock(hashtext('elite-appt-' || new.branch));
  select capacity into cap from public.clinics where branch = new.branch;
  select coalesce(max(c), 0) into peak from (
    select (select count(*) from public.appointments b
             where b.branch = new.branch and b.id <> new.id and b.status in ('scheduled', 'confirmed')
               and b.starts_at <= p and b.ends_at > p) as c
    from (select new.starts_at as p
          union
          select a.starts_at from public.appointments a
           where a.branch = new.branch and a.id <> new.id and a.status in ('scheduled', 'confirmed')
             and a.starts_at > new.starts_at and a.starts_at < new.ends_at) pts) x;
  if peak >= cap then raise exception 'SLOT_FULL' using errcode = 'P0001'; end if;
  return new;
end $$;

-- Resolve a requested start time to a free slot of a block. Locks the block so two bookings cannot race.
create or replace function private.block_slot(p_branch text, p_kind text, p_start timestamptz, p_except uuid default null,
                                              out block_id uuid, out slot_start timestamptz, out slot_end timestamptz)
language plpgsql security definer set search_path = '' as $$
declare b public.availability_blocks; taken int;
begin
  if p_kind not in ('consultation', 'operation') then raise exception 'KIND_REQUIRED'; end if;
  select * into b from public.availability_blocks x
   where x.branch = p_branch and x.kind = p_kind and p_start >= x.starts_at and p_start < x.ends_at
     and ((x.kind = 'operation' and p_start = x.starts_at)
       or (x.kind = 'consultation'
           and (extract(epoch from (p_start - x.starts_at))::bigint % (x.slot_minutes * 60)) = 0
           and p_start + make_interval(mins => x.slot_minutes) <= x.ends_at))
   order by x.starts_at limit 1;
  if b.id is null then raise exception 'NO_SLOT'; end if;
  perform pg_advisory_xact_lock(hashtext('elite-block-' || b.id::text));
  select count(*) into taken from public.appointments a
   where a.block_id = b.id and a.starts_at = p_start and a.status in ('scheduled', 'confirmed')
     and (p_except is null or a.id <> p_except);
  if taken >= b.capacity then raise exception 'SLOT_FULL'; end if;
  block_id := b.id; slot_start := p_start;
  slot_end := case when b.kind = 'operation' then b.ends_at else p_start + make_interval(mins => b.slot_minutes) end;
end $$;

-- Slots offered to sales (and shown in the calendar) for block-scheduled locations.
create or replace function public.crm_block_slots(p_branch text, p_kind text default null, p_from date default current_date, p_days int default 14)
returns table (slot_start timestamptz, slot_end timestamptz, capacity int, booked int, block_id uuid, kind text)
language sql stable security definer set search_path = '' as $$
  with c as (select * from public.clinics where branch = p_branch and private.staff_can_see(p_branch)),
  b as (
    select x.* from public.availability_blocks x, c
     where x.branch = c.branch and (p_kind is null or x.kind = p_kind)
       and (x.starts_at at time zone c.timezone)::date between p_from and p_from + least(greatest(coalesce(p_days, 14), 1), 62) - 1),
  s as (
    select b.id, b.kind, b.capacity, gs as st, gs + make_interval(mins => b.slot_minutes) as en
      from b cross join lateral generate_series(b.starts_at, b.ends_at - make_interval(mins => b.slot_minutes), make_interval(mins => b.slot_minutes)) gs
     where b.kind = 'consultation'
    union all
    select b.id, b.kind, b.capacity, b.starts_at, b.ends_at from b where b.kind = 'operation')
  select s.st, s.en, s.capacity,
         (select count(*)::int from public.appointments a where a.block_id = s.id and a.starts_at = s.st and a.status in ('scheduled', 'confirmed')),
         s.id, s.kind
    from s order by 1;
$$;

-- The calendar keeps using crm_availability: block-scheduled locations now return their published slots.
create or replace function public.crm_availability(p_branch text, p_from date, p_days integer default 7)
returns table (slot_start timestamptz, slot_end timestamptz, capacity integer, booked integer)
language sql stable security definer set search_path = '' as $$
  with c as (select * from public.clinics where branch = p_branch and private.staff_can_see(p_branch)),
  days as (select (p_from + g)::date as d from generate_series(0, least(greatest(coalesce(p_days, 7), 1), 42) - 1) g),
  slots as (
    select (ts at time zone c.timezone) as s, c.slot_minutes, c.capacity
      from c cross join days
      join public.clinic_hours h on h.branch = c.branch and h.weekday = extract(dow from days.d)
      cross join lateral generate_series(days.d + h.opens, days.d + h.closes - make_interval(mins => c.slot_minutes),
                                         make_interval(mins => c.slot_minutes)) ts
     where c.scheduling = 'hours'
       and not exists (select 1 from public.clinic_closures x where x.branch = c.branch and x.day = days.d))
  select s.s, s.s + make_interval(mins => s.slot_minutes), s.capacity,
         (select count(*)::int from public.appointments a
           where a.branch = p_branch and a.status in ('scheduled', 'confirmed')
             and a.starts_at < s.s + make_interval(mins => s.slot_minutes) and a.ends_at > s.s)
    from slots s
  union all
  select x.slot_start, x.slot_end, x.capacity, x.booked
    from c, public.crm_block_slots(p_branch, null, p_from, least(greatest(coalesce(p_days, 7), 1), 42)) x
   where c.scheduling = 'blocks'
  order by 1;
$$;

-- Doctor / admin: create or edit a block (times in the location's local time).
create or replace function public.crm_block_save(p_id uuid, p_branch text, p_kind text, p_day date, p_start time, p_end time,
                                                 p_slot_minutes int default null, p_capacity int default 1, p_note text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare me public.staff; c public.clinics; v_s timestamptz; v_e timestamptz; v_id uuid := p_id; old public.availability_blocks;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role in ('admin', 'doctor');
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into c from public.clinics where branch = p_branch;
  if not found or c.scheduling <> 'blocks' or not private.staff_can_see(p_branch) then raise exception 'BAD_BRANCH'; end if;
  if p_kind not in ('consultation', 'operation') then raise exception 'KIND_REQUIRED'; end if;
  if p_kind = 'operation' and p_branch not in ('sheraton', 'turkey') then raise exception 'OPERATION_LOCATION'; end if;
  if p_day is null or p_start is null or p_end is null or p_end <= p_start then raise exception 'BAD_TIME'; end if;
  if p_kind = 'consultation' and (p_slot_minutes is null or p_slot_minutes not between 10 and 240) then raise exception 'BAD_DURATION'; end if;
  if p_capacity is null or p_capacity not between 1 and 20 then raise exception 'BAD_CAPACITY'; end if;
  v_s := (p_day + p_start) at time zone c.timezone; v_e := (p_day + p_end) at time zone c.timezone;
  if v_e < now() then raise exception 'BLOCK_IN_PAST'; end if;
  -- One doctor covers the whole group: blocks may not overlap across its locations.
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
end $$;

create or replace function public.crm_block_delete(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.staff; b public.availability_blocks;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role in ('admin', 'doctor');
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into b from public.availability_blocks where id = p_id for update;
  if not found or not private.staff_can_see(b.branch) then raise exception 'NOT_FOUND'; end if;
  if exists (select 1 from public.appointments a where a.block_id = p_id and a.status in ('scheduled', 'confirmed')) then
    raise exception 'HAS_BOOKINGS';
  end if;
  delete from public.availability_blocks where id = p_id;
end $$;

-- Copy one week's blocks of a group to another week (same weekday and times); skips overlaps and past days.
create or replace function public.crm_blocks_copy_week(p_group text, p_from date, p_to date) returns int
language plpgsql security definer set search_path = '' as $$
declare me public.staff; r record; n int := 0; v_s timestamptz; v_e timestamptz; shift int := p_to - p_from;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role in ('admin', 'doctor');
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
end $$;

-- 3. Booking -----------------------------------------------------------------------------------------------------
drop function if exists public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric);
create or replace function public.crm_log_contact(p_lead uuid, p_outcome text, p_comment text, p_follow_up timestamptz default null,
  p_appt_start timestamptz default null, p_appt_minutes int default null, p_branch text default null,
  p_lost_reason text default null, p_value numeric default null, p_kind text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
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

  if p_outcome = 'booked' then
    if p_appt_start is null then raise exception 'APPOINTMENT_REQUIRED'; end if;
    -- Location: an Egypt lead is booked at Rehab or Sheraton; a Türkiye lead in Türkiye; an unsure lead anywhere (admin).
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
    values (l.id, v_loc, v_s, v_e, l.service, auth.uid(), case when v_mode = 'blocks' then p_kind else p_kind end, v_block)
    returning id into v_appt;
    if l.branch not in ('egypt', 'rehab', 'sheraton', 'turkey') then v_lead_branch := private.branch_group(v_loc); end if;
    v_status := 'booked';
  elsif p_outcome = 'lost' then
    if char_length(coalesce(btrim(p_lost_reason), '')) < 2 then raise exception 'LOST_REASON_REQUIRED'; end if;
    v_status := 'lost';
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
    next_follow_up    = case when v_status in ('lost') then null else p_follow_up end,
    booked_at         = case when p_outcome = 'booked' then now() else booked_at end,
    treatment_date    = case when p_outcome = 'booked' then (v_s at time zone v_tz)::date else treatment_date end,
    lost_reason       = case when v_status = 'lost' then btrim(p_lost_reason) else null end,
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
end $$;
revoke all on function public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric, text) from public, anon;
grant execute on function public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric, text) to authenticated;

-- Reschedule: block appointments move to another free slot of the same type and location.
create or replace function public.crm_appointment_update(p_id uuid, p_action text, p_comment text, p_start timestamptz default null,
  p_minutes int default null, p_revenue numeric default null, p_currency text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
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
    update public.leads l set status = 'booked', treatment_date = (v_s at time zone c.timezone)::date
      from public.clinics c where l.id = a.lead_id and c.branch = a.branch;
    v_new := 'scheduled';
  else
    v_new := case p_action when 'confirm' then 'confirmed' when 'complete' then 'completed'
                           when 'no_show' then 'no_show' else 'cancelled' end;
    update public.appointments set status = v_new where id = a.id;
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
end $$;

-- 4. Assignment, branch moves, imports follow the Egypt group ---------------------------------------------------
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
  if not (t.role = 'admin' or t.branch = l.branch or (t.branch = 'egypt' and l.branch in ('egypt', 'rehab', 'sheraton'))) then
    raise exception 'BAD_ASSIGNEE';
  end if;
  update public.leads set assigned_to = p_user::text where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'assignment', coalesce(t.full_name, t.email),
          jsonb_build_object('from', l.assigned_to, 'to', p_user));
end $$;

create or replace function public.crm_set_branch(p_lead uuid, p_branch text, p_comment text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
end $$;

revoke all on function public.crm_block_slots(text, text, date, int), public.crm_block_save(uuid, text, text, date, time, time, int, int, text),
  public.crm_block_delete(uuid), public.crm_blocks_copy_week(text, date, date) from public, anon;
grant execute on function public.crm_block_slots(text, text, date, int), public.crm_block_save(uuid, text, text, date, time, time, int, int, text),
  public.crm_block_delete(uuid), public.crm_blocks_copy_week(text, date, date) to authenticated;
revoke all on function private.block_slot(text, text, timestamptz, uuid), private.branch_group(text) from public, anon, authenticated;

-- Imports can target the Egypt group.
do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_import_leads(text,jsonb,text,uuid,int)'::regprocedure);
  if position($a$p_branch not in ('rehab', 'sheraton', 'turkey')$a$ in d) = 0 then raise exception 'import pattern missing'; end if;
  execute replace(d, $a$p_branch not in ('rehab', 'sheraton', 'turkey')$a$, $a$p_branch not in ('egypt', 'turkey')$a$);
end $$;
