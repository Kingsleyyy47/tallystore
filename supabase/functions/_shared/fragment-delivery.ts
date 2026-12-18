import {IStarProvider} from './istar-provider.ts'
import {providerRead} from './provider-read-cache.ts'
const object=(value:any):Record<string,any>|null=>value&&typeof value==='object'&&!Array.isArray(value)?value:null
const decimal=(value:any):string|null=>{
  const raw=String(value??'')
  if(!/^\d{1,20}([.]\d{1,18})?$/.test(raw)||!Number.isFinite(Number(raw))||Number(raw)<=0)return null
  const [whole,fraction='']=raw.split('.');const tail=fraction.replace(/0+$/,'')
  return BigInt(whole).toString()+(tail?'.'+tail:'')
}
export function fragmentClient(){
  return new IStarProvider({apiKey:Deno.env.get('FRAGMENTAPI_API_KEY')||Deno.env.get('ISTAR_API_KEY')||'',
    baseURL:Deno.env.get('FRAGMENTAPI_BASE_URL')||Deno.env.get('ISTAR_BASE_URL')||'https://v1.fragmentapi.app/api/v1/partner'})
}
export function normalizeFragmentOrder(raw:any,expected:any,completeIdentity=true){
  const outer=object(raw);if(!outer)throw new Error('FRAGMENT_RECEIPT_INVALID')
  const row=object(outer.data)||object(outer.order)||outer
  const payload=object(row.payload)||{}
  const rows=[outer,row,payload]
  const claim=(name:string,aliases:string[]=[])=>{
    const values=rows.flatMap(r=>[name,...aliases].filter(k=>r[k]!==undefined&&r[k]!==null).map(k=>r[k]))
    if(values.some(v=>String(v)!==String(values[0])))throw new Error('FRAGMENT_RECEIPT_MISMATCH')
    return values[0]
  }
  const id=String(claim('order_id',['id'])??'')
  const status=claim('status'),amount=decimal(row.amount)
  if(!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(id)||!['pending','processing','completed','failed'].includes(status)||!amount)throw new Error('FRAGMENT_RECEIPT_INVALID')
  if(expected.providerOrderId&&id!==String(expected.providerOrderId))throw new Error('FRAGMENT_RECEIPT_MISMATCH')
  const username=claim('username'),wallet=claim('wallet_type'),kind=claim('order_type')
  const quantity=claim('quantity'),months=claim('months'),recipient=claim('recipient_hash',['recipient'])
  if((username!==undefined&&username!==expected.username)||(completeIdentity&&username===undefined)
    ||(wallet!==undefined&&wallet!==expected.wallet_type)||(completeIdentity&&wallet===undefined)
    ||(kind!==undefined&&kind!==(expected.order_type==='stars'?'star':'premium'))
    ||(recipient!==undefined&&recipient!==expected.recipient_hash)
    ||(expected.order_type==='stars'?(quantity!==undefined&&quantity!==expected.quantity)||(completeIdentity&&quantity===undefined)||months!==undefined
      :(months!==undefined&&months!==expected.months)||(completeIdentity&&months===undefined)||quantity!==undefined))throw new Error('FRAGMENT_RECEIPT_MISMATCH')
  const error=object(row.error)||{},refundRows=[row,payload,error]
  const refunds=(key:string)=>refundRows.filter(r=>r[key]!==undefined).map(r=>r[key])
  const refunded=refunds('refunded'),refundAmounts=refunds('refund_amount'),refundIds=refunds('refund_transaction_id')
  const confirmed=refunded.length>0&&refunded.every(v=>v===true)&&refundAmounts.length>0&&refundAmounts.every(v=>decimal(v)===amount)
    &&refundIds.length>0&&refundIds.every(v=>String(v)===String(refundIds[0])&&/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(String(v)))
  return {order_id:id,status,amount,username:username??expected.username,wallet_type:wallet??expected.wallet_type,
    order_type:expected.order_type,quantity:expected.quantity??null,months:expected.months??null,
    recipient_hash:expected.recipient_hash,refunded:confirmed,refund_amount:confirmed?amount:null,
    refund_transaction_id:confirmed?String(refundIds[0]):null}
}
export async function verifyFragmentCheckout(username:string,recipientHash:string,kind:'stars'|'premium',units:number,walletType:string,estimatedUsdt?:number){
  if(!['TON','USDT'].includes(walletType))throw new Error('FRAGMENT_WALLET_INVALID')
  const provider=fragmentClient()
  const [recipient,balance]:any[]=await Promise.all([
    provider.get('/'+(kind==='stars'?'star':'premium')+'/recipient/search?username='+encodeURIComponent(username)+'&'+(kind==='stars'?'quantity':'months')+'='+units),
    provider.get('/wallet/balance?wallet_type='+walletType),
  ])
  if(recipient?.success!==true||recipient.recipient!==recipientHash)throw new Error('FRAGMENT_RECIPIENT_CHANGED')
  const available=Number(balance?.balance)
  if(balance?.currency!==walletType||!Number.isFinite(available)||available<=0
    ||(walletType==='USDT'&&estimatedUsdt!==undefined&&available<estimatedUsdt))throw new Error('FRAGMENT_BALANCE_UNAVAILABLE')
}
export async function applyFragmentRead(admin:any,order:any,raw:any,source:'create'|'poll'){
  const receipt=normalizeFragmentOrder(raw,{...order,providerOrderId:source==='poll'?order.istar_order_id:undefined},source==='poll')
  const result=await admin.rpc('apply_fragment_order_receipt',{p_order_id:order.id,p_receipt:receipt,p_source:source})
  if(result.error||result.data?.success!==true)throw new Error('FRAGMENT_SETTLEMENT_UNAVAILABLE')
  return result.data
}
export async function checkFragmentOrder(admin:any,order:any){
  if(!order.istar_order_id)return
  const raw=await providerRead('fragment-status:'+order.istar_order_id,10_000,()=>fragmentClient().get('/orders/'+order.istar_order_id))
  return applyFragmentRead(admin,order,raw,'poll')
}
export async function refundFragmentDecline(admin:any,orderId:string,code?:string){
  if(code){
    const saved=await admin.rpc('record_fragment_dispatch_decline',{p_order_id:orderId,p_code:code})
    if(saved.error||saved.data?.success!==true)throw new Error('FRAGMENT_DECLINE_PROOF_UNAVAILABLE')
  }
  const refund=await admin.rpc('refund_fragment_dispatch_decline',{p_order_id:orderId})
  if(refund.error||refund.data?.success!==true)throw new Error('FRAGMENT_REFUND_REVIEW_REQUIRED')
  return refund.data
}
