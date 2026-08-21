const fs=require('fs'),path=require('path'),axios=require('axios');
const KEY=fs.readFileSync(path.join('secrets','thegraph.key'),'utf8').trim();
const ID='Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ';
const EP=`https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${ID}`;
const d=(ts)=>new Date(ts*1000).toISOString().slice(0,10);
(async()=>{
  const q=`query{ poolDayDatas(orderBy:date, orderDirection:desc, first:3){ id pool date volumeUSD } }`;
  const r=await axios.post(EP,{query:q},{timeout:60000});
  const b=r.data;
  if(b.errors){console.log('ERR',JSON.stringify(b.errors).slice(0,500));return;}
  console.log('latest 3 global poolDayDatas (bsc/pancakeswap-v3):');
  for(const x of b.data.poolDayDatas) console.log('  ', x.id, d(x.date), x.volumeUSD);
  const q2=`query($p:String!){ pools(where:{id:$p}){ id createdAtTimestamp token0{id symbol} token1{id symbol} } }`;
  const r2=await axios.post(EP,{query:q2,variables:{p:'0x5968feacba91d55010975e0cfe8acfc32664ad33'}},{timeout:60000});
  console.log('sample pool meta:', JSON.stringify(r2.data));
})();
