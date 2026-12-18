import {createClient} from 'https://esm.sh/@supabase/supabase-js@2.119.0'
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}})
export async function verifyFragmentSignature(raw:Uint8Array,signature:string,secret:string){
 if(secret.length<8||secret.length>64||!/^[a-f0-9]{64}$/.test(signature))return false
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify'])
 return crypto.subtle.verify('HMAC',key,Uint8Array.from(signature.match(/../g)!,x=>parseInt(x,16)),new Uint8Array(raw))
}
Deno.serve(async req=>{
 if(req.method!=='POST')return json({success:false},405)
 if(new URL(req.url).search)return json({success:false},400)
 const secret=Deno.env.get('FRAGMENT_WEBHOOK_SECRET')||Deno.env.get('ISTAR_WEBHOOK_SECRET')||''
 if(secret.length<8||secret.length>64)return json({success:false},503)
 const declared=req.headers.get('content-length')
 if(declared&&(!/^[0-9]+$/.test(declared)||Number(declared)>65536))return json({success:false},413)
 const reader=req.body?.getReader();if(!reader)return json({success:false},400)
 let timer:ReturnType<typeof setTimeout>|undefined
 let persisting=false
 try{
  const raw=await Promise.race([(async()=>{
   const chunks:Uint8Array[]=[];let size=0
   for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>65536)throw new Error('TOO_LARGE');chunks.push(part.value)}
   const all=new Uint8Array(size);let offset=0;for(const chunk of chunks){all.set(chunk,offset);offset+=chunk.length}return all
  })(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{void reader.cancel().catch(()=>{});reject(new Error('TIMEOUT'))},1500)})])
  clearTimeout(timer)
  if(!await verifyFragmentSignature(raw,req.headers.get('x-istar-signature')||'',secret))return json({success:false},401)
  const event=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))
  const id=event?.order?.id
  if(!['order.completed','order.failed'].includes(event?.event_type)||typeof id!=='string'&&!(Number.isSafeInteger(id)&&id>0)
    ||!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(String(id)))return json({success:false},400)
  const headerEvent=req.headers.get('x-istar-event');if(headerEvent&&headerEvent!==event.event_type)return json({success:false},400)
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',raw)),b=>b.toString(16).padStart(2,'0')).join('')
  persisting=true
  const admin=createClient(Deno.env.get('SUPABASE_URL')||'',Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')||'',{auth:{persistSession:false}})
  const query=admin.rpc('notify_fragment_order',{p_hash:hash,p_delivery_id:req.headers.get('x-istar-delivery'),p_provider_order_id:String(id),p_event_type:event.event_type})
  const result=await query.abortSignal(AbortSignal.timeout(2500))
  if(result.error||result.data?.success!==true)return json({success:false},503)
  return json({accepted:true},202)
 }catch(error){return json({success:false},error instanceof Error&&error.message==='TOO_LARGE'?413:error instanceof Error&&error.message==='TIMEOUT'?408:persisting?503:400)}
 finally{clearTimeout(timer);void reader.cancel().catch(()=>{})}
})
