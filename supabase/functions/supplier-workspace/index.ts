import {createClient} from 'https://esm.sh/@supabase/supabase-js@2.119.0'
import {providerBalances} from '../_shared/provider-balances.ts'
import {recentSupplierBalanceReports} from '../_shared/supplier-balance-alerts.mjs'
import {supplierFamily,previewPrice,plainText} from '../_shared/supplier-workspace-model.mjs'
import {refreshWorkspaceCatalogue,workspaceExchangeRate,searchWorkspaceBitrefill} from '../_shared/supplier-workspace-catalog.ts'
import {refreshSmmService} from '../_shared/smm-live-catalog.ts'
import {providerRead} from '../_shared/provider-read-cache.ts'

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'authorization,apikey,content-type,x-client-info,x-provider-catalog-secret','Content-Type':'application/json','Cache-Control':'no-store'}
const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers})
const env=(key:string)=>Deno.env.get(key)?.trim()||''
const isUuid=(value:unknown)=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
const safeErrors=new Set(['PRICING_UNAVAILABLE','NO_PRODUCT_CATALOGUE','PROVIDER_NOT_CONFIGURED','EXCHANGE_RATE_REQUIRED','INVALID_MARKUP','INVALID_PRICE','CATALOGUE_UNAVAILABLE','CATALOGUE_INVALID','SETTINGS_UNAVAILABLE','PRICE_CHANGED','REFRESH_CATALOGUE_BEFORE_IMPORT','CATEGORY_REQUIRED','INVALID_CATEGORY','SYNC_BOOSTING_CATALOGUE_FIRST','CATALOGUE_CHANGED_REFRESH'])
Deno.serve(async req=>{
 if(req.method==='OPTIONS')return json({})
 if(req.method!=='POST')return json({success:false},405)
 try{
  const raw=await req.text();if(raw.length>3000000)return json({success:false,error:'Request too large'},413)
  const body=JSON.parse(raw||'{}'),action=String(body.action||'overview')
  const admin=createClient(env('SUPABASE_URL'),env('SUPABASE_SERVICE_ROLE_KEY'),{auth:{persistSession:false}})
  const nativeRead=async(slug:string,action:string,fields:Record<string,unknown>)=>{
   const response=await fetch(`${env('SUPABASE_URL')}/functions/v1/${slug}`,{method:'POST',headers:{Authorization:req.headers.get('Authorization')||'',apikey:env('SUPABASE_ANON_KEY'),'Content-Type':'application/json'},body:JSON.stringify({action,...fields}),redirect:'error',signal:AbortSignal.timeout(20000)})
   const result=await response.json()
   if(!response.ok||result.success!==true)throw new Error('PRICING_UNAVAILABLE')
   return result
  }
  const cron=action==='sync_due'&&env('PROVIDER_CATALOG_SYNC_SECRET')&&req.headers.get('x-provider-catalog-secret')===env('PROVIDER_CATALOG_SYNC_SECRET')
  let actor:string|null=null,isAdmin=false
  if(!cron){
   const token=(req.headers.get('Authorization')||'').replace(/^Bearer\s+/i,'')
   let internal=!!env('SUPABASE_SERVICE_ROLE_KEY')&&token===env('SUPABASE_SERVICE_ROLE_KEY')
   if(!internal&&['overview','catalogue','preview','orders','layout','refresh','stock'].includes(action)&&token){
    const probe=await fetch(`${env('SUPABASE_URL')}/rest/v1/supplier_workspace_config?select=provider&limit=0`,{headers:{apikey:token,Authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.timeout(3000)})
    internal=probe.status===200;await probe.body?.cancel()
   }
   if(internal&&['overview','catalogue','preview','orders','layout','refresh','stock'].includes(action)){isAdmin=action==='refresh'}else{
   const user=await admin.auth.getUser(token)
   if(user.error||!user.data.user)return json({success:false,error:'Sign in required'},401)
   actor=user.data.user.id
   const profile=await admin.from('profiles').select('is_admin,is_staff,account_suspended').eq('id',actor).single()
   if(profile.error||profile.data?.account_suspended||!(profile.data?.is_admin||profile.data?.is_staff))return json({success:false,error:'Staff access required'},403)
   isAdmin=profile.data.is_admin===true
   }
  }
  if(action==='sync_due'){
   if(!cron)return json({success:false},403)
   const scopes=await admin.from('supplier_catalog_scopes').select('provider,scope,last_attempt_at,lease_until')
   const configs=await admin.from('supplier_workspace_config').select('provider,sync_minutes').eq('sync_enabled',true)
   const imports=await admin.from('supplier_workspace_imports').select('provider,scope').eq('auto_sync',true)
   if(scopes.error||configs.error||imports.error)throw new Error('CATALOGUE_UNAVAILABLE')
   const due=(scopes.data||[]).filter(s=>{const c=configs.data?.find(c=>c.provider===s.provider);return c&&imports.data?.some(i=>i.provider===s.provider&&i.scope===s.scope)&&(!s.lease_until||Date.parse(s.lease_until)<Date.now())&&(!s.last_attempt_at||Date.parse(s.last_attempt_at)<Date.now()-Math.max(55000,c.sync_minutes*60000-5000))}).sort((a,b)=>Date.parse(a.last_attempt_at||'1970-01-01')-Date.parse(b.last_attempt_at||'1970-01-01'))
   const results:any[]=[],started=Date.now()
   for(let offset=0;offset<due.length&&Date.now()-started<85000;offset+=4)results.push(...await Promise.all(due.slice(offset,offset+4).map(async s=>{try{return {provider:s.provider,...await refreshWorkspaceCatalogue(admin,s.provider,s.scope)}}catch{return {provider:s.provider,success:false}}})))
   return json({success:true,processed:results.length,remaining:due.length-results.length,results})
  }
  if(['settings','import','upload_image','save_order','toggle_import','refresh','set_stock_limit'].includes(action)&&!isAdmin)return json({success:false,error:'Admin access required'},403)
  if(action==='set_stock_limit'){
   if(!isUuid(body.product_id)||!Number.isInteger(body.revision)||(body.remaining!==null&&(!Number.isInteger(body.remaining)||body.remaining<0||body.remaining>1000000))||(body.expected_remaining!==null&&!Number.isInteger(body.expected_remaining)))return json({success:false,error:'Enter a whole stock limit between 0 and 1,000,000'},400)
   const result=await admin.rpc('set_product_sales_limit',{p_actor:actor,p_product:body.product_id,p_remaining:body.remaining,p_revision:body.revision,p_expected_remaining:body.expected_remaining})
   if(result.error){if(result.error.message.includes('stock_changed_refresh'))return json({success:false,error:'Stock changed while you were editing. Refresh and review the current limit.'},409);throw new Error('STOCK_UPDATE_FAILED')}
   return json(result.data)
  }
  if(action==='toggle_import'){
   if(typeof body.enabled!=='boolean'||typeof body.native_key!=='string')return json({success:false,error:'Invalid import setting'},400)
   const result=await admin.rpc('set_supplier_workspace_import_enabled',{p_actor:actor,p_family:body.family,p_key:body.native_key,p_enabled:body.enabled})
   if(result.error)throw new Error(result.error.message)
   return json(result.data)
  }
  if(action==='layout'){
   const categories=await admin.from('categories').select('id,name,display_order').eq('is_active',true).order('display_order',{nullsFirst:false}).order('name').limit(10000)
   const products:any[]=[];let cursor=''
   while(true){let query=admin.from('product_groups').select('id,name,category_id,display_order').eq('is_active',true).order('id').limit(1000);if(cursor)query=query.gt('id',cursor);const page=await query;if(page.error)throw new Error('CATALOGUE_UNAVAILABLE');products.push(...page.data);if(products.length>10000)throw new Error('CATALOGUE_UNAVAILABLE');if(page.data.length<1000)break;cursor=page.data[page.data.length-1].id}
   if(categories.error)throw new Error('CATALOGUE_UNAVAILABLE')
   return json({success:true,categories:categories.data,products,is_admin:isAdmin})
  }
  if(action==='save_order'){
   if(!Array.isArray(body.ids)||!body.ids.every(isUuid)||body.ids.length>10000) return json({success:false,error:'Invalid catalogue order'},400)
   const result=await admin.rpc('save_catalogue_display_order',{p_actor:actor,p_kind:body.kind,p_category:body.category_id||null,p_ids:body.ids})
   if(result.error)throw new Error(result.error.message)
   return json(result.data)
  }
  if(action==='upload_image'){
   const mime=String(body.mime),bytes=Uint8Array.from(atob(String(body.base64||'')),c=>c.charCodeAt(0))
   const valid=(mime==='image/png'&&bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71)||(mime==='image/jpeg'&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)||(mime==='image/webp'&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP')
   if(!valid||bytes.length>2097152||bytes.length<12)return json({success:false,error:'Choose a PNG, JPEG or WebP image under 2 MB'},400)
   const path=`${actor}/${crypto.randomUUID()}.${mime==='image/jpeg'?'jpg':mime.split('/')[1]}`
   const result=await admin.storage.from('supplier-images').upload(path,bytes,{contentType:mime,upsert:false,cacheControl:'31536000'})
   if(result.error)throw new Error('IMAGE_UPLOAD_FAILED')
   return json({success:true,image_url:admin.storage.from('supplier-images').getPublicUrl(path).data.publicUrl})
  }
  if(action==='overview'){
   const [accounts,configs,scopes,reports,categories]=await Promise.all([providerBalances(),admin.from('supplier_workspace_config').select('*'),admin.from('supplier_catalog_scopes').select('provider,scope,last_synced_at,last_attempt_at,status,item_count'),recentSupplierBalanceReports(admin),admin.from('categories').select('id,name').eq('is_active',true).order('display_order',{nullsFirst:false}).order('name')])
   if(configs.error||scopes.error||categories.error)throw new Error('SETTINGS_UNAVAILABLE')
   return json({success:true,is_admin:isAdmin,accounts:accounts.map(a=>({...a,family:supplierFamily(a.id),balances:a.balances.map(b=>b.currency==='account units'&&configs.data?.find(c=>c.provider===a.id)?.currency?{...b,currency:configs.data.find(c=>c.provider===a.id)!.currency}:b)})),configs:configs.data,scopes:scopes.data,reports:reports.reports,reports_available:reports.available,categories:categories.data,exchange_rate:(await workspaceExchangeRate(admin)).rate})
  }
  const provider=String(body.provider||'')
  if(!/^[a-z_]{2,30}$/.test(provider))return json({success:false,error:'Choose a supplier'},400)
  const family=supplierFamily(provider),scope=family==='sms'?String(body.scope||'US').toUpperCase():'global'
  if(family==='sms'&&!/^[A-Z]{2}$/.test(scope))return json({success:false,error:'Choose a country'},400)
  if(action==='stock'){
   if(family!=='accounts')return json({success:false,error:'Stock limits apply to account products'},400)
   const column=`${provider}_product_id`,page=Math.max(0,Math.min(500,Math.trunc(Number(body.page)||0)))
   let query=admin.from('product_groups').select(`id,name,stock_count,is_active,is_sellable,availability_status,sales_limit_remaining,sales_limit_revision,${column}`,{count:'exact'}).not(column,'is',null)
   const search=plainText(body.search,100).replace(/[,%()_*\\]/g,'').trim();if(search)query=query.ilike('name',`%${search}%`)
   const products=await query.order('name').range(page*50,page*50+49)
   if(products.error)throw new Error('CATALOGUE_UNAVAILABLE')
   const ids=[...new Set((products.data||[]).map((p:any)=>String(p[column])))];
   const [source,status]=await Promise.all([ids.length?admin.from('supplier_catalog_items').select('item_key,stock,present').eq('provider',provider).eq('scope','global').in('item_key',ids):Promise.resolve({data:[],error:null}),admin.from('supplier_catalog_scopes').select('last_synced_at,status').eq('provider',provider).eq('scope','global').maybeSingle()])
   if(source.error||status.error)throw new Error('CATALOGUE_UNAVAILABLE')
   return json({success:true,total:products.count,checked_at:status.data?.last_synced_at||null,source_status:status.data?.status,products:(products.data||[]).map((p:any)=>{const s=source.data?.find((s:any)=>s.item_key===String(p[column]));const { [column]:_private,...safe}=p;return {...safe,supplier_stock:s?.present?s.stock:s?0:null}})})
  }
  if(action==='settings'){
   const c=body.config||{},currency=c.currency?String(c.currency).toUpperCase():null
   if(currency&&!/^[A-Z]{3,5}$/.test(currency))return json({success:false,error:'Invalid currency'},400)
   const fx=c.fx_ngn==null||c.fx_ngn===''?null:Number(c.fx_ngn),markup=Number(c.default_markup_percent),low=c.low_balance==null||c.low_balance===''?null:Number(c.low_balance)
   if((fx!==null&&(!Number.isFinite(fx)||fx<=0||fx>=1e9))||!Number.isFinite(markup)||markup<0||markup>1000||(low!==null&&(!Number.isFinite(low)||low<0||low>=1e9))||![1,5,15,60,360].includes(Number(c.sync_minutes)))return json({success:false,error:'Check the pricing and sync settings'},400)
   const result=await admin.from('supplier_workspace_config').upsert({provider,currency,fx_ngn:fx,default_markup_percent:markup,low_balance:low,sync_enabled:c.sync_enabled===true,sync_minutes:Number(c.sync_minutes),updated_at:new Date().toISOString()})
   if(result.error)throw new Error('SETTINGS_UNAVAILABLE')
   await admin.from('supplier_workspace_audit').insert({actor,action:'settings',provider})
   return json({success:true})
  }
  if(action==='refresh')return json(await refreshWorkspaceCatalogue(admin,provider,scope,plainText(body.search,100)))
  if(action==='catalogue'){
   const page=Math.max(0,Math.min(500,Math.trunc(Number(body.page)||0)))
   const search=plainText(body.search,100).replace(/[,%()_*\\]/g,'').trim()
   const remote=family==='giftcards'&&search&&body.imported_only!==true?await searchWorkspaceBitrefill(admin,search,page):null
   let query=admin.from('supplier_workspace_catalogue').select('provider,scope,item_key,name,description,category,currency,cost,stock,meta,present,observed_at,store_import',{count:'exact'}).eq('provider',provider).eq('scope',scope)
   if(body.imported_only===true)query=query.not('store_import','is',null);else query=query.eq('present',true)
   if(remote)query=query.in('item_key',remote.keys.length?remote.keys:['__no_matches__']);else if(search)query=query.ilike('name',`%${search}%`)
   if(body.category)query=query.eq('category',plainText(body.category,200))
   const [items,imports,status,config,categories]=await Promise.all([query.order('name').range(remote?0:page*50,remote?49:page*50+49),admin.from('supplier_workspace_imports').select('*').eq('provider',provider),admin.from('supplier_catalog_scopes').select('*').eq('provider',provider).eq('scope',scope).maybeSingle(),admin.from('supplier_workspace_config').select('*').eq('provider',provider).maybeSingle(),admin.rpc('get_supplier_workspace_categories',{p_provider:provider,p_scope:scope})])
   if(items.error||imports.error||status.error||config.error||categories.error)throw new Error('CATALOGUE_UNAVAILABLE')
   const combined=new Map((imports.data||[]).map((i:any)=>[i.native_key,i]))
   for(const item of items.data||[])if(item.store_import&&!combined.has(item.store_import.native_key))combined.set(item.store_import.native_key,{...item.store_import,provider,scope,item_key:item.item_key})
   return json({success:true,items:items.data,total:remote&&!body.category?remote.total:items.count,categories:categories.data,imports:body.imported_only===true?(items.data||[]).map((item:any)=>({...item.store_import,provider,scope,item_key:item.item_key})):[...combined.values()],status:status.data,config:config.data||{provider,default_markup_percent:family==='boosting'?100:20,sync_minutes:1,sync_enabled:false}})
  }
  if(action==='preview'||action==='import'){
   const [item,config,scopeState]=await Promise.all([admin.from('supplier_catalog_items').select('*').eq('provider',provider).eq('scope',scope).eq('item_key',String(body.item_key)).eq('present',true).single(),admin.from('supplier_workspace_config').select('*').eq('provider',provider).maybeSingle(),admin.from('supplier_catalog_scopes').select('last_synced_at').eq('provider',provider).eq('scope',scope).maybeSingle()])
   if(item.error||config.error||scopeState.error)throw new Error('CATALOGUE_UNAVAILABLE')
   if(isAdmin&&Math.max(Date.parse(item.data.observed_at)||0,Date.parse(scopeState.data?.last_synced_at||'')||0)<Date.now()-15*60000){
    await refreshWorkspaceCatalogue(admin,provider,scope)
    const [refreshed,state]=await Promise.all([admin.from('supplier_catalog_items').select('*').eq('provider',provider).eq('scope',scope).eq('item_key',String(body.item_key)).eq('present',true).single(),admin.from('supplier_catalog_scopes').select('last_synced_at').eq('provider',provider).eq('scope',scope).maybeSingle()])
    if(refreshed.error||!refreshed.data||state.error||Math.max(Date.parse(refreshed.data.observed_at)||0,Date.parse(state.data?.last_synced_at||'')||0)<Date.now()-15*60000)throw new Error('CATALOGUE_UNAVAILABLE')
    item.data=refreshed.data
   }
   if(!item.data.currency&&config.data?.currency)item.data.currency=config.data.currency
   const rate=(await workspaceExchangeRate(admin)).rate
   if(family==='boosting'){
    const stored=await admin.from('smm_services').select('*').eq('external_id',Number(item.data.meta.native_key)).single()
    if(stored.error)throw new Error('CATALOGUE_UNAVAILABLE')
    const markup=body.options?.markup_percent==null?Number(config.data?.default_markup_percent??100):Number(body.options.markup_percent)
    const live=await refreshSmmService(admin,{...stored.data,is_active:true,store_markup_percent:markup},{rate,fresh:action==='import'})
    const meta={...item.data.meta,pricing_cost:live.rate_usd}
    if(item.data.meta.pricing_cost!==live.rate_usd){const update=await admin.from('supplier_catalog_items').update({meta}).eq('provider',provider).eq('scope',scope).eq('item_key',String(body.item_key));if(update.error)throw new Error('CATALOGUE_UNAVAILABLE')}
    item.data.meta=meta
   }
   let price:any=previewPrice(item.data,config.data||{},rate,body.options)
   if(family==='telegram'){
    if(item.data.meta.quantity){const quoted=await nativeRead('telegram-stars','quote_stars',{quantity:Number(item.data.meta.quantity)});price={price_ngn:quoted.data.price_ngn,unit:`${item.data.meta.quantity} Telegram Stars`}}
    else {const quoted=await nativeRead('telegram-stars','admin_get_premium_products',{});const plan=quoted.data.find((p:any)=>p.id===item.data.meta.native_key);if(!plan||!(plan.price_ngn>0))throw new Error('PRICING_UNAVAILABLE');price={price_ngn:plan.price_ngn,unit:`${plan.months} months Telegram Premium`}}
   }
   if(family==='giftcards'){
    const details=await providerRead(`workspace-gift-options:${actor}:${body.item_key}`,30000,()=>nativeRead('customer-giftcards','admin_product',{product_id:String(body.item_key)}))
    const units=details.product.packages||[],selected=units.find((p:any)=>p.package_id===body.options?.package_id)||units[0]
    const unitValue=selected?Number(selected.unit_value):Number(body.options?.unit_value??details.product.range?.min)
    const markup=body.options?.markup_percent==null?null:Number(body.options.markup_percent)
    if(markup!==null&&(!Number.isFinite(markup)||markup<0||markup>1000))throw new Error('INVALID_MARKUP')
    const quoted=await nativeRead('customer-giftcards','admin_quote',{product_id:String(body.item_key),package_id:selected?.package_id||null,unit_value:unitValue,quantity:1,markup_percent:markup})
    price={price_ngn:quoted.quote.unit_amount_ngn,reason:quoted.pricing_source==='denomination'&&markup!==null?'An existing denomination price rule takes precedence over the product markup.':null,unit:`${unitValue} ${details.product.currency} denomination`,denominations:units,package_id:selected?.package_id||null,unit_value:unitValue,range:details.product.range,currency:details.product.currency}
   }
   if(action==='preview')return json({success:true,...price,observed_at:item.data.observed_at})
   if(body.observed_at!==item.data.observed_at||body.expected_price_ngn!==price.price_ngn)return json({success:false,error:'The supplier quote changed. Review the refreshed preview before importing.'},409)
   const options={...body.options,name:plainText(body.options?.name,300),description:plainText(body.options?.description,5000),markup_percent:family==='giftcards'?(body.options?.markup_percent??null):(price.markup_percent??null)}
   if(options.image_url&&!String(options.image_url).startsWith(`${env('SUPABASE_URL')}/storage/v1/object/public/supplier-images/`))return json({success:false,error:'Upload an image using the import form'},400)
   const result=await admin.rpc('import_supplier_workspace_item',{p_actor:actor,p_provider:provider,p_scope:scope,p_item_key:String(body.item_key),p_options:options,p_price:price.price_ngn,p_fx:price.fx_ngn||null})
   if(result.error)throw new Error(result.error.message)
   if(family==='accounts')await admin.rpc('refresh_supplier_product_availability',{p_product_group_id:result.data.native_key,p_fallback_enabled:env('LIVE_ACCOUNT_FULFILLMENT_ENABLED')==='true'&&options.enabled!==false&&Number(item.data.stock)>0})
   return json(result.data)
  }
  if(action==='orders'){
   let result:any
   if(family==='accounts')result=await admin.from('supplier_purchase_attempts').select('id,order_id,status,quantity,provider_reference,created_at').eq('provider',provider).order('created_at',{ascending:false}).limit(100)
   else if(family==='sms')result=await admin.from('sms_orders').select('id,reference,status,price_ngn,created_at').like('provider_request_id',`p1:${provider}:%`).order('created_at',{ascending:false}).limit(100)
   else if(family==='boosting'){
    result=await admin.from('smm_orders').select('id,reference,status,amount_ngn,quantity,created_at').eq('panel_response->routing->>provider',provider).order('created_at',{ascending:false}).limit(100)
   }else if(family==='telegram')result=await admin.from('telegram_orders').select('id,reference,status,price_ngn,quantity,created_at').order('created_at',{ascending:false}).limit(100)
   else if(family==='giftcards')result=await admin.from('customer_giftcard_orders').select('id,status,product_id,quantity,amount_ngn,created_at').order('created_at',{ascending:false}).limit(100)
   else return json({success:true,orders:[]})
   if(result.error)throw new Error('ORDERS_UNAVAILABLE')
   return json({success:true,orders:result.data})
  }
  return json({success:false,error:'Unknown action'},400)
 }catch(error){const code=error instanceof Error?error.message.toUpperCase():'';return json({success:false,error:safeErrors.has(code)?code.replaceAll('_',' ').toLowerCase():'The supplier workspace could not complete this request. Refresh and retry.'},503)}
})
