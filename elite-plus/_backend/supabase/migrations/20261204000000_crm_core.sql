-- Elite+ CRM core: clinics & availability, appointments, ad campaigns, forced call outcomes,
-- auto-assignment and SLA tracking. Every status change goes through crm_log_contact() (comment
-- required; reservation requires date/time; lost requires a reason), enforced in the database.
begin;

-- ---------------------------------------------------------------------------------------------
-- 0. Grant hardening. Supabase's default grants gave anon/authenticated broad table privileges
--    (incl. TRUNCATE, which RLS does not cover). Keep only what the CRM needs.
-- ---------------------------------------------------------------------------------------------
revoke all on table public.staff, public.lead_events, public.lead_requests, public._conn_test from anon;
revoke all on table public.staff, public.lead_events, public.lead_requests, public._conn_test from authenticated;
grant select on public.staff to authenticated;
grant select, insert on public.lead_events to authenticated;
revoke insert, update, delete, truncate, references, trigger on public.ad_conversions, public.pipeline_report from anon, authenticated;
-- Status, booking, loss and assignment change only through the functions below (audit trail).
revoke update (status, booked_at, treatment_date, lost_reason, assigned_to) on public.leads from authenticated;

-- ---------------------------------------------------------------------------------------------
-- 1. Access helpers. 'unsure' leads are a shared queue every active staff member can see.
-- ---------------------------------------------------------------------------------------------
create or replace function private.staff_can_see(target_branch text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.staff s
    where s.user_id = auth.uid() and s.active
      and (s.role = 'admin' or s.branch is null or s.branch = target_branch or target_branch = 'unsure'));
$$;
create or replace function private.is_staff() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.staff s where s.user_id = auth.uid() and s.active);
$$;
revoke all on function private.is_staff() from public;
grant execute on function private.is_staff() to authenticated;

alter table public.staff
  add column if not exists must_change_password boolean not null default false,
  add column if not exists phone text,
  add column if not exists telegram_chat_id text;

-- ---------------------------------------------------------------------------------------------
-- 2. Clinics, opening hours, closures (drive the availability calendar).
--    weekday follows extract(dow): 0 = Sunday … 6 = Saturday.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.clinics (
  branch       text primary key check (branch in ('turkey', 'egypt')),
  name_en      text not null,
  name_ar      text not null,
  timezone     text not null,
  slot_minutes int  not null default 60 check (slot_minutes between 15 and 240),
  capacity     int  not null default 2  check (capacity between 1 and 20),
  updated_at   timestamptz not null default now()
);
insert into public.clinics (branch, name_en, name_ar, timezone) values
  ('turkey', 'Istanbul, Türkiye', 'إسطنبول، تركيا', 'Europe/Istanbul'),
  ('egypt',  'Cairo, Egypt',      'القاهرة، مصر',   'Africa/Cairo')
on conflict (branch) do nothing;

create table if not exists public.clinic_hours (
  branch  text not null references public.clinics (branch) on delete cascade,
  weekday smallint not null check (weekday between 0 and 6),
  opens   time not null,
  closes  time not null,
  primary key (branch, weekday),
  check (closes > opens)
);
-- Defaults to confirm with the clinics: Türkiye Mon–Sat, Egypt Sat–Thu, 09:00–18:00.
insert into public.clinic_hours (branch, weekday, opens, closes)
select 'turkey', d::smallint, time '09:00', time '18:00' from generate_series(1, 6) d
union all
select 'egypt', d::smallint, time '09:00', time '18:00' from unnest(array[0, 1, 2, 3, 4, 6]) d
on conflict do nothing;

create table if not exists public.clinic_closures (
  id     bigint generated always as identity primary key,
  branch text not null references public.clinics (branch) on delete cascade,
  day    date not null,
  reason text check (reason is null or char_length(reason) <= 200),
  unique (branch, day)
);

