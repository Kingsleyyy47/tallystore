import {ACCOUNT_SUPPLIERS,accountProfileBalance} from './supplier-workspace-model.mjs'
import {providerHttp} from './provider-http.ts'
// Read-only CMSNT catalogue/profile routes. Hosts and paths are server-owned.
export async function accountSupplierRead(provider:string,kind:'products'|'profile'){
 const definition=(ACCOUNT_SUPPLIERS as Record<string,{host:string;key:string}>)[provider]
 const key=definition?Deno.env.get(definition.key)?.trim():''
 if(!definition||!key)throw new Error('PROVIDER_NOT_CONFIGURED')
 const url=new URL(`https://${definition.host}/api/${kind}.php`)
 url.searchParams.set('api_key',key)
 const result=await providerHttp(url,{},undefined,12000)
 if(!result.ok||!result.data||result.data.status==='error')throw new Error('CATALOGUE_UNAVAILABLE')
 return result.data
}
export async function accountSupplierBalance(provider:string){
 return accountProfileBalance(await accountSupplierRead(provider,'profile'),Deno.env.get(`${provider.toUpperCase()}_CURRENCY`)||'')
}
