const fs=require('fs'),path=require('path'),axios=require('axios');
const KEY=fs.readFileSync(path.join('secrets','thegraph.key'),'utf8').trim();
const d=(ts)=>new Date(ts*1000).toISOString().slice(0,10);
async function pull(sgId, pool){
  const EP=`https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${sgId}`;
  const all=[]; let cursor=null;
  for(;;){
    const where = cursor==null?'pool: $p':'pool: $p, date_gt: $cursor';
    const q=`query($p:String!,$cursor:Int){ poolDayDatas(where:{${where}}, orderBy:date, orderDirection:asc, first:1000){ id date volumeUSD } }`;
    const r=await axios.post(EP,{query:q,variables:{p:pool,cursor}},{timeout:60000});
    const b=r.data;
    if(b.errors){console.log('  ERR',JSON.stringify(b.errors).slice(0,200));break;}
    const arr=(b.data&&b.data.poolDayDatas)||[];
    if(arr.length===0)break;
    all.push(...arr);
    if(arr.length<1000)break;
    const next=arr[arr.length-1].date;
    if(next==null||next<=cursor)break;
    cursor=next;
  }
  return all;
}
(async()=>{
  // 1) eth/uniswap-v3 老池（应有多年前数据）
  const a=await pull('5zvR82QoaXYFyDEKLZ9t6v9adgnptxYpKpSbxtgVENFV','0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640');
  console.log('eth/uniswap-v3 0x88e6... days=',a.length, a.length?`${d(a[0].date)} .. ${d(a[a.length-1].date)}`:'');
  // 2) bsc/pancakeswap-v3（陈旧子图）
  const b=await pull('Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ','0x5968feacba91d55010975e0cfe8acfc32664ad33');
  console.log('bsc/pancakeswap-v3 0x5968... days=', b.length, b.length?`${d(b[0].date)} .. ${d(b[b.length-1].date)}`:'');
  // 3) bsc/uniswap-v4（v4 池，较新）
  const c=await pull('EAq1nJKgjnuKH6Gj4RFjCW7LcL7E2uipbncdwV7TTWkX','0x4e5943586e4d264812aaf2cd3c36387a803f67677840d6863349c3b7475c67d2');
  console.log('bsc/uniswap-v4 days=', c.length, c.length?`${d(c[0].date)} .. ${d(c[c.length-1].date)}`:'');
})();
