export const ACCOUNT_SUPPLIERS = {
  muabanvia: { host: 'muabanvia.org', key: 'MUABANVIA_API_KEY', field: 'muabanvia_product_id' },
  shopclone: { host: 'shopclone.vn', key: 'SHOPCLONE_API_KEY', field: 'shopclone_product_id' },
  shopviaclone: { host: 'shopviaclone22.com', key: 'SHOPVIACLONE_API_KEY', field: 'shopviaclone_product_id' },
}
export const SMS_SUPPLIERS = ['getatext','daisysms_io','daisysms_com','daisysim','herosms','textverify','smsbus','pvacodes']
export function supplierFamily(provider) {
  return Object.hasOwn(ACCOUNT_SUPPLIERS,provider) ? 'accounts' : SMS_SUPPLIERS.includes(provider) ? 'sms' :
    ['lordofpanels','bulkfollows'].includes(provider) ? 'boosting' : provider === 'bitrefill' ? 'giftcards' :
    provider === 'fragmentapi' ? 'telegram' : null
}
export function accountProfileBalance(payload,currencyHint='') {
  const row=payload?.data&&typeof payload.data==='object'?payload.data:payload
  const value=row?.balance??row?.money
  if((typeof value!=='number'&&typeof value!=='string')||!/^\-?\d+(?:\.\d+)?$/.test(String(value))||!Number.isFinite(Number(value)))throw new Error('BALANCE_UNAVAILABLE')
  const declared=row?.currency??row?.currency_code??payload?.currency??currencyHint
  return {available:String(value),currency:/^[A-Z]{3,5}$/.test(String(declared))?String(declared):'account units'}
}
export function plainText(value, max=2000) {
  return String(value??'').replace(/<[^>]*>/g,' ').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,max)
}
// Match PostgreSQL numeric rounding, including values such as 0.07 * 100.
export function ceilRetailCost(cost,fx,markup=0) {
  const ratio=value=>{
    if(!Number.isFinite(Number(value))||Number(value)<0)throw new Error('INVALID_PRICE')
    const [mantissa,exponent='0']=String(value).toLowerCase().split('e'),[whole,fraction='']=mantissa.split('.')
    let numerator=BigInt(whole+fraction),denominator=10n**BigInt(fraction.length)
    if(Number(exponent)>=0)numerator*=10n**BigInt(exponent);else denominator*=10n**BigInt(-Number(exponent))
    return {numerator,denominator}
  }
  const c=ratio(cost),f=ratio(fx),m=ratio(markup)
  const numerator=c.numerator*f.numerator*(100n*m.denominator+m.numerator),denominator=c.denominator*f.denominator*100n*m.denominator
  const result=Number((numerator+denominator-1n)/denominator)
  if(!Number.isSafeInteger(result))throw new Error('INVALID_PRICE')
  return result
}
export function accountCatalogue(payload, currency) {
  if (!payload || payload.status === 'error' || !Array.isArray(payload.categories)) throw new Error('CATALOGUE_UNAVAILABLE')
  const rows=[]
  for (const category of payload.categories) {
    if (!Array.isArray(category.products)) throw new Error('CATALOGUE_INVALID')
    for (const product of category.products) {
      const key=String(product.id??product.ID??'').trim(), cost=Number(product.price), stock=Number(product.amount??product.stock??product.quantity)
      if (!/^[A-Za-z0-9._:-]{1,160}$/.test(key) || !plainText(product.name,300) || !Number.isFinite(cost) || cost<0 || !Number.isSafeInteger(stock) || stock<0) throw new Error('CATALOGUE_INVALID')
      rows.push({item_key:key,name:plainText(product.name,300),description:plainText(product.description??product.content),category:plainText(category.name,200),cost,currency:plainText(product.currency??payload.currency??currency,10).toUpperCase()||null,stock,meta:{native_key:key}})
    }
  }
  if(rows.length>25000 || new Set(rows.map(row=>row.item_key)).size!==rows.length)throw new Error('CATALOGUE_INVALID')
  return rows
}
export function previewPrice(item,config,usdNgn,options={}) {
  const family=supplierFamily(item.provider)
  const cost=Number(item.meta?.pricing_cost??item.cost)
  if(family==='sms') {
    const fee=item.scope==='US'?700:item.scope==='CA'?600:500
    return {price_ngn:ceilRetailCost(cost,usdNgn)+fee,fx_ngn:usdNgn,markup_percent:null,markup_ngn:fee,unit:'per number · current automatic supplier route'}
  }
  if(item.cost==null || !item.currency) {
    if(['accounts','boosting','sms'].includes(family))throw new Error('EXCHANGE_RATE_REQUIRED')
    return {price_ngn:null,reason:'This product is quoted for the selected denomination or package at checkout.'}
  }
  const fx=item.currency==='NGN'?1:item.currency==='USD'||item.currency==='USDT'?usdNgn:Number(config.fx_ngn)
  const pct=options.markup_percent==null?Number(config.default_markup_percent??(family==='boosting'?100:20)):Number(options.markup_percent)
  if(!Number.isFinite(fx)||fx<=0)throw new Error('EXCHANGE_RATE_REQUIRED')
  if(!Number.isFinite(pct)||pct<0||pct>1000)throw new Error('INVALID_MARKUP')
  const price=ceilRetailCost(cost,fx,pct)
  if(!Number.isSafeInteger(price)||price<=0||price>1000000000)throw new Error('INVALID_PRICE')
  return {price_ngn:price,fx_ngn:fx,markup_percent:pct,unit:family==='boosting'?'per 1,000':'per item'}
}
export function bitrefillWorkspaceProducts(products) {
  if(!Array.isArray(products))throw new Error('CATALOGUE_INVALID')
  return products.map(p=>{
    const id=String(p.product_id??p.id??'')
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(id)||!plainText(p.name,300))throw new Error('CATALOGUE_INVALID')
    const packages=Array.isArray(p.packages)?p.packages:Object.values(p.packages||{})
    return {item_key:id,name:plainText(p.name,300),description:plainText(p.description),category:Array.isArray(p.categories)?p.categories.map(x=>typeof x==='string'?x:x?.name).filter(Boolean).join(' / '):'Gift cards',currency:null,cost:null,stock:null,meta:{family:'giftcards',native_key:id,denominations:packages.map(x=>({package_id:x?.package_id??x?.id,value:x?.value??x?.amount})).filter(x=>x.package_id&&Number.isFinite(x.value)),face_currency:p.currency||null,source_in_stock:typeof p.in_stock==='boolean'?p.in_stock:null}}
  })
}
