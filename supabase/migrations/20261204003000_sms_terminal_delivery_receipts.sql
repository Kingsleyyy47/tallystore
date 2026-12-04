-- Repair missing historical telemetry from the authoritative terminal order.
-- Customer cancellation previously did not update the delivery receipt. Keep
-- its original time so a quick cancellation cannot become a delivery failure.
BEGIN;
UPDATE public.sms_provider_delivery_receipts r
SET delivered_at=COALESCE(o.completed_at,o.updated_at)
FROM public.sms_orders o
WHERE o.provider_request_id=r.activation_ref AND o.service_id=r.product_key
 AND split_part(o.provider_request_id,':',2)=r.provider AND o.order_type='otp'
 AND o.status='completed' AND o.refunded_at IS NULL AND r.delivered_at IS NULL
 AND jsonb_array_length(CASE WHEN jsonb_typeof(o.messages)='array' THEN o.messages ELSE '[]'::jsonb END)>0
 AND COALESCE(o.completed_at,o.updated_at)>=r.allocated_at;
UPDATE public.sms_provider_delivery_receipts r
SET cancelled_at=COALESCE(o.cancelled_at,o.refunded_at)
FROM public.sms_orders o
WHERE o.provider_request_id=r.activation_ref AND o.service_id=r.product_key
 AND split_part(o.provider_request_id,':',2)=r.provider AND o.order_type='otp'
 AND o.status='cancelled' AND o.refunded_at IS NOT NULL
 AND r.cancelled_at IS NULL AND r.delivered_at IS NULL
 AND COALESCE(o.messages,'[]'::jsonb)='[]'::jsonb
 AND COALESCE(o.cancelled_at,o.refunded_at)>=r.allocated_at;
COMMIT;