-- ---------------------------------------------------------------------------------------------
-- 3. Ad campaigns (الحملات الإعلانية). Leads link by utm_campaign (website) or bot start-param.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.campaigns (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (char_length(name) between 2 and 120),
  channel      text not null check (channel in ('instagram','facebook','meta','google','tiktok','snapchat','youtube','telegram','whatsapp','referral','other')),
  utm_campaign text check (utm_campaign is null or utm_campaign ~ '^[A-Za-z0-9._-]{1,80}$'),
  branch       text check (branch in ('turkey', 'egypt')),
  starts_on    date,
  ends_on      date,
  spend        numeric(12, 2) not null default 0 check (spend >= 0),
  currency     text not null default 'EUR' check (currency ~ '^[A-Z]{3}$'),
  active       boolean not null default true,
  notes        text check (notes is null or char_length(notes) <= 2000),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (ends_on is null or starts_on is null or ends_on >= starts_on)
);
create unique index if not exists campaigns_utm_uidx on public.campaigns (lower(utm_campaign)) where utm_campaign is not null;
drop trigger if exists campaigns_touch on public.campaigns;
create trigger campaigns_touch before update on public.campaigns for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------------------------
-- 4. Lead fields for the CRM.
-- ---------------------------------------------------------------------------------------------
alter table public.leads
  add column if not exists source            text not null default 'web'
    check (source in ('web','telegram','whatsapp','instagram','facebook','phone','walk_in','referral','other')),
  add column if not exists campaign_id       uuid references public.campaigns (id) on delete set null,
  add column if not exists first_response_at timestamptz,
  add column if not exists last_contact_at   timestamptz,
  add column if not exists contact_attempts  int not null default 0,
  add column if not exists estimated_value   numeric(12, 2) check (estimated_value is null or estimated_value >= 0),
  add column if not exists sla_alerted_at    timestamptz;
create index if not exists leads_campaign_idx on public.leads (campaign_id);
create index if not exists leads_assigned_idx on public.leads (assigned_to, status);
create index if not exists leads_follow_up_idx on public.leads (next_follow_up) where next_follow_up is not null;
grant update (estimated_value, campaign_id) on public.leads to authenticated;

alter table public.lead_events add column if not exists meta jsonb not null default '{}'::jsonb;
alter table public.lead_events drop constraint if exists lead_events_kind_check;
alter table public.lead_events add constraint lead_events_kind_check
  check (kind in ('note', 'status', 'assignment', 'booking', 'call', 'appointment', 'system'));
-- Staff may add plain notes directly; every other event kind is written by the functions.
drop policy if exists events_staff_insert on public.lead_events;
create policy events_staff_insert on public.lead_events for insert to authenticated
  with check (kind = 'note' and author = auth.uid()
    and exists (select 1 from public.leads l where l.id = lead_id and private.staff_can_see(l.branch)));

-- ---------------------------------------------------------------------------------------------
-- 5. Appointments (reservations) with a capacity guard against double-booking.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.appointments (
  id         uuid primary key default gen_random_uuid(),
  lead_id    uuid not null references public.leads (id) on delete cascade,
  branch     text not null references public.clinics (branch),
  starts_at  timestamptz not null,
  ends_at    timestamptz not null,
  service    text,
  status     text not null default 'scheduled' check (status in ('scheduled','confirmed','completed','cancelled','no_show')),
  notes      text check (notes is null or char_length(notes) <= 2000),
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at and ends_at - starts_at <= interval '12 hours')
);
create index if not exists appointments_branch_time_idx on public.appointments (branch, starts_at);
create index if not exists appointments_lead_idx on public.appointments (lead_id);
drop trigger if exists appointments_touch on public.appointments;
create trigger appointments_touch before update on public.appointments for each row execute function public.touch_updated_at();

create or replace function private.appointments_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare cap int; peak int;
begin
  if new.status in ('cancelled', 'no_show', 'completed') then return new; end if;
  if tg_op = 'UPDATE' and new.starts_at = old.starts_at and new.ends_at = old.ends_at
     and new.branch = old.branch and old.status not in ('cancelled', 'no_show') then return new; end if;
  perform pg_advisory_xact_lock(hashtext('elite-appt-' || new.branch));
  select capacity into cap from public.clinics where branch = new.branch;
  -- Peak concurrency inside the new interval (concurrency only changes at start points).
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
drop trigger if exists appointments_guard on public.appointments;
create trigger appointments_guard before insert or update on public.appointments
  for each row execute function private.appointments_guard();

