import {useEffect,useRef,useState} from 'react'
import {Minus,Plus,RefreshCw} from 'lucide-react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {workspaceRequest} from './SupplierWorkspace'

type Stock={id:string;name:string;stock_count:number;supplier_stock:number|null;is_active:boolean;sales_limit_remaining:number|null;sales_limit_revision:number}
function StockRow({product,disabled,onSave}:{product:Stock;disabled:boolean;onSave:(p:Stock,value:number|null)=>Promise<void>}){
 const [value,setValue]=useState(product.sales_limit_remaining==null?'':String(product.sales_limit_remaining))
 useEffect(()=>setValue(product.sales_limit_remaining==null?'':String(product.sales_limit_remaining)),[product])
 const valid=value===''||/^\d+$/.test(value)&&Number(value)<=1000000
 return <li className="space-y-4 rounded-xl border p-4">
  <div><h4 className="font-semibold">{product.name}</h4><p className="mt-1 text-xs text-muted-foreground">{product.is_active?'Listed':'Hidden'} · {product.stock_count.toLocaleString()} local accounts · Supplier: {product.supplier_stock==null?'not verified':product.supplier_stock.toLocaleString()}</p></div>
  <div className="flex flex-wrap items-end gap-3"><label className="min-w-0 flex-1 text-sm"><span className="mb-1 block">Remaining sales limit</span><div className="flex items-center gap-2"><Button size="icon" variant="outline" disabled={disabled||value===''||Number(value)<=0} aria-label={`Lower stock limit for ${product.name}`} onClick={()=>setValue(String(Math.max(0,Number(value)-1)))}><Minus className="h-4 w-4"/></Button><Input type="number" min="0" max="1000000" step="1" placeholder="No manual limit" value={value} disabled={disabled} onChange={e=>setValue(e.target.value)} aria-label={`Stock limit for ${product.name}`} className="min-w-0"/><Button size="icon" variant="outline" disabled={disabled||!valid||Number(value)>=1000000} aria-label={`Increase stock limit for ${product.name}`} onClick={()=>setValue(String((value===''?0:Number(value))+1))}><Plus className="h-4 w-4"/></Button></div></label><Button disabled={disabled||!valid||(value===''?null:Number(value))===product.sales_limit_remaining} onClick={()=>void onSave(product,value===''?null:Number(value))}>Save limit</Button></div>
  <p className="text-xs text-muted-foreground">{product.sales_limit_remaining===0?'New purchases paused.':product.sales_limit_remaining==null?'Uses verified inventory and supplier availability.':`${product.sales_limit_remaining.toLocaleString()} more units allowed, subject to verified availability.`} Clear the field to remove the manual limit.</p>
 </li>
}
export default function SupplierStockLevels({provider,isAdmin}:{provider:string;isAdmin:boolean}){
 const [data,setData]=useState<any>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[page,setPage]=useState(0)
 const version=useRef(0)
 async function load(){const current=++version.current;setBusy(true);setError('');try{const result=await workspaceRequest('stock',{provider,page});if(current===version.current)setData(result)}catch(e){if(current===version.current)setError((e as Error).message)}finally{if(current===version.current)setBusy(false)}}
 useEffect(()=>{setData(null);void load();return()=>{version.current++}},[provider,page])
 async function save(product:Stock,remaining:number|null){setBusy(true);setError('');setNotice('');try{await workspaceRequest('set_stock_limit',{product_id:product.id,remaining,revision:product.sales_limit_revision,expected_remaining:product.sales_limit_remaining});setNotice('Stock limit saved. Existing orders keep their reservations.');await load()}catch(e){setError((e as Error).message);setBusy(false)}}
 return <section className="space-y-4" aria-label="Stock levels">
  <div className="rounded-xl bg-muted/40 p-4"><h3 className="font-semibold">Stock levels</h3><p className="mt-1 text-sm text-muted-foreground">Increase or lower the number of units you allow customers to buy. A limit of zero pauses new purchases. These controls do not add account credentials or supplier stock.</p><p className="mt-2 text-xs text-muted-foreground">Supplier snapshot: {data?.checked_at?new Date(data.checked_at).toLocaleString():'not synced'}{data?.checked_at&&Date.parse(data.checked_at)<Date.now()-15*60000?' · Stale; sync the catalogue before relying on this stock':''}. Supplier stock can change before checkout.</p><Button variant="outline" size="sm" className="mt-3" disabled={busy} onClick={()=>void load()}><RefreshCw className="mr-2 h-4 w-4"/>Refresh stock</Button></div>
  {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}{notice&&<p role="status" className="text-sm">{notice}</p>}
  <ul className="space-y-3">{data?.products.map((p:Stock)=><StockRow key={p.id} product={p} disabled={busy||!isAdmin} onSave={save}/>)}</ul>
  {!busy&&data?.products.length===0&&<p className="text-sm text-muted-foreground">No account products are linked to this supplier.</p>}
  <div className="flex items-center justify-between"><Button size="sm" variant="outline" disabled={busy||page===0} onClick={()=>setPage(p=>p-1)}>Previous</Button><span className="text-xs text-muted-foreground">Page {page+1}{busy?' · Loading…':''}</span><Button size="sm" variant="outline" disabled={busy||(page+1)*50>=(data?.total||0)} onClick={()=>setPage(p=>p+1)}>Next</Button></div>
 </section>
}
