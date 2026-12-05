-- Elite+ CRM: import existing clinic leads from Excel / CSV.
-- The browser parses the sheet and maps columns; this function re-validates every row, skips phones
-- already in the CRM, inserts into one branch and records the import so it can be undone.

-- 1. Imported leads: own source, no website consent record (they come from the clinic's own files).
alter table public.leads drop constraint if exists leads_source_check;
alter table public.leads add constraint leads_source_check
  check (source in ('web','telegram','whatsapp','instagram','facebook','phone','walk_in','referral','import','other'));
alter table public.leads drop constraint if exists complete_lead_has_consent;
alter table public.leads add constraint complete_lead_has_consent
  check (is_partial or source = 'import' or (consent_given and consent_at is not null and consent_text is not null));

-- 2. Import log (one row per file).
create table if not exists public.lead_imports (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  created_by  uuid not null,
  by_name     text,
  branch      text not null check (branch in ('rehab', 'sheraton', 'turkey')),
  file_name   text check (file_name is null or char_length(file_name) <= 200),
  rows_total  int not null default 0,
  inserted    int not null default 0,
  duplicates  int not null default 0,
  invalid     int not null default 0,
  undone_at   timestamptz,
  undone_count int
);
alter table public.lead_imports enable row level security;
revoke all on public.lead_imports from anon, authenticated;
grant select on public.lead_imports to authenticated;
drop policy if exists lead_imports_read on public.lead_imports;
create policy lead_imports_read on public.lead_imports for select to authenticated
  using (private.staff_can_see(branch) and not private.is_doctor());
create index if not exists leads_import_batch_idx on public.leads ((answers #>> '{import,batch}')) where source = 'import';

-- 3. Import rows (≤ 1000 per call; the browser sends larger files in chunks under one batch id).
-- Row keys: name, phone, email, service, status, created (YYYY-MM-DD), notes, country, extra (object), n (sheet row).
create or replace function public.crm_import_leads(p_branch text, p_rows jsonb, p_file text default null,
                                                    p_batch uuid default null, p_offset int default 0)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me public.staff; v_batch uuid := coalesce(p_batch, gen_random_uuid());
  r jsonb; i int := 0; v_name text; v_phone text; v_email text; v_status text; v_created timestamptz;
  v_country text; v_notes text; v_id uuid; v_owner text; v_extra jsonb;
  n_ins int := 0; dup jsonb := '[]'; bad jsonb := '[]'; seen text[] := '{}';
begin
  select * into me from public.staff s where s.user_id = auth.uid() and s.active;
  if me.user_id is null or me.role = 'doctor' then raise exception 'FORBIDDEN'; end if;
  if p_branch is null or p_branch not in ('rehab', 'sheraton', 'turkey') then raise exception 'BAD_BRANCH'; end if;
  if me.role <> 'admin' and me.branch is distinct from p_branch then raise exception 'FORBIDDEN'; end if;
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

    -- Open leads go to the least-loaded coordinator of the branch (the route trigger only handles 'new').
    v_owner := null;
    if v_status in ('contacted', 'qualified') then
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
end $$;

-- 4. Undo an import: removes the batch's leads nobody has worked on yet (no calls, no appointments, no photos).
create or replace function public.crm_import_undo(p_batch uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare me public.staff; b public.lead_imports; n_del int; n_kept int;
begin
  select * into me from public.staff s where s.user_id = auth.uid() and s.active;
  select * into b from public.lead_imports where id = p_batch;
  if me.user_id is null or b.id is null or not (me.role = 'admin' or b.created_by = me.user_id) then raise exception 'FORBIDDEN'; end if;
  if b.undone_at is not null then raise exception 'ALREADY_UNDONE'; end if;
  with gone as (
    delete from public.leads l
     where l.source = 'import' and l.answers #>> '{import,batch}' = p_batch::text
       and l.contact_attempts = 0 and l.last_contact_at is null
       and not exists (select 1 from public.appointments a where a.lead_id = l.id)
       and not exists (select 1 from public.lead_photos p where p.lead_id = l.id)
       and not exists (select 1 from public.lead_events e where e.lead_id = l.id
                        and (e.kind not in ('system', 'note', 'assignment') or e.created_at > b.created_at + interval '15 minutes'))
    returning 1)
  select count(*) into n_del from gone;
  select count(*) into n_kept from public.leads l where l.source = 'import' and l.answers #>> '{import,batch}' = p_batch::text;
  update public.lead_imports set undone_at = now(), undone_count = n_del where id = p_batch;
  return jsonb_build_object('deleted', n_del, 'kept', n_kept);
end $$;

revoke all on function public.crm_import_leads(text, jsonb, text, uuid, int), public.crm_import_undo(uuid) from public, anon;
grant execute on function public.crm_import_leads(text, jsonb, text, uuid, int), public.crm_import_undo(uuid) to authenticated;
