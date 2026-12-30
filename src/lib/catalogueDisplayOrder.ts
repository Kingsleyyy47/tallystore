export function compareDisplayOrder(a:{display_order?:number|null},b:{display_order?:number|null}) {
 const first=a.display_order??Infinity,second=b.display_order??Infinity
 return first===second?0:first-second
}
