-- Elite+ CRM: Egypt launch.
-- 1. Staff add clients by hand (WhatsApp, phone, walk-in, Instagram, referral) until the channels are connected.
-- 2. Staff report problems from inside the CRM (stored here, sent to the admin Telegram group by crm-daily).

-- Website leads carry a consent record; leads that staff enter or import come from the clinic's own conversations.
alter table public.leads drop constraint if exists complete_lead_has_consent;
alter table public.leads add constraint complete_lead_has_consent
  check (is_partial or source <> 'web' or (consent_given and consent_at is not null and consent_text is not null));

create or replace function public.crm_create_lead(p_name text, p_phone text, p_source text, p_service text default null,
  p_branch text default null, p_notes text default null, p_lang text default 'ar', p_country text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; v_name text; v_phone text; v_branch text; v_country text; v_id uuid; v_dup public.leads; v_notes text;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  v_name := left(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'), 120);
  if char_length(v_name) < 2 then raise exception 'BAD_NAME'; end if;
  v_phone := regexp_replace(coalesce(p_phone, ''), '[\s\-().]', '', 'g');
  if v_phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'BAD_PHONE'; end if;
  if p_source is null or p_source not in ('phone', 'walk_in') then  -- Meta channels (WhatsApp, Instagram, Facebook) come through their integration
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
end $$;
revoke all on function public.crm_create_lead(text, text, text, text, text, text, text, text) from public, anon;
grant execute on function public.crm_create_lead(text, text, text, text, text, text, text, text) to authenticated;

-- Problem reports from staff (written by the crm-daily function with the service role).
create table if not exists public.crm_feedback (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  author      uuid not null,
  author_name text,
  role        text,
  page        text check (page is null or char_length(page) <= 60),
  body        text not null check (char_length(body) between 3 and 2000),
  done_at     timestamptz
);
alter table public.crm_feedback enable row level security;
revoke all on public.crm_feedback from anon, authenticated;
grant select, update (done_at) on public.crm_feedback to authenticated;
drop policy if exists feedback_admin_read on public.crm_feedback;
create policy feedback_admin_read on public.crm_feedback for select to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.active and s.role = 'admin'));
drop policy if exists feedback_admin_update on public.crm_feedback;
create policy feedback_admin_update on public.crm_feedback for update to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.active and s.role = 'admin'));

-- Clinics that are not live yet (Türkiye until its launch): hidden in the CRM, left out of the daily schedule.
alter table public.clinics add column if not exists active boolean not null default true;
comment on column public.clinics.active is 'false = clinic not live yet: hidden in the CRM and left out of the daily Telegram schedule';
update public.clinics set active = false where branch = 'turkey';
