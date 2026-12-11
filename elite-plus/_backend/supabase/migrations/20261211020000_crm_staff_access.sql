-- Elite+ CRM: per-person access for the Egypt launch.
-- 1. can_schedule: only these accounts may publish / change / delete the doctor's schedule (Dr. Ahmed), whatever their role.
-- 2. personal_email_at: when the person proved they own their login email (one-time sign-in link sent to it).
--    New accounts start with a temporary login; on first use they change their password, enter their personal
--    email (crm-admin action set_my_email) and open the link the CRM emails them — only then does the CRM unlock.

alter table public.staff add column if not exists can_schedule boolean not null default false;
alter table public.staff add column if not exists personal_email_at timestamptz;
-- The existing admin (info@eliteplusclinic.com) is a real, confirmed mailbox.
update public.staff set personal_email_at = coalesce(personal_email_at, now()) where role = 'admin' and email = 'info@eliteplusclinic.com';

-- Proof of email ownership: the current session was opened with the one-time link (amr method "otp")
-- and the account's email is the one on record.
create or replace function public.crm_email_verified() returns boolean
language plpgsql security definer set search_path = '' as $$
declare by_link boolean;
begin
  select exists (select 1 from jsonb_array_elements(coalesce(auth.jwt() -> 'amr', '[]'::jsonb)) a where a ->> 'method' in ('otp', 'magiclink'))
    into by_link;
  if not by_link then return false; end if;
  update public.staff s set personal_email_at = now()
   where s.user_id = auth.uid() and s.active and lower(s.email) = lower(auth.jwt() ->> 'email');
  return found;
end $$;
revoke all on function public.crm_email_verified() from public, anon;
grant execute on function public.crm_email_verified() to authenticated;

drop function if exists public.crm_staff_directory();
create function public.crm_staff_directory()
returns table (user_id uuid, full_name text, email text, role text, branch text, active boolean, can_schedule boolean, email_verified boolean)
language sql stable security definer set search_path = '' as $$
  select s.user_id, s.full_name, case when private.is_admin() then s.email else null end, s.role, s.branch, s.active,
         s.can_schedule, s.personal_email_at is not null
    from public.staff s where private.is_staff() order by s.full_name nulls last;
$$;
revoke all on function public.crm_staff_directory() from public, anon;
grant execute on function public.crm_staff_directory() to authenticated;

-- Schedule changes: only accounts with can_schedule.
do $$ declare f text; d text; begin
  foreach f in array array['public.crm_block_save(uuid,text,text,date,time,time,int,int,text)', 'public.crm_block_delete(uuid)', 'public.crm_blocks_copy_week(text,date,date)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position($a$and active and role in ('admin', 'doctor');$a$ in d) = 0 then raise exception 'pattern missing in %', f; end if;
    execute replace(d, $a$and active and role in ('admin', 'doctor');$a$, $a$and active and can_schedule;$a$);
  end loop;
end $$;
