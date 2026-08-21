const fs=require('fs'),path=require('path'),axios=require('axios');
const KEY=fs.readFileSync(path.join('secrets','thegraph.key'),'utf8').trim();
const d=(ts)=>new Date(ts*1000).toISOString().slice(0,10);
const IDs=[
  '78EUqzJmEVJsAKvWghn7qotf9LVGqcTQxJhT5z84ZmgJ',
  'ChmxqA9bX71cB2cQTRRULbWUBKoMRk7oh3JnpZShDQ2V',
];
(async()=>{
  for(const id of IDs){
    const EP=`https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
    try{
      const q=`query{ poolDayDatas(orderBy:date, orderDirection:desc, first:2){ id pool date volumeUSD } }`;
      const r=await axios.post(EP,{query:q},{timeout:60000});
      const b=r.data;
      if(b.errors){console.log(id,'ERR',JSON.stringify(b.errors).slice(0,200));continue;}
      console.log(id, '=>', (b.data.poolDayDatas||[]).map(x=>`${d(x.date)} ${x.id.slice(0,12)}`).join(' | '));
      // also test a known sample pool
      const q2=`query($p:String!){ poolDayDatas(where:{pool:$p}, orderBy:date, orderDirection:desc, first:1){ date volumeUSD } }`;
      const r2=await axios.post(EP,{query:q2,variables:{p:'0x5968feacba91d55010975e0cfe8acfc32664ad33'}},{timeout:60000});
      const b2=r2.data;
      if(b2.errors){console.log('  sample ERR',JSON.stringify(b2.errors).slice(0,200));}
      else if(b2.data.poolDayDatas.length) console.log('  sample 0x5968 latest:', d(b2.data.poolDayDatas[0].date));
      else console.log('  sample 0x5968: no day data');
    }catch(e){console.log(id,'HTTP',e.response?e.response.status:e.message);}
  }
})();
