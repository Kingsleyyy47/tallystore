import {maintainSmmStatuses} from '../supabase/functions/_shared/smm-status-maintenance.ts';
const assert=(v:unknown)=>{if(!v)throw new Error('assertion failed')};
Deno.test('delivery refresh batches pinned supplier status reads and sends one observation RPC and the canonical refund queue',async()=>{
 const original=globalThis.fetch;const before=Deno.env.get('LORDOFPANELS_API_KEY');Deno.env.set('LORDOFPANELS_API_KEY','synthetic-lord');
 const requests:string[]=[],observations:any[]=[];
 globalThis.fetch=async(_input,init)=>{const body=new URLSearchParams(String(init?.body));requests.push(body.get('action')||'');assert(body.get('action')==='status');return Response.json({'123':{status:'Completed',remains:'0',charge:'1',currency:'USD'},'456':{status:'Canceled',charge:'0',currency:'USD'}})};
 const admin={rpc:async(name:string,args:any)=>{if(name==='get_smm_status_refresh_targets')return {data:[{id:'one',external_order_id:123,status:'processing',panel_response:{}},{id:'two',external_order_id:456,status:'pending',panel_response:{routing:{provider:'lordofpanels'}}}],error:null};if(name==='auto_refund_verified_orders'){assert(Array.isArray(args.p_sms_order_ids)&&args.p_sms_order_ids.length===0);return {data:{success:true,refunds_issued:1,refund_amount_ngn:100,review_count:0},error:null}}assert(name==='apply_smm_status_observations');observations.push(...args.p_observations);return {data:{success:true,updated:2,refund_review_orders:1},error:null}}};
 try{const r=await maintainSmmStatuses(admin);assert(r.confirmed===2);assert(r.refunds_issued===1&&r.paid_calls===0);assert(requests.length===1);assert(observations[0].status==='Completed');assert(observations[1].status==='Canceled');assert(observations.every(row=>row.provider==='lordofpanels'));}
 finally{globalThis.fetch=original;if(before===undefined)Deno.env.delete('LORDOFPANELS_API_KEY');else Deno.env.set('LORDOFPANELS_API_KEY',before);}
});
