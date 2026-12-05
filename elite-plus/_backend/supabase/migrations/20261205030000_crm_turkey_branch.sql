-- Member branches: فرع الرحاب ('rehab'), فرع مساكن شيراتون ('sheraton'), عيادة تركيا ('turkey').
-- Requests for Rehab / Sheraton / Türkiye go to that branch's logins (Türkiye has none yet → admin only);
-- 'unsure' and legacy 'egypt' (Egypt without a branch) stay admin-only. Admins see everything.
alter table public.staff drop constraint if exists staff_branch_check;
alter table public.staff add constraint staff_branch_check check (branch is null or branch in ('rehab', 'sheraton', 'turkey'));
alter table public.campaigns drop constraint if exists campaigns_branch_check;
alter table public.campaigns add constraint campaigns_branch_check check (branch is null or branch in ('rehab', 'sheraton', 'turkey'));
alter table public.clinics drop constraint if exists clinics_branch_check;
alter table public.clinics add constraint clinics_branch_check check (branch in ('rehab', 'sheraton', 'turkey'));
insert into public.clinics (branch, name_en, name_ar, timezone) values ('turkey', 'Türkiye clinic, Istanbul', 'عيادة تركيا', 'Europe/Istanbul')
on conflict (branch) do nothing;
-- Defaults to confirm: Monday–Saturday 09:00–18:00.
insert into public.clinic_hours (branch, weekday, opens, closes)
select 'turkey', d::smallint, time '09:00', time '18:00' from generate_series(1, 6) d on conflict do nothing;

create or replace function private.leads_route() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.campaign_id is null and coalesce(new.attribution ->> 'utm_campaign', '') <> '' then
    select c.id into new.campaign_id from public.campaigns c
     where lower(c.utm_campaign) = lower(new.attribution ->> 'utm_campaign') limit 1;
  end if;
  if new.status = 'new' and new.assigned_to is null and new.branch in ('rehab', 'sheraton', 'turkey')
     and (tg_op = 'INSERT' or old.status is distinct from 'new' or old.branch is distinct from new.branch) then
    select s.user_id::text into new.assigned_to
      from public.staff s
     where s.active and s.role = 'coordinator' and s.branch = new.branch
     order by (select count(*) from public.leads l
                where l.assigned_to = s.user_id::text and l.status in ('new', 'contacted', 'qualified')),
              s.created_at
     limit 1;
  end if;
  return new;
end $$;

do $$
declare d text;
begin
  select pg_get_functiondef('public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric)'::regprocedure) into d;
  if position('l.branch not in (''rehab'', ''sheraton'') and p_branch in (''rehab'', ''sheraton'')' in d) = 0
     or position('if v_branch not in (''rehab'', ''sheraton'') then raise exception ''BRANCH_REQUIRED''' in d) = 0 then
    raise exception 'crm_log_contact: expected lines not found';
  end if;
  d := replace(d, 'l.branch not in (''rehab'', ''sheraton'') and p_branch in (''rehab'', ''sheraton'')',
                  'l.branch not in (''rehab'', ''sheraton'', ''turkey'') and p_branch in (''rehab'', ''sheraton'', ''turkey'')');
  d := replace(d, 'if v_branch not in (''rehab'', ''sheraton'') then raise exception ''BRANCH_REQUIRED''',
                  'if v_branch not in (''rehab'', ''sheraton'', ''turkey'') then raise exception ''BRANCH_REQUIRED''');
  execute d;
  select pg_get_functiondef('public.crm_set_branch(uuid, text, text)'::regprocedure) into d;
  if position('if p_branch not in (''rehab'', ''sheraton'') then' in d) = 0 then raise exception 'crm_set_branch: expected line not found'; end if;
  execute replace(d, 'if p_branch not in (''rehab'', ''sheraton'') then', 'if p_branch not in (''rehab'', ''sheraton'', ''turkey'') then');
end $$;

-- Display order for lists and the daily schedule: Rehab, Sheraton, Türkiye.
alter table public.clinics add column if not exists sort_order smallint not null default 9;
update public.clinics set sort_order = case branch when 'rehab' then 1 when 'sheraton' then 2 when 'turkey' then 3 else 9 end;
