import {recordAndRefundSmmDelivery} from '../supabase/functions/_shared/smm-verified-refund.ts';
const assert=(v:unknown)=>{if(!v)throw new Error('assertion failed')};
Deno.test('customer and cron refund helper pins supplier identity and persists evidence before using the canonical refund RPC',async()=>{
 const calls:any[]=[];const order={id:'owned-order',external_order_id:123,status:'processing',panel_response:{routing:{provider:'bulkfollows'}}};
 const admin={rpc:async(name:string,args:any)=>{calls.push({name,args});return {data:{success:true,refunded:name==='refund_smm_verified_delivery',refund_amount_ngn:100},error:null}}};
 const result=await recordAndRefundSmmDelivery(admin,order,{status:'Canceled',charge:'0',currency:'USD',remains:'10'});
 assert(calls.length===2);assert(calls[0].name==='apply_smm_status_observations');assert(calls[0].args.p_observations[0].provider==='bulkfollows');assert(calls[0].args.p_observations[0].external_order_id===123);assert(calls[1].name==='refund_smm_verified_delivery');assert(Object.keys(calls[1].args).join()==='p_order_id');assert(result.refunded);
});
Deno.test('failed evidence persistence never invokes a financial refund',async()=>{
 let calls=0,failed=false;
 try{await recordAndRefundSmmDelivery({rpc:async()=>{calls++;return {data:null,error:{code:'OFFLINE'}}}},{id:'order',external_order_id:123,status:'processing'},{status:'Canceled',charge:'0',currency:'USD'})}catch{failed=true}
 assert(failed&&calls===1);
});
