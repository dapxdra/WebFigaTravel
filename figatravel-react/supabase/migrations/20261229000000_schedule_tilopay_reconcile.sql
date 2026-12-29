-- Schedules the Tilopay reconcile job: every 30 minutes pg_cron calls the
-- verify-tilopay-payment Edge Function with { action: 'reconcile' }, which
-- re-checks reservations still 'pending' against Tilopay. This catches
-- payments the bank approves later (3DS / issuer review) or customers who
-- never came back to /pago/respuesta.
--
-- Requires three Vault secrets, created ONCE by hand in the SQL editor (never
-- commit their values):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
--   select vault.create_secret('<anon key>', 'anon_key');
--   select vault.create_secret('<same value as TILOPAY_RECONCILE_SECRET>', 'tilopay_reconcile_secret');
-- and the Edge Function secret: supabase secrets set TILOPAY_RECONCILE_SECRET=...
begin;

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- cron.schedule with an existing job name replaces it, so re-running this is safe.
select cron.schedule(
  'reconcile-tilopay-payments',
  '*/30 * * * *',
  $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
      || '/functions/v1/verify-tilopay-payment',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'anon_key'),
      'x-reconcile-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'tilopay_reconcile_secret')
    ),
    body := jsonb_build_object('action', 'reconcile'),
    timeout_milliseconds := 120000
  );
  $job$
);

commit;
