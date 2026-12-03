-- Existing private scheduler token, read from Vault only at invocation time.
SELECT cron.schedule('tallystore-smm-delivery-status','*/15 * * * *',$job$
  SELECT net.http_post(
    url:='https://ktmlojvchkmzcdbjdyjx.supabase.co/functions/v1/smm-status-maintenance',
    headers:=jsonb_build_object('Content-Type','application/json','x-provider-catalog-secret',
      (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='tallystore_provider_catalog_sync')),
    body:='{}'::jsonb,timeout_milliseconds:=55000);
$job$);
