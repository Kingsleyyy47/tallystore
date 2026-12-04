-- Read-only, country/service-specific delivery protection. No wallet writes,
-- global supplier disable, extra edge RPC, or continuously renewed cooldown.
BEGIN;
CREATE OR REPLACE FUNCTION public.get_sms_provider_routing_state(p_product_key text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 WITH base AS (SELECT public.get_sms_provider_delivery_state(p_product_key) AS data),
 outcomes AS (
   SELECT provider,product_key,delivered_at,
     CASE WHEN delivered_at IS NULL THEN COALESCE(cancelled_at,allocated_at+interval '45 minutes') END AS failed_at,
     row_number() OVER(PARTITION BY provider,product_key ORDER BY allocated_at DESC,activation_ref) AS position
   FROM public.sms_provider_delivery_receipts
   WHERE allocated_at>now()-interval '7 days' AND (p_product_key IS NULL OR product_key=p_product_key)
     AND (delivered_at IS NOT NULL OR cancelled_at>=allocated_at+interval '2 minutes'
       OR (cancelled_at IS NULL AND allocated_at<now()-interval '45 minutes'))
 ), quality AS (
   SELECT provider,product_key,count(*) AS sample_size,
     count(*) FILTER(WHERE delivered_at IS NOT NULL) AS delivered,
     count(*) FILTER(WHERE failed_at IS NOT NULL) AS failed,
     max(failed_at) AS last_failure,max(delivered_at) AS last_success
   FROM outcomes WHERE position<=12 GROUP BY provider,product_key
 ), guarded AS (
   SELECT *,CASE WHEN sample_size>=8 AND failed>=6 AND delivered*3<sample_size
      AND (last_success IS NULL OR last_failure>last_success)
     THEN last_failure+interval '30 minutes' END AS until_at FROM quality
 ), metrics AS (
   SELECT value FROM base,jsonb_array_elements(base.data->'metrics')
 ), combined AS (
   SELECT COALESCE(m.value,jsonb_build_object('provider',q.provider,'product_key',q.product_key,
       'accepted',q.sample_size,'delivered',q.delivered,'failed',q.failed,
       'mean_delivery_ms',60000,'no_stock',0,'declined',0,'unknown',0))
     ||jsonb_build_object('circuit_until',GREATEST(nullif(m.value->>'circuit_until','')::timestamptz,q.until_at),
       'delivery_cooldown_until',q.until_at) AS value
   FROM metrics m FULL JOIN guarded q ON m.value->>'provider'=q.provider AND m.value->>'product_key'=q.product_key
 )
 SELECT base.data||jsonb_build_object('metrics',COALESCE((SELECT jsonb_agg(value) FROM combined),'[]'::jsonb),
   'routing_strategy','cheapest_funded','international_provider','auto',
   'markup_by_country',jsonb_build_object('US',700,'CA',600,'default',500)) FROM base
$$;
REVOKE ALL ON FUNCTION public.get_sms_provider_routing_state(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_sms_provider_routing_state(text) TO service_role;
COMMIT;
