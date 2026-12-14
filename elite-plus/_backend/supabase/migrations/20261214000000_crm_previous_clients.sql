-- Elite+ CRM: "Previous clients" (status 'cold'): old leads imported from Excel and leads past their 90-day window.
-- Only accounts with can_see_previous (the clinic admin info@ and Dr. Ahmed) see them; they pick leads and assign them
-- to a sales person, where they appear as new leads with a fresh 90-day window.

alter table public.staff add column if not exists can_see_previous boolean not null default false;
update public.staff set can_see_previous = true where email = 'info@eliteplusclinic.com' or can_schedule;

create or replace function private.can_see_previous() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.staff s where s.user_id = auth.uid() and s.active and s.can_see_previous);
$$;
revoke all on function private.can_see_previous() from public, anon;
grant execute on function private.can_see_previous() to authenticated;

drop policy if exists leads_staff_select on public.leads;
create policy leads_staff_select on public.leads for select to authenticated
  using (private.staff_can_see(branch) and (status <> 'cold' or private.can_see_previous()));
drop policy if exists leads_staff_update on public.leads;
create policy leads_staff_update on public.leads for update to authenticated
  using (private.staff_can_see(branch) and not private.is_doctor() and (status <> 'cold' or private.can_see_previous()))
  with check (private.staff_can_see(branch) and not private.is_doctor());
drop policy if exists events_staff_select on public.lead_events;
create policy events_staff_select on public.lead_events for select to authenticated
  using (exists (select 1 from public.leads l where l.id = lead_events.lead_id and private.staff_can_see(l.branch)
                 and (l.status <> 'cold' or private.can_see_previous())));

-- Assign previous clients to a sales person: they become new leads in that person's list (new 90-day window).
create or replace function public.crm_previous_assign(p_leads uuid[], p_user uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare me public.staff; t public.staff; n int;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_see_previous;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into t from public.staff where user_id = p_user and active and role <> 'doctor';
  if not found then raise exception 'BAD_ASSIGNEE'; end if;
  if p_leads is null or cardinality(p_leads) = 0 or cardinality(p_leads) > 2000 then raise exception 'NOTHING_SELECTED'; end if;
  with moved as (
    update public.leads l set status = 'new', window_start = now(), cold_at = null, assigned_to = p_user::text,
           lost_reason = null, next_follow_up = null, contact_attempts = 0, first_response_at = null, sla_alerted_at = now()
     where l.id = any(p_leads) and l.status = 'cold' and private.staff_can_see(l.branch)
       and (t.role = 'admin' or t.branch = private.branch_group(l.branch) or t.branch = l.branch)
    returning l.id)
  , ev as (
    insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
    select id, me.user_id, coalesce(me.full_name, me.email), 'assignment', coalesce(t.full_name, t.email),
           jsonb_build_object('action', 'assign_previous', 'to', p_user) from moved
    returning 1)
  select count(*) into n from ev;
  return n;
end $$;
revoke all on function public.crm_previous_assign(uuid[], uuid) from public, anon;
grant execute on function public.crm_previous_assign(uuid[], uuid) to authenticated;

-- Reactivating one previous client is also limited to these accounts.
do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_lead_reactivate(uuid)'::regprocedure);
  if position($a$and active and role <> 'doctor';$a$ in d) = 0 then raise exception 'pattern missing'; end if;
  execute replace(d, $a$and active and role <> 'doctor';$a$, $a$and active and role <> 'doctor' and can_see_previous;$a$);
end $$;

-- Import: p_previous = true files the rows under Previous clients (unassigned), for accounts that may see them.
do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_import_leads(text,jsonb,text,uuid,int)'::regprocedure);
  d := replace(d, $a$p_offset integer DEFAULT 0)$a$, $a$p_offset integer DEFAULT 0, p_previous boolean DEFAULT false)$a$);
  d := replace(d, $a$  if jsonb_typeof(p_rows) <> 'array'$a$, $a$  if p_previous and not me.can_see_previous then raise exception 'FORBIDDEN'; end if;
  if jsonb_typeof(p_rows) <> 'array'$a$);
  d := replace(d, $a$    v_owner := null;
    if v_status in ('contacted', 'qualified') then$a$, $a$    v_owner := null;
    if p_previous then v_status := 'cold';
    elsif v_status in ('contacted', 'qualified') then$a$);
  d := replace(d, $a$returning id into v_id;$a$, $a$returning id into v_id;
    if p_previous then update public.leads set cold_at = now() where id = v_id; end if;$a$);
  if position('p_previous boolean' in d) = 0 or position($a$v_status := 'cold'$a$ in d) = 0 or position('cold_at = now() where id = v_id' in d) = 0 then
    raise exception 'import patch failed';
  end if;
  drop function public.crm_import_leads(text, jsonb, text, uuid, int);
  execute d;
end $$;
revoke all on function public.crm_import_leads(text, jsonb, text, uuid, int, boolean) from public, anon;
grant execute on function public.crm_import_leads(text, jsonb, text, uuid, int, boolean) to authenticated;

drop function if exists public.crm_staff_directory();
create function public.crm_staff_directory()
returns table (user_id uuid, full_name text, email text, role text, branch text, active boolean, can_schedule boolean, email_verified boolean, can_see_previous boolean)
language sql stable security definer set search_path = '' as $$
  select s.user_id, s.full_name, case when private.is_admin() then s.email else null end, s.role, s.branch, s.active,
         s.can_schedule, s.personal_email_at is not null, s.can_see_previous
    from public.staff s where private.is_staff() order by s.full_name nulls last;
$$;
revoke all on function public.crm_staff_directory() from public, anon;
grant execute on function public.crm_staff_directory() to authenticated;
