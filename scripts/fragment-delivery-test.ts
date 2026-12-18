import {normalizeFragmentOrder,verifyFragmentCheckout} from '../supabase/functions/_shared/fragment-delivery.ts'
import {IStarProvider,FragmentDefinitiveDecline} from '../supabase/functions/_shared/istar-provider.ts'
const assert=(x:unknown)=>{if(!x)throw new Error('assertion failed')}
const reject=async(task:()=>unknown)=>{let failed=false;try{await task()}catch{failed=true}assert(failed)}
const expected={order_type:'stars',username:'alexdev',quantity:50,wallet_type:'USDT',recipient_hash:'opaque+/=hash'}
Deno.test('Fragment current GET payload and documented create shapes preserve recipient, wallet and identity',()=>{
 const receipt={id:'550e8400-e29b-41d4-a716-446655440000',order_type:'star',status:'completed',amount:1.5,payload:{
  username:'alexdev',quantity:50,wallet_type:'USDT',recipient:'opaque+/=hash',
 }}
 const result=normalizeFragmentOrder(receipt,expected)
 assert(result.status==='completed'&&result.order_id===receipt.id)
 const accepted=normalizeFragmentOrder({order_id:receipt.id,status:'pending',amount:1.5,username:'alexdev',quantity:50},expected,false)
 assert(accepted.wallet_type==='USDT'&&accepted.status==='pending')
 for(const change of [{username:'another'},{quantity:51},{wallet_type:'TON'},{recipient:'other'}]){
  let failed=false;try{normalizeFragmentOrder({...receipt,payload:{...receipt.payload,...change}},expected)}catch{failed=true}assert(failed)
 }
 let failed=false;try{normalizeFragmentOrder(receipt,{...expected,providerOrderId:'different'})}catch{failed=true}assert(failed)
})
Deno.test('Fragment failure only carries a verified full supplier return with consistent transaction identity',()=>{
 const receipt={id:'1',status:'failed',amount:'1.50',payload:{username:'alexdev',quantity:50,wallet_type:'USDT'},error:{refunded:true,refund_amount:1.5,refund_transaction_id:17}}
 assert(normalizeFragmentOrder(receipt,expected).refunded)
 assert(!normalizeFragmentOrder({...receipt,error:{...receipt.error,refund_amount:1}},expected).refunded)
 assert(!normalizeFragmentOrder({...receipt,refunded:false},expected).refunded)
 assert(!normalizeFragmentOrder({...receipt,refund_transaction_id:18},expected).refunded)
})
Deno.test('Fragment preflight uses only authenticated reads and rejects stale recipients and unfunded currency',async()=>{
 const original=globalThis.fetch,keys=['FRAGMENTAPI_API_KEY','ISTAR_API_KEY','FRAGMENTAPI_BASE_URL','ISTAR_BASE_URL']
 const saved=keys.map(k=>Deno.env.get(k));keys.forEach(k=>Deno.env.delete(k));Deno.env.set('FRAGMENTAPI_API_KEY','synthetic-private-key')
 let balance=5,recipient='opaque+/=hash',paid=0
 globalThis.fetch=async(input,init)=>{
  const url=new URL(String(input));assert(url.origin==='https://v1.fragmentapi.app');assert((init?.headers as any)['API-Key']==='synthetic-private-key')
  if(init?.method==='POST'){paid++;return Response.json({order_id:'1',status:'pending',amount:1})}
  return Response.json(url.pathname.endsWith('/wallet/balance')?{balance,currency:url.searchParams.get('wallet_type')}:{success:true,recipient})
 }
 try{
  await verifyFragmentCheckout('alexdev','opaque+/=hash','stars',50,'USDT',1)
  recipient='changed';await reject(()=>verifyFragmentCheckout('alexdev','opaque+/=hash','stars',50,'USDT',1))
  recipient='opaque+/=hash';balance=0;await reject(()=>verifyFragmentCheckout('alexdev','opaque+/=hash','stars',50,'TON'))
  assert(paid===0)
  const provider=new IStarProvider({apiKey:'synthetic-private-key'})
  await provider.post('/orders/star',{username:'abc',recipient_hash:'+/=',quantity:50,wallet_type:'USDT'},'550e8400-e29b-41d4-a716-446655440000')
  assert(paid===1)
 }finally{globalThis.fetch=original;keys.forEach((k,i)=>saved[i]===undefined?Deno.env.delete(k):Deno.env.set(k,saved[i]!))}
})
Deno.test('only complete documented create refusals permit an immediate refund',async()=>{
 const original=globalThis.fetch,client=new IStarProvider({apiKey:'synthetic'})
 const body={username:'alexdev',recipient_hash:'opaque+/=',quantity:50,wallet_type:'USDT'}
 try{
  globalThis.fetch=async()=>Response.json({error:'Insufficient wallet balance. Required: 1.0 USDT, Available: 0 USDT'},{status:400})
  try{await client.post('/orders/star',body,'one-logical-order');assert(false)}catch(e){assert(e instanceof FragmentDefinitiveDecline&&e.code==='NO_BALANCE')}
  for(const [status,data] of [[500,{error:'Insufficient wallet balance'}],[400,{error:'Insufficient wallet balance',order_id:'possible-paid'}],[400,{error:'Unexpected provider response'}]] as const){
   globalThis.fetch=async()=>Response.json(data,{status})
   try{await client.post('/orders/star',body,'one-logical-order');assert(false)}catch(e){assert(!(e instanceof FragmentDefinitiveDecline))}
  }
 }finally{globalThis.fetch=original}
})
