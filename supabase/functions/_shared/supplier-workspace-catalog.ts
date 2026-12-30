import {supplierFamily, accountCatalogue, bitrefillWorkspaceProducts} from './supplier-workspace-model.mjs'
import {providerHttp} from './provider-http.ts'
import {smmProviderCatalogue,SMM_BULK_OFFSET,syncSmmProviders} from './smm-provider-router.ts'
import {smsCatalogue} from './sms-provider-router.ts'
import {getNgnUsdRate} from './exchange-rate.ts'
import {providerRead} from './provider-read-cache.ts'
import {accountSupplierRead} from './account-supplier-read.ts'

const env=(name:string)=>Deno.env.get(name)?.trim()||''
export async function workspaceExchangeRate(admin:any){return providerRead('workspace-usd-ngn',60000,()=>getNgnUsdRate(admin))}
export async function searchWorkspaceBitrefill(admin:any,search:string,page:number){
 return providerRead(`workspace-bitrefill-search:${search}:${page}`,30000,async()=>{
  const key=env('BITREFILL_API_KEY');if(!key)throw new Error('PROVIDER_NOT_CONFIGURED')
  const url=new URL('https://api.bitrefill.com/v2/products/search');url.searchParams.set('q',search);url.searchParams.set('limit','50');url.searchParams.set('start',String(page*50))
  const response=await providerHttp(url,{headers:{Authorization:`Bearer ${key}`}},undefined,12000)
  if(!response.ok||!Array.isArray(response.data?.data))throw new Error('CATALOGUE_UNAVAILABLE')
  const items=bitrefillWorkspaceProducts(response.data.data)
  const cached=await admin.rpc('cache_supplier_workspace_search',{p_items:items});if(cached.error)throw new Error('CATALOGUE_SAVE_FAILED')
  return {keys:items.map(item=>item.item_key),total:Number(response.data.meta?.total)||items.length}
 })
}
export async function refreshWorkspaceCatalogue(admin:any,provider:string,scope='global',search='') {
 const family=supplierFamily(provider)
 if(!family)return {success:false,code:'NO_PRODUCT_CATALOGUE'}
 const claim=await admin.rpc('claim_supplier_workspace_sync',{p_provider:provider,p_scope:scope})
 if(claim.error)throw new Error('CATALOGUE_UNAVAILABLE')
 if(!claim.data)return {success:true,skipped:true}
 const lease=claim.data
 try {
  const configResult=await admin.from('supplier_workspace_config').select('*').eq('provider',provider).maybeSingle()
  if(configResult.error)throw new Error('SETTINGS_UNAVAILABLE')
  const config=configResult.data||{}
  const previous=await admin.from('supplier_catalog_scopes').select('catalogue_hash,next_start').eq('provider',provider).eq('scope',scope).single()
  if(previous.error)throw new Error('CATALOGUE_UNAVAILABLE')
  let items:any[]=[],complete=true,nextStart=0
  if(family==='accounts')items=accountCatalogue(await accountSupplierRead(provider,'products'),config.currency)
  else if(family==='sms') {
   const catalogue=await smsCatalogue(false,admin,scope,{includeDisabled:true})
   if(catalogue.diagnostics[provider]!=='ready' && !catalogue.products.some((p:any)=>p.offers.some((o:any)=>o.provider===provider)))throw new Error('CATALOGUE_UNAVAILABLE')
   items=catalogue.products.flatMap((p:any)=>{const offer=p.offers.filter((o:any)=>o.provider===provider).sort((a:any,b:any)=>a.price-b.price)[0];return offer?[{item_key:p.code,name:p.name,description:offer.multipleMessages?'Multi SMS':'Single SMS',category:scope,currency:'USD',cost:offer.price,stock:offer.count,meta:{native_key:p.code,supplier_service_id:offer.id,country:scope,pricing_cost:p.priceUsd}}]:[]})
  } else if(family==='boosting') {
   const rows=await smmProviderCatalogue(provider as any)
   let saved=await admin.rpc('get_supplier_workspace_smm_routes',{p_provider:provider})
   if(saved.error)throw new Error('CATALOGUE_UNAVAILABLE')
   const native=new Map<string,string>()
   for(const route of saved.data||[])native.set(String(route.service_id),route.native_key)
   if(rows.some(p=>!native.has(String(p.service)))){
    // Import new IDs disabled through the existing exact-matching router once.
    await syncSmmProviders(admin,(await workspaceExchangeRate(admin)).rate)
    saved=await admin.rpc('get_supplier_workspace_smm_routes',{p_provider:provider})
    if(saved.error)throw new Error('CATALOGUE_UNAVAILABLE')
    for(const route of saved.data||[])native.set(String(route.service_id),route.native_key)
   }
   items=rows.map(p=>({item_key:String(p.service),name:p.name,description:`${p.type}; minimum ${p.min}, maximum ${p.max}${p.refill?'; refill':''}${p.cancel?'; cancellation':''}`,category:p.category,currency:'USD',cost:Number(p.rate),stock:null,meta:{native_key:native.get(String(p.service))||String(Number(p.service)+(provider==='bulkfollows'?SMM_BULK_OFFSET:0)),min:Number(p.min),max:Number(p.max)}}))
  } else if(family==='giftcards') {
   const key=env('BITREFILL_API_KEY');if(!key)throw new Error('PROVIDER_NOT_CONFIGURED')
   // Bound one pass to ten pages. A partial page set never removes older items.
   let offset=search?0:Number(previous.data.next_start||0)
   const initialOffset=offset,seen=new Set<string>()
   for(let page=0;page<10;page++) {
    const url=new URL(`https://api.bitrefill.com/v2/products${search?'/search':''}`);url.searchParams.set('limit','50');if(search)url.searchParams.set('q',search);url.searchParams.set('start',String(offset))
    const result=await providerHttp(url,{headers:{Authorization:`Bearer ${key}`}},undefined,12000)
    if(!result.ok||!Array.isArray(result.data?.data))throw new Error('CATALOGUE_UNAVAILABLE')
    let added=0
    for(const item of bitrefillWorkspaceProducts(result.data.data)){if(seen.has(item.item_key))continue;seen.add(item.item_key);added++;items.push(item)}
    offset+=result.data.data.length
    const total=Number(result.data.meta?.total)
    if(result.data.data.length<50||(Number.isFinite(total)&&offset>=total)){nextStart=0;break}
    if(!added){complete=false;nextStart=offset;break}
    if(page===9){complete=false;nextStart=offset}
   }
   if(search){complete=false;nextStart=Number(previous.data.next_start||0)}
   else if(initialOffset>0)complete=false
  } else if(family==='telegram') {
   const products=await admin.from('telegram_products').select('id,label,product_type,quantity,months,price_ngn,is_active').order('sort_order')
   if(products.error)throw new Error('CATALOGUE_UNAVAILABLE')
   items=(products.data||[]).map((p:any)=>({item_key:p.id,name:p.label,description:p.product_type==='premium'?`${p.months} months Telegram Premium`:`${p.quantity} Telegram Stars`,category:p.product_type,currency:null,cost:null,stock:null,meta:{native_key:p.id,price_ngn:p.price_ngn,quantity:p.quantity,months:p.months}}))
  }
  // Only copy an explicit provider currency or the admin-confirmed setting.
  items=items.map(item=>({...item,meta:{...item.meta,family}}))
  if(family==='accounts'&&items.some(item=>['USD','USDT'].includes(item.currency))){
   const rate=(await workspaceExchangeRate(admin)).rate
   const update=await admin.from('supplier_workspace_config').upsert({...config,provider,fx_ngn:rate})
   if(update.error)throw new Error('SETTINGS_UNAVAILABLE')
  }
  if(items.some(item=>!item.item_key||!item.name)||new Set(items.map(item=>item.item_key)).size!==items.length)throw new Error('CATALOGUE_INVALID')
  items.sort((a,b)=>a.item_key.localeCompare(b.item_key))
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(items)))
  const hash=Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,'0')).join('')
  const unchanged=previous.data.catalogue_hash===hash
  const result=await admin.rpc(family==='giftcards'?'finish_supplier_workspace_catalogue_chunk':'finish_supplier_workspace_sync',{p_provider:provider,p_scope:scope,p_lease:lease,p_items:unchanged?[]:items,p_complete:complete,p_hash:hash,p_unchanged:unchanged,...(family==='giftcards'?{p_next_start:nextStart}:{})})
  if(result.error||result.data?.success!==true)throw new Error('CATALOGUE_SAVE_FAILED')
  return {success:true,count:items.length,complete}
 }catch(error){
  await admin.rpc('finish_supplier_workspace_sync',{p_provider:provider,p_scope:scope,p_lease:lease,p_items:null})
  throw error
 }
}
