/* ── adapt.js · L2 契约适配层（零依赖）──────────────────────────
   接口契约 → 规范化事实：空值口径（禁 0 兜底）、provenance 分类、
   指纹重算/比对（C-02）、字段级阈值判定、失败文案（未接入｜原因原文透传）。
   ─────────────────────────────────────────────────────────────── */
/* ═════════════════════════════════════════════════════════════
   统一空值口径：null/缺失 → 「—（未采集）」；真实 0 → 0。
   禁止「逻辑或 0」类兜底；禁止把缺失当 0；不硬编码业务常量。
   ═════════════════════════════════════════════════════════════ */
const DASH='—';
const TMO=12000;                 /* 单请求超时（实测 3002 单请求峰值 5~12s，5s 会整块误报；轮询仍 5s，靠 busy 防重叠） */
const SLOW_SEC=3600;             /* 接口 freshSec≥1h ⇒ 慢源（日更） */
const BACKOFF=[5,10,30];         /* 失败退避：最多 3 次后停 */
const MAX_RETRY=3;
function num(v){                 /* 缺失 → null；非数 → null（0 保留为 0） */
  if(v===null||v===undefined||v==='')return null;
  const n=typeof v==='number'?v:Number(v);
  return Number.isFinite(n)?n:null;
}
function pick(){                 /* 取第一个“有数”的（0 也算有数） */
  for(let i=0;i<arguments.length;i++){const n=num(arguments[i]);if(n!==null)return n;}
  return null;
}
function sumN(){                 /* 全缺失 ⇒ null（绝不兜成 0） */
  let any=false,tot=0;
  for(let i=0;i<arguments.length;i++){const n=num(arguments[i]);if(n!==null){any=true;tot+=n;}}
  return any?tot:null;
}
function show(v,sfx){const n=num(v);return n===null?DASH:n+(sfx===undefined?'':sfx);}
function miss(reason){return DASH+'（未采集：'+reason+'）';}   /* 字段级缺值文案 */
function esc(s){const t=(s===null||s===undefined)?'':String(s);return t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function fmtUsd(v){const n=num(v);return n===null?DASH:'$'+n.toFixed(2);}
function fmtPct(v){const n=num(v);return n===null?DASH:n+'%';}
function humanAge(sec){
  const s=num(sec);if(s===null||s<0)return DASH;
  if(s<60)return s+'秒';
  const m=Math.floor(s/60);if(m<60)return m+'分钟';
  const h=Math.floor(m/60);if(h<24)return h+'小时'+(m%60?' '+(m%60)+'分':'');
  const d=Math.floor(h/24);return d+'天'+(h%24?' '+(h%24)+'小时':'');
}
function bjTime(t){
  const d=new Date(t);if(isNaN(d.getTime()))return DASH;
  try{return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(d);}
  catch(e){return d.toISOString().slice(0,16).replace('T',' ')+' UTC';}
}
/* 按源阈值：接口 thresholds 优先；慢源用自身阈值；取不到 → 快源 30/180（不放松） */
function srcLimits(name,f){
  const t=(f&&typeof f.thresholds==='object'&&f.thresholds)?f.thresholds:null;
  const fs=num(t?t.freshSec:null),ds=num(t?t.deadSec:null);
  if(fs!==null&&ds!==null&&fs>=SLOW_SEC)return {freshMs:fs*1000,deadMs:Math.max(ds*1000,fs*1000)};
  return {freshMs:30*1000,deadMs:180*1000};
}
function srcStatus(sec,lim){
  const s=num(sec);if(s===null)return null;
  return s*1000<=lim.freshMs?'fresh':(s*1000<=lim.deadMs?'stale':'dead');
}
/* 失败文案：与「字段未采集」严格分开 */
function failText(label,r){
  if(!r)return label+'未知失败（无响应对象）';
  if(r.st==='notimpl')return label+'未接入（接口返回 404/501，见接口契约）';
  if(r.st==='badparam')return label+'参数错误（HTTP 400 E_BAD_PARAM）';
  if(r.st==='httperr')return label+'接口异常（HTTP '+r.code+'）';
  if(r.st==='timeout')return label+'接口异常（超时 '+(TMO/1000)+'s）';
  if(r.st==='neterr')return label+'接口异常（网络错误：'+esc(r.msg)+'）';
  if(r.st==='badjson')return label+'接口异常（响应非 JSON）';
  return label+'接口异常（未知状态）';
}
/* ══ provenance 消费（S3 核心口径） ══
   · provenance=production            → 正常显示，并展示 source（含行号）
   · provenance=staging_placeholder   → 灰显（class prov-unv）＋角标「未证（无生产出处）」
   · 字段名出现在 unverified_fields    → 同上灰显＋角标
   · value=null                       → 显 reason 原文（禁 0 / 禁默认值冒充） */
const PROV_UNV='未证（无生产出处）';
function provMeta(o,key,unverified){
  const keyUnv=(Array.isArray(unverified)?unverified:[]).indexOf(key)>=0;
  let p=null,src=null,rsn=null;
  if(o&&typeof o.provenance==='object'&&o.provenance){p=o.provenance.provenance;src=o.provenance.source;rsn=o.provenance.reason;}
  else if(o&&typeof o.provenance==='string'){p=o.provenance;src=(o.source===undefined?null:o.source);rsn=null;}
  const isUnv=(p==='staging_placeholder')||(p!=='production'&&keyUnv===true);
  return {p:p,unverified:isUnv,src:src,reason:rsn};
}
function provBadge(m){
  if(m.unverified)return '<span class="bprov" data-flag="provenance" data-provenance="'+esc(String(m.p||'staging_placeholder'))+'" title="'+esc(String(m.reason||'no_production_source'))+'">'+PROV_UNV+'</span>';
  if(m.p==='production')return '<span class="bprov prod" data-flag="provenance" data-provenance="production" title="'+esc(String(m.src||''))+'">已证 · 源 '+esc(String(m.src===undefined||m.src===null?'未下发':m.src))+'</span>';
  return '';
}
function reasonTag(o){
  const r=(o&&o.reason!==undefined&&o.reason!==null&&o.reason!=='')?String(o.reason):'接口未给 reason';
  return '<div class="meta" data-flag="null-reason" data-reason="'+esc(r)+'">reason 原文：'+esc(r)+'</div>';
}
function identityProvHtml(d){
  const pv=(d&&d.provenance&&typeof d.provenance==='object')?d.provenance:{};
  const unv=(d&&Array.isArray(d.unverified_fields))?d.unverified_fields:[];
  const keys=['strategy_id','name','status','param_table_version'];
  return '<div class="meta" style="margin-top:3px" data-flag="identity-prov">标识字段出处：'
   +keys.map(function(k){
      const m=provMeta({provenance:pv[k]},k,unv);
      const body=(m.unverified?(''+k):(k+(m.src?(' · 源 '+esc(String(m.src))):' · 源未下发')));
      return '<span class="'+(m.unverified?'prov-unv':'')+'" data-field="'+k+'" data-provenance="'+esc(String(m.p||'staging_placeholder'))+'">'+body+'</span>'+provBadge(m);
    }).join(' ｜ ')+'</div>';
}
/* ═══ 新增 3 块（接口未接入 → 契约兜底文案；禁空白、禁伪造数字） ═══ */
const FALLBACK={
  batch:'批次进度未接入（见契约 C-05）',
  funnel:'漏斗未接入（见契约 C-06）',
  verdict:'判词索引未接入（见契约 C-07）',
  card:'策略卡未接入（见契约 C-02）',
  list:'无策略记录（策略清单未接入，见契约 C-01）'
};
/* ═══ 策略面板（只读）：15 字段 5 组。仅结构（键/分组/单位元数据）内置；
       数值、来源、冻结标记一律取接口字段（不硬编码任何业务常量）。 ═══ */
const GROUPS=['Ⅰ 账户与总额','Ⅱ 资金档','Ⅲ 选池','Ⅳ 区间与执行','Ⅴ 结算'];
const FIELDS=[
 {k:'account.principal_cap_usd',g:0,u:'USD'},
 {k:'strategy.drawdown_halt_usd',g:0,u:'USD'},
 {k:'strategy.principal_cap_usd_per_position',g:1,u:'USD',note:'须恰等单笔上限'},
 {k:'strategy.principal_cap_usd_per_round',g:1,u:'USD'},
 {k:'strategy.notional_per_pool_usd',g:1,u:'USD'},
 {k:'strategy.bootstrap_cap_usd',g:1,u:'USD'},
 {k:'selection.pool_count_max',g:2,u:'个'},
 {k:'selection.freshness_max_min',g:2,u:'分钟'},
 {k:'selection.annualized_min',g:2,u:'%'},
 {k:'selection.k_min',g:2,u:'倍'},
 {k:'selection.rank_key',g:2,u:'枚举'},
 {k:'range.half_width_price',g:3,u:'%'},
 {k:'exit.out_of_band_action',g:3,u:'枚举'},
 {k:'exec.poll_interval_s',g:3,u:'秒'},
 {k:'settle.profit_share_ratio',g:4,u:'比例'}
];
/* 本地重算用 SHA-256（无外部依赖，离线可用） */
function sha256(msg){
  const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  let H=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const u8=unescape(encodeURIComponent(msg)),len=u8.length,b=[];
  for(let i=0;i<len;i++)b.push(u8.charCodeAt(i)&255);
  b.push(128);
  while(b.length%64!==56)b.push(0);
  const bits=len*8;
  b.push(0,0,0,0,(bits>>>24)&255,(bits>>>16)&255,(bits>>>8)&255,bits&255);
  const rr=function(x,n){return (x>>>n)|(x<<(32-n));};
  for(let j=0;j<b.length;j+=64){
    const w=[];
    for(let i=0;i<64;i++)w.push(0);
    for(let i=0;i<16;i++)w[i]=(b[j+i*4]<<24)|(b[j+i*4+1]<<16)|(b[j+i*4+2]<<8)|b[j+i*4+3];
    for(let i=16;i<64;i++){
      const s0=rr(w[i-15],7)^rr(w[i-15],18)^(w[i-15]>>>3);
      const s1=rr(w[i-2],17)^rr(w[i-2],19)^(w[i-2]>>>10);
      w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0;
    }
    let a=H[0],bb=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
    for(let i=0;i<64;i++){
      const S1=rr(e,6)^rr(e,11)^rr(e,25);
      const ch=(e&f)^((~e)&g);
      const t1=(h+S1+ch+K[i]+w[i])>>>0;
      const S0=rr(a,2)^rr(a,13)^rr(a,22);
      const mj=(a&bb)^(a&c)^(bb&c);
      const t2=(S0+mj)>>>0;
      h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=bb;bb=a;a=(t1+t2)>>>0;
    }
    H=[(H[0]+a)>>>0,(H[1]+bb)>>>0,(H[2]+c)>>>0,(H[3]+d)>>>0,(H[4]+e)>>>0,(H[5]+f)>>>0,(H[6]+g)>>>0,(H[7]+h)>>>0];
  }
  return H.map(function(x){return ('00000000'+x.toString(16)).slice(-8);}).join('');
}
/* ══ N3 指纹口径对齐：本地重算 = 契约 C-02 写死算法 ══
   键名单 = 本页 15 字段（与 CT C-02 fields[].key 同源）；key=value；
   按 key 字典序（ASCII）排序；'\n' 连接；UTF-8；sha256 hex。
   比对对象 = 接口 card_fingerprint_sha256（同键名单同算法）。 */
function rLocalFp(d){
  const map={};
  (d&&Array.isArray(d.fields)?d.fields:[]).forEach(function(x){if(x&&x.key)map[String(x.key)]=x;});
  const ks=FIELDS.map(function(f){return f.k;}).sort(function(a,b){return a<b?-1:(a>b?1:0);});
  if(!ks.length)return null;
  try{
    return sha256(ks.map(function(k){
      const o=map[k];
      const v=(o===undefined||o.value===undefined||o.value===null)?'null':String(o.value);
      return k+'='+v;
    }).join('\n'));
  }catch(e){return null;}
}
/* A(v1.2)：比较范围显式化。card_fingerprint_sha256 契约为全量 64 位 hex ⇒ 全量逐位比对；
   若接口只下发短前缀（<本地长度），退化为前缀比较且文案必须如实写明「仅比较前 N 位」。*/
function fpCmp(cf,loc){
  if(cf===null||loc===null)return null;
  const n=Math.min(cf.length,loc.length);
  return {same:cf.slice(0,n)===loc.slice(0,n),full:(cf.length===loc.length),n:n};
}
function cmpScope(cf,loc){
  const c=fpCmp(cf,loc);
  if(c===null)return '比对范围：不可比';
  return c.full?('比对范围：全量 '+c.n+' 位 hex 逐位比对')
               :('比对范围：仅前 '+c.n+' 位前缀（接口只下发 '+cf.length+' 位，未提供完整指纹）');
}
function fpLine(d){
  const api=(d&&typeof d.fingerprint_match==='boolean')?d.fingerprint_match:null;
  const loc=rLocalFp(d);
  const cf=(d&&d.card_fingerprint_sha256)?String(d.card_fingerprint_sha256).toLowerCase():null;
  let locTxt;
  const cmp=fpCmp(cf,loc);
  if(loc===null)locTxt='本地重算不可用（fields 名单缺失 ⇒ 不视为一致）';
  else if(cf===null)locTxt='卡指纹未下发（card_fingerprint_sha256 缺）⇒ 本地重算 '+loc.slice(0,8)+'… 无处比对，不视为一致';
  else if(cmp.same)locTxt='本地重算 '+loc.slice(0,8)+'… 与接口卡指纹'+(cmp.full?('逐位一致（全量 '+cmp.n+' 位 hex 逐位比较）'):('前缀一致（仅比较前 '+cmp.n+' 位，接口未提供完整指纹）'))+'（口径已对齐 C-02）';
  else locTxt='本地重算 '+loc.slice(0,8)+'… ≠ 接口卡指纹 '+cf.slice(0,8)+'…（'+cmpScope(cf,loc)+' ⇒ 口径不一致，须查键名单/算法）';
  if(api===false)return {cls:'bad',txt:'❌ 参数已漂移：与预注册指纹不一致（禁止据此上线）· '+locTxt};
  if(api===true){
    const mis=(cf!==null&&loc!==null&&!fpCmp(cf,loc).same);
    return {cls:mis?'warn':'ok',txt:(mis?'⚠️ ':'✅ ')+'接口判定与预注册一致（fingerprint_match=true）· '+locTxt};
  }
  return {cls:'neutral',txt:'指纹比对未采集（fingerprint_match 缺，契约 C-02）· '+locTxt};
}
/* ══ 字段级红/黄框：阈值一律取接口；未下发 ⇒ 明示「阈值未下发」，禁硬编码 ══ */
function fieldCheck(o){
  const th=(o&&typeof o.thresholds==='object'&&o.thresholds)?o.thresholds:(o&&typeof o.threshold==='object'&&o.threshold?o.threshold:null);
  const iv=(o&&typeof o.invariant==='object'&&o.invariant)?o.invariant:(o&&typeof o.check==='object'&&o.check?o.check:null);
  const rule=th||iv;
  if(!rule)return {cls:'',txt:'<span class="vthr" data-fallback="阈值未下发">阈值未下发（批次 B4）⇒ 不做红/黄框判定</span>'};
  const n=num(o.value);
  const kind=String(rule.kind||rule.op||'校验');
  const rt=rule.desc?esc(String(rule.desc)):(esc(kind)+(rule.value!==undefined?' '+esc(String(rule.value)):''));
  const lv=(String(rule.level||rule.severity||'').toLowerCase()==='warn')?'vwarn':'vbad';
  let bad=null;
  if(rule.equals!==undefined)bad=(String(o.value)!==String(rule.equals));
  else if(rule.max!==undefined&&n!==null)bad=(n>num(rule.max));
  else if(rule.min!==undefined&&n!==null)bad=(n<num(rule.min));
  else if(Array.isArray(rule.enum_list)&&o.value!==null&&o.value!==undefined)bad=(rule.enum_list.map(String).indexOf(String(o.value))<0);
  if(bad===true)return {cls:lv,txt:'<span class="'+lv+'" data-flag="threshold-violation">'+(lv==='vbad'?'🔴':'⚠️')+' 违反：'+rt+'（阈值来自接口）</span>'};
  if(bad===false)return {cls:'',txt:'<span class="vok">✅ 满足：'+rt+'（阈值来自接口）</span>'};
  return {cls:'',txt:'<span class="meta">校验基准已下发但本值不可判（'+rt+'）</span>'};
}
function needCeo(o){
  if(o.frozen!==true)return '<span class="vwarn" data-flag="ceo-sign">⚠️ 未签发（frozen≠true）⇒ 须 CEO 签</span>';
  const by=o.frozen_by?String(o.frozen_by).toUpperCase():'';
  if(by.indexOf('CEO')<0)return '<span class="vwarn" data-flag="ceo-sign">⚠️ 签发人非 CEO（frozen_by='+(o.frozen_by?esc(String(o.frozen_by)):'未下发')+'）⇒ 须 CEO 签</span>';
  return '';
}
function signedBadge(o){
  if(o.signed===true)return '<span class="vok">✅ 已签（signed:true）</span>';
  if(o.signed===false)return '<span class="unsig" data-flag="unsigned">&lt;UNSIGNED&gt; 未签（signed:false）</span>';
  return '';
}
/* ══ 成本四项（契约 C-02 / 设计 Δ-1）：null ⇒ 4 行 —（未采集）+ 水印，不省略不落 0 ══ */
const COST=[['cost.fees_usd','fees_usd','手续费'],['cost.boundary_pnl_usd','boundary_pnl_usd','边界盈亏'],['cost.entry_fee_usd','entry_fee_usd','入场费'],['cost.gas_usd','gas_usd','Gas']];
/* ══ FR-5-03 补充口径行（min_pools_for_verdict）：值只取接口；依据行作静态注记 ══ */
const SUP_KEY='selection.min_pools_for_verdict';
const SUP_SRC='PREREG-PAPER7v3-2026-09-17.md:101';
const SUP_SRC_MORE='PREREG-PAPER7v3-2026-09-17.md:171 / PREREG-PAPER7v3-2026-09-17.md:304';
function mismatch(d){
  const loc=rLocalFp(d);
  const cf=(d&&d.card_fingerprint_sha256)?String(d.card_fingerprint_sha256):null;
  if(loc===null)return miss('无法本地重算（fields 名单缺失）');
  return '本地重算摘要 '+loc.slice(0,8)+'…'+(cf?(' ≠ 接口卡指纹 '+cf.slice(0,8)+'…（'+cmpScope(cf,loc)+'）'):'（接口卡指纹未下发）')+'（明细需后端下发逐字段哈希）';
}
function fcv(r){if(r.st==='ok')return '';return failText('接口',r);}

export { DASH, TMO, SLOW_SEC, BACKOFF, MAX_RETRY, num, pick, sumN, show, miss, esc, fmtUsd, fmtPct,
  humanAge, bjTime, srcLimits, srcStatus, failText, PROV_UNV, provMeta, provBadge, reasonTag,
  identityProvHtml, FALLBACK, GROUPS, FIELDS, sha256, rLocalFp, fpCmp, cmpScope, fpLine,
  fieldCheck, needCeo, signedBadge, COST, SUP_KEY, SUP_SRC, SUP_SRC_MORE, mismatch, fcv };