-- True when [starts, ends) falls inside one opening period on a non-closure day (clinic local time).
create or replace function private.within_hours(p_branch text, p_starts timestamptz, p_ends timestamptz) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.clinics c
    join public.clinic_hours h on h.branch = c.branch
     and h.weekday = extract(dow from (p_starts at time zone c.timezone))
    where c.branch = p_branch
      and (p_starts at time zone c.timezone)::date = (p_ends at time zone c.timezone - interval '1 second')::date
      and (p_starts at time zone c.timezone)::time >= h.opens
      and (p_ends   at time zone c.timezone)::time <= h.closes
      and (p_ends   at time zone c.timezone)::time > '00:00'
      and not exists (select 1 from public.clinic_closures x
                       where x.branch = c.branch and x.day = (p_starts at time zone c.timezone)::date));
$$;

-- ---------------------------------------------------------------------------------------------
-- 6. Auto-assignment (least-loaded coordinator of the branch) and campaign matching on new leads.
-- ---------------------------------------------------------------------------------------------
create or replace function private.leads_route() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.campaign_id is null and coalesce(new.attribution ->> 'utm_campaign', '') <> '' then
    select c.id into new.campaign_id from public.campaigns c
     where lower(c.utm_campaign) = lower(new.attribution ->> 'utm_campaign') limit 1;
  end if;
  if new.status = 'new' and new.assigned_to is null
     and (tg_op = 'INSERT' or old.status is distinct from 'new') then
    select s.user_id::text into new.assigned_to
      from public.staff s
     where s.active and s.role = 'coordinator'
       and (new.branch = 'unsure' or s.branch is null or s.branch = new.branch)
     order by (select count(*) from public.leads l
                where l.assigned_to = s.user_id::text and l.status in ('new', 'contacted', 'qualified')),
              s.created_at
     limit 1;
  end if;
  return new;
end $$;
drop trigger if exists leads_route on public.leads;
create trigger leads_route before insert or update of status, attribution on public.leads
  for each row execute function private.leads_route();

-- ---------------------------------------------------------------------------------------------
-- 7. CRM functions (the only way to change status / book / assign).
-- ---------------------------------------------------------------------------------------------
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

create or replace function public.crm_appointment_update(
  p_id uuid, p_action text, p_comment text,
  p_start timestamptz default null, p_minutes int default null,
  p_revenue numeric default null, p_currency text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; a public.appointments; v_new text; v_active int;
begin
  select * into me from public.staff where user_id = auth.uid() and active;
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
  select * into me from public.staff where user_id = auth.uid() and active;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  select * into t from public.staff where user_id = p_user and active;
  if not found then raise exception 'BAD_ASSIGNEE'; end if;
  if not (t.role = 'admin' or t.branch is null or t.branch = l.branch or l.branch = 'unsure') then raise exception 'BAD_ASSIGNEE'; end if;
  update public.leads set assigned_to = p_user::text where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, auth.uid(), coalesce(me.full_name, me.email), 'assignment', coalesce(t.full_name, t.email),
          jsonb_build_object('from', l.assigned_to, 'to', p_user));
end $$;

-- Names of colleagues (assignment lists, timeline) without opening the whole staff table.
create or replace function public.crm_staff_directory()
returns table (user_id uuid, full_name text, email text, role text, branch text, active boolean)
language sql stable security definer set search_path = '' as $$
  select s.user_id, s.full_name, case when private.is_admin() then s.email else null end, s.role, s.branch, s.active
    from public.staff s where private.is_staff() order by s.full_name nulls last;
$$;

create or replace function public.crm_password_changed() returns void
language sql security definer set search_path = '' as $$
  update public.staff set must_change_password = false where user_id = auth.uid();
$$;

