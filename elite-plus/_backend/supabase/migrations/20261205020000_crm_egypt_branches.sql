-- CRM branches = the two Egypt branches: Al Rehab ('rehab') and Masaken Sheraton ('sheraton').
-- Each branch holds its own data. Only admins see both. Coordinators and doctors must belong to exactly one branch.
-- Website requests for Türkiye ('turkey'), Egypt without a branch ('egypt') and 'unsure' are visible to admins only;
-- an admin moves them to a branch with crm_set_branch().

-- Branch values
alter table public.leads drop constraint if exists leads_branch_check;
alter table public.leads add constraint leads_branch_check check (branch in ('rehab', 'sheraton', 'turkey', 'egypt', 'unsure'));
alter table public.staff drop constraint if exists staff_branch_check;
alter table public.staff add constraint staff_branch_check check (branch is null or branch in ('rehab', 'sheraton'));
alter table public.staff drop constraint if exists staff_branch_required;
alter table public.staff add constraint staff_branch_required check (role = 'admin' or branch is not null);
alter table public.campaigns drop constraint if exists campaigns_branch_check;
alter table public.campaigns add constraint campaigns_branch_check check (branch is null or branch in ('rehab', 'sheraton'));

-- Clinics (calendar, hours, capacity): replace Türkiye/Egypt with the two Egypt branches. No appointments existed.
alter table public.clinics drop constraint if exists clinics_branch_check;
delete from public.clinics where branch in ('turkey', 'egypt');
alter table public.clinics add constraint clinics_branch_check check (branch in ('rehab', 'sheraton'));
insert into public.clinics (branch, name_en, name_ar, timezone) values
  ('rehab',    'Al Rehab branch, New Cairo',         'فرع الرحاب',         'Africa/Cairo'),
  ('sheraton', 'Masaken Sheraton branch, Heliopolis', 'فرع مساكن شيراتون', 'Africa/Cairo')
on conflict (branch) do nothing;
-- Defaults to confirm: Saturday–Thursday 09:00–18:00 (Friday closed).
insert into public.clinic_hours (branch, weekday, opens, closes)
select b, d::smallint, time '09:00', time '18:00' from unnest(array['rehab', 'sheraton']) b, unnest(array[0, 1, 2, 3, 4, 6]) d
on conflict do nothing;

-- Access: admin sees every branch; everyone else sees only their own branch (no shared queue).
create or replace function private.staff_can_see(target_branch text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.staff s
    where s.user_id = auth.uid() and s.active
      and (s.role = 'admin' or (s.branch is not null and s.branch = target_branch)));
$$;

-- Auto-assignment only inside the request's own branch (Türkiye / unsure requests wait for the admin).
create or replace function private.leads_route() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.campaign_id is null and coalesce(new.attribution ->> 'utm_campaign', '') <> '' then
    select c.id into new.campaign_id from public.campaigns c
     where lower(c.utm_campaign) = lower(new.attribution ->> 'utm_campaign') limit 1;
  end if;
  if new.status = 'new' and new.assigned_to is null and new.branch in ('rehab', 'sheraton')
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
drop trigger if exists leads_route on public.leads;
create trigger leads_route before insert or update of status, attribution, branch on public.leads
  for each row execute function private.leads_route();

-- Booking / assignment rules follow the two branches.
do $$
declare d text;
begin
  select pg_get_functiondef('public.crm_log_contact(uuid, text, text, timestamptz, timestamptz, int, text, text, numeric)'::regprocedure) into d;
  if position('v_branch := case when l.branch = ''unsure'' and p_branch in (''turkey'', ''egypt'') then p_branch else l.branch end;' in d) = 0
     or position('if v_branch not in (''turkey'', ''egypt'') then raise exception ''BRANCH_REQUIRED''; end if;' in d) = 0 then
    raise exception 'crm_log_contact: expected lines not found';
  end if;
  d := replace(d, 'v_branch := case when l.branch = ''unsure'' and p_branch in (''turkey'', ''egypt'') then p_branch else l.branch end;',
                  'v_branch := case when l.branch not in (''rehab'', ''sheraton'') and p_branch in (''rehab'', ''sheraton'') then p_branch else l.branch end;');
  d := replace(d, 'if v_branch not in (''turkey'', ''egypt'') then raise exception ''BRANCH_REQUIRED''; end if;',
                  'if v_branch not in (''rehab'', ''sheraton'') then raise exception ''BRANCH_REQUIRED''; end if;');
  execute d;

  select pg_get_functiondef('public.crm_assign(uuid, uuid)'::regprocedure) into d;
  if position('if not (t.role = ''admin'' or t.branch is null or t.branch = l.branch or l.branch = ''unsure'') then' in d) = 0 then
    raise exception 'crm_assign: expected line not found';
  end if;
  execute replace(d, 'if not (t.role = ''admin'' or t.branch is null or t.branch = l.branch or l.branch = ''unsure'') then',
                     'if not (t.role = ''admin'' or t.branch = l.branch) then');
end $$;

-- Admin moves a request to a branch (e.g. Türkiye / unsure → Rehab). The branch's least-loaded coordinator takes it.
create or replace function public.crm_set_branch(p_lead uuid, p_branch text, p_comment text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads; v_owner uuid;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role = 'admin';
  if not found then raise exception 'FORBIDDEN'; end if;
  if p_branch not in ('rehab', 'sheraton') then raise exception 'BRANCH_REQUIRED'; end if;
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
revoke all on function public.crm_set_branch(uuid, text, text) from public, anon;
grant execute on function public.crm_set_branch(uuid, text, text) to authenticated;
