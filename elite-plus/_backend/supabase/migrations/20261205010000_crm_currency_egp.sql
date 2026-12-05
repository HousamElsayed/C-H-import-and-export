-- CRM money is recorded in Egyptian pounds by default (campaign spend, revenue when a treatment is completed).
alter table public.campaigns alter column currency set default 'EGP';
-- crm_appointment_update: default revenue currency EUR → EGP (rest of the function unchanged).
do $$
declare d text;
begin
  select pg_get_functiondef('public.crm_appointment_update(uuid, text, text, timestamptz, int, numeric, text)'::regprocedure) into d;
  execute replace(d, 'revenue_currency, ''EUR'')', 'revenue_currency, ''EGP'')');
end $$;