create or replace function public.crm_availability(p_branch text, p_from date, p_days int default 7)
returns table (slot_start timestamptz, slot_end timestamptz, capacity int, booked int)
language sql stable security definer set search_path = '' as $$
  with c as (select * from public.clinics where branch = p_branch and private.staff_can_see(p_branch)),
  days as (select (p_from + g)::date as d from generate_series(0, least(greatest(coalesce(p_days, 7), 1), 42) - 1) g),
  slots as (
    select (ts at time zone c.timezone) as s, c.slot_minutes, c.capacity
      from c cross join days
      join public.clinic_hours h on h.branch = c.branch and h.weekday = extract(dow from days.d)
      cross join lateral generate_series(days.d + h.opens, days.d + h.closes - make_interval(mins => c.slot_minutes),
                                         make_interval(mins => c.slot_minutes)) ts
     where not exists (select 1 from public.clinic_closures x where x.branch = c.branch and x.day = days.d))
  select s.s, s.s + make_interval(mins => s.slot_minutes), s.capacity,
         (select count(*)::int from public.appointments a
           where a.branch = p_branch and a.status in ('scheduled', 'confirmed')
             and a.starts_at < s.s + make_interval(mins => s.slot_minutes) and a.ends_at > s.s)
    from slots s order by 1;
$$;

revoke all on function public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric),
                       public.crm_appointment_update(uuid, text, text, timestamptz, int, numeric, text),
                       public.crm_assign(uuid, uuid), public.crm_staff_directory(), public.crm_password_changed(),
                       public.crm_availability(text, date, int) from public, anon;
grant execute on function public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric),
                          public.crm_appointment_update(uuid, text, text, timestamptz, int, numeric, text),
                          public.crm_assign(uuid, uuid), public.crm_staff_directory(), public.crm_password_changed(),
                          public.crm_availability(text, date, int) to authenticated;
revoke all on function private.appointments_guard(), private.within_hours(text, timestamptz, timestamptz),
                       private.leads_route() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 8. Row-level security for the new tables.
-- ---------------------------------------------------------------------------------------------
alter table public.clinics enable row level security;
alter table public.clinic_hours enable row level security;
alter table public.clinic_closures enable row level security;
alter table public.campaigns enable row level security;
alter table public.appointments enable row level security;

grant select on public.clinics, public.clinic_hours, public.clinic_closures, public.campaigns, public.appointments to authenticated;
grant update (slot_minutes, capacity) on public.clinics to authenticated;
grant insert, update, delete on public.clinic_hours, public.clinic_closures to authenticated;
grant insert, update, delete on public.campaigns to authenticated;

create policy clinics_read on public.clinics for select to authenticated using (private.is_staff());
create policy clinics_admin on public.clinics for update to authenticated using (private.is_admin()) with check (private.is_admin());
create policy hours_read on public.clinic_hours for select to authenticated using (private.is_staff());
create policy hours_admin on public.clinic_hours for all to authenticated using (private.is_admin()) with check (private.is_admin());
create policy closures_read on public.clinic_closures for select to authenticated using (private.is_staff());
create policy closures_admin on public.clinic_closures for all to authenticated using (private.is_admin()) with check (private.is_admin());
create policy campaigns_read on public.campaigns for select to authenticated using (private.is_staff());
create policy campaigns_admin on public.campaigns for all to authenticated using (private.is_admin()) with check (private.is_admin());
create policy appointments_read on public.appointments for select to authenticated using (private.staff_can_see(branch));

-- ---------------------------------------------------------------------------------------------
-- 9. Reports.
-- ---------------------------------------------------------------------------------------------
create or replace view public.campaign_report with (security_invoker = true) as
  select c.id, c.name, c.channel, c.utm_campaign, c.branch, c.spend, c.currency, c.active, c.starts_on, c.ends_on,
         count(l.id) filter (where l.status <> 'partial')                           as leads,
         count(l.id) filter (where l.status in ('contacted', 'qualified', 'booked')) as contacted,
         count(l.id) filter (where l.status in ('qualified', 'booked'))              as qualified,
         count(l.id) filter (where l.status = 'booked')                              as booked,
         coalesce(sum(l.revenue) filter (where l.status = 'booked'), 0)              as revenue
    from public.campaigns c left join public.leads l on l.campaign_id = c.id
   group by c.id;
grant select on public.campaign_report to authenticated;

commit;
