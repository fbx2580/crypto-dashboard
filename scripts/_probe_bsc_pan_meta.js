const fs=require('fs'),path=require('path'),axios=require('axios');
const KEY=fs.readFileSync(path.join('secrets','thegraph.key'),'utf8').trim();
const d=(ts)=>new Date(ts*1000).toISOString().slice(0,10);
const ID='Hv1GncLY5docZoGtXjo4kwbTvxm3MAhVZqBZE4sUT9eZ';
const EP=`https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${ID}`;
(async()=>{
  // meta
  const qm=`query{ _meta{ block{ number } hasIndexingErrors deployment } }`;
  const r=await axios.post(EP,{query:qm},{timeout:60000});
  console.log('_meta:', JSON.stringify(r.data));
  // latest poolHourDatas
  const qh=`query{ poolHourDatas(orderBy:periodStartUnix, orderDirection:desc, first:3){ id pool periodStartUnix volumeUSD } }`;
  const rh=await axios.post(EP,{query:qh},{timeout:60000});
  console.log('poolHourDatas fields resp:', JSON.stringify(rh.data).slice(0,400));
})();
