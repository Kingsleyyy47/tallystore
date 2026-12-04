import { routedSmmStatuses } from './smm-provider-router.ts';

// Reconcile delivery and refund only verified, funded, unprotected obligations.
// No paid supplier action is sent. The database owns refund proof and replay.
export async function maintainSmmStatuses(admin: any) {
  const refunds = async () => {
    const result=await admin.rpc('auto_refund_verified_orders',{p_sms_order_ids:[],p_smm_order_ids:null});
    if(result.error||result.data?.success!==true)throw new Error('SMM_REFUND_RECOVERY_UNAVAILABLE');
    const data=result.data;
    return {refunds_issued:data.refunds_issued,refund_amount_ngn:data.refund_amount_ngn,refund_review_count:data.review_count};
  };
  const saved = await admin.rpc('get_smm_status_refresh_targets');
  if (saved.error) throw new Error('SMM_STATUS_READ_UNAVAILABLE');
  const orders = (saved.data || []).map((order: any) => ({...order,
    panel_response:{...order.panel_response,routing:order.panel_response?.routing||{provider:'lordofpanels'}}}));
  if (!orders.length) return {success:true,checked:0,confirmed:0,updated:0,...await refunds(),paid_calls:0};
  const statuses = await routedSmmStatuses(orders);
  const observations = orders.flatMap((order: any) => {
    const result = statuses[order.id];
    if (!result) return [];
    return [{id:order.id,external_order_id:order.external_order_id,
      provider:order.panel_response.routing.provider,expected_status:order.status,
      status:result.status,charge:result.charge??null,currency:result.currency??null,
      remains:result.remains??null,start_count:result.start_count??null}];
  });
  if (!observations.length) return {success:true,checked:orders.length,confirmed:0,updated:0,...await refunds(),paid_calls:0};
  const applied = await admin.rpc('apply_smm_status_observations',{p_observations:observations});
  if (applied.error || applied.data?.success !== true) throw new Error('SMM_STATUS_SAVE_UNCONFIRMED');
  return {success:true,checked:orders.length,confirmed:observations.length,...applied.data,...await refunds(),paid_calls:0};
}
