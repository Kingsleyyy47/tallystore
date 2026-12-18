import {createClient} from 'https://esm.sh/@supabase/supabase-js@2.119.0'
import {fragmentClient,applyFragmentRead,refundFragmentDecline} from '../_shared/fragment-delivery.ts'
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}})
Deno.serve(async req=>{
 if(req.method!=='POST')return json({success:false},405)
 const secret=Deno.env.get('PROVIDER_CATALOG_SYNC_SECRET')||''
 const supplied=req.headers.get('x-provider-catalog-secret')||''
 if(secret.length<32||supplied.length!==secret.length)return json({success:false},401)
 let difference=0;for(let i=0;i<secret.length;i++)difference|=secret.charCodeAt(i)^supplied.charCodeAt(i)
 if(difference)return json({success:false},401)
 const admin=createClient(Deno.env.get('SUPABASE_URL')||'',Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')||'',{auth:{persistSession:false}})
 const queue=await admin.rpc('claim_fragment_order_checks',{p_limit:3})
 if(queue.error)return json({success:false,error:'Queue unavailable'},503)
 let checked=0,failed=0
 for(const order of queue.data||[]){
  try{
   if(order._fragment_decline){await refundFragmentDecline(admin,order.id);checked++;continue}
   const client=fragmentClient()
   const raw=order.istar_order_id?await client.get('/orders/'+order.istar_order_id)
     :await client.post('/orders/'+(order.order_type==='stars'?'star':'premium'),{
       username:order.username,recipient_hash:order.recipient_hash,wallet_type:order.wallet_type,
       ...(order.order_type==='stars'?{quantity:order.quantity}:{months:order.months}),
     },order.id)
   await applyFragmentRead(admin,order,raw,order.istar_order_id?'poll':'create');checked++
  }catch{failed++}
 }
 return json({success:true,checked,failed})
})
