-- Meta Lead Ads (Facebook + Instagram instant forms) → CRM leads, through the meta-leads edge function.
-- Every webhook delivery is logged once per Meta lead id, so retries never create duplicates and nothing is lost:
-- status received → done (lead created) | repeat (phone already in the CRM: a timeline note was added) | error.
-- Only the service role (the edge function) touches this table.
create table if not exists public.meta_leadgen (
  leadgen_id  text primary key check (leadgen_id ~ '^[0-9]{5,30}$'),
  received_at timestamptz not null default now(),
  page_id     text,
  form_id     text,
  ad_id       text,
  platform    text,
  lead_id     uuid references public.leads(id) on delete set null,
  status      text not null default 'received' check (status in ('received', 'done', 'repeat', 'error')),
  error       text check (error is null or char_length(error) <= 500),
  attempts    int not null default 0
);
alter table public.meta_leadgen enable row level security;
revoke all on public.meta_leadgen from anon, authenticated;

-- Admins can see the delivery log (Settings → Meta) — read only.
create policy meta_leadgen_admin_read on public.meta_leadgen for select to authenticated using (private.is_admin());
grant select on public.meta_leadgen to authenticated;
