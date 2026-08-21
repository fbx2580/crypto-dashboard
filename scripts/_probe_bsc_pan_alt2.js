const fs=require('fs'),path=require('path'),axios=require('axios');
const KEY=fs.readFileSync(path.join('secrets','thegraph.key'),'utf8').trim();
const d=(ts)=>new Date(ts*1000).toISOString().slice(0,10);
const IDs=[
  ['78EUqzJmEVJsAKvWghn7qotf9LVGqcTQxJhT5z84ZmgJ','78EU...'],
  ['ChmxqA9bX71cB2cQTRRULbWUBKoMRk7oh3JnpZShDQ2V','Chmxq...'],
];
const Q=`query{ __type(name:"Query"){ fields{ name } } }`;
(async()=>{
  for(const [id,label] of IDs){
    const EP=`https://gateway.thegraph.com/api/${KEY}/subgraphs/id/${id}`;
    try{
      const r=await axios.post(EP,{query:Q},{timeout:60000});
      const b=r.data;
      if(b.errors){console.log(label,'ERR',JSON.stringify(b.errors).slice(0,200));continue;}
      const fields=(b.data.__type.fields||[]).map(f=>f.name);
      console.log(label,'Query fields:', fields.join(', '));
    }catch(e){console.log(label,'HTTP',e.response?e.response.status:e.message);}
  }
})();
