export async function recordAndRefundSmmDelivery(admin: any, order: any, status: any) {
  const saved = await admin.rpc('apply_smm_status_observations', {p_observations:[{
    id:order.id,external_order_id:order.external_order_id,
    provider:order.panel_response?.routing?.provider||'lordofpanels',expected_status:order.status,
    status:status.status,charge:status.charge??null,currency:status.currency??null,
    remains:status.remains??null,start_count:status.start_count??null,
  }]});
  if(saved.error || saved.data?.success!==true)throw new Error('SMM_REFUND_EVIDENCE_UNCONFIRMED');
  const result=await admin.rpc('refund_smm_verified_delivery',{p_order_id:order.id});
  if(result.error || result.data?.success!==true)throw new Error('SMM_REFUND_REVIEW_REQUIRED');
  return result.data;
}
