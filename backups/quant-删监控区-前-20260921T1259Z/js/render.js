/* ── render.js · L3 纯渲染层 ────────────────────────────────────
   入参＝接口载荷/规范化事实，出参＝HTML 字符串；不触碰 DOM、不发请求。
   缺失一律「—（未采集：原因）」，禁编 0；provenance 灰显「未证（无生产出处）」。
   ─────────────────────────────────────────────────────────────── */
import { DASH, esc, num, pick, sumN, show, miss, humanAge, bjTime, srcLimits, srcStatus,
  provMeta, provBadge, reasonTag, identityProvHtml, FALLBACK, GROUPS, FIELDS, COST,
  SUP_KEY, SUP_SRC, SUP_SRC_MORE, fieldCheck, signedBadge, needCeo } from './adapt.js';
import { S } from './state.js';
/* ═══ 老页 9 块渲染（字段名按真实接口，不照抄假设） ═══ */
function rProcs(v){
  const list=Array.isArray(v.procs)?v.procs:[];
  if(!list.length)return '<div class="na" data-fallback="数据缺失兜底">进程状态未知（监控接口未响应或 procs 为空）</div>';
  return list.map(function(p){
    const ok=p&&p.status==='alive';
    const up=(p&&p.uptime!==undefined&&p.uptime!==null)?' ↑'+esc(p.uptime):'';
    const pid=(p&&num(p.pid)!==null)?'PID:'+num(p.pid):'PID:'+DASH;
    return '<div class="proc"><span class="s '+(ok?'ok':'bad')+'"></span>'
      +'<span style="flex:1">'+esc(p?p.name:DASH)+'</span>'
      +'<span class="meta">'+(ok?(pid+up):'❌ 未运行（'+(p?esc(p.status):DASH)+'）')+'</span></div>';
  }).join('');
}
function rAlerts(dq){
  const dl=num((dq.checks&&dq.checks.alerts)?dq.checks.alerts.delay:null);
  let html='';
  if(dl!==null)html+='<div class="meta">告警源「异动」最近事件 '+humanAge(dl)+'前（delay 字段）</div>';
  else html+='<div class="na" data-fallback="数据缺失兜底">告警源延迟未采集（checks.alerts.delay 缺失 → 无法判断是否为历史告警）</div>';
  const list=Array.isArray(dq.alerts)?dq.alerts.filter(function(a){return !(a&&a.resolved);}):null;
  if(list===null)return html+'<div class="na" data-fallback="数据缺失兜底">告警列表未采集（data-quality 未返回 alerts 数组；查询窗口/源未证）</div>';
  if(!list.length)return html+'<div style="color:var(--gr);font-size:10px">✅ 无未解决告警（源：data-quality alerts）</div>';
  html+=list.slice(0,5).map(function(a){
    const lv=(a&&a.level)?String(a.level):null;
    const cls=lv==='critical'?'p0':lv==='warn'||lv==='warning'?'p1':'';
    const errs=(a&&Array.isArray(a.errors))?a.errors.filter(Boolean):[];
    return '<div class="alert '+cls+'"><div style="font-weight:bold">'+(lv==='critical'?'🔴':'⚠️')+' '+esc(a&&a.message?a.message:DASH)+'</div>'
      +(a&&a.time?'<div class="meta">'+bjTime(a.time)+' 北京</div>':'<div class="meta">时间未采集</div>')
      +(errs.length?'<div class="meta" style="color:var(--rd)">'+errs.map(esc).join('<br>')+'</div>':'')
      +(a&&a.fix?'<div class="meta">💡 '+esc(a.fix)+'</div>':'')+'</div>';
  }).join('');
  return html;
}
function rDatavol(v){
  const V=(v.volumes&&typeof v.volumes==='object')?v.volumes:{};
  const A=(v.archVolumes&&typeof v.archVolumes==='object')?v.archVolumes:{};
  const DB=(v.dbStats&&typeof v.dbStats==='object')?v.dbStats:{};
  const items=[
    {n:'金十',t:pick(DB._jin10_db,V.jin10),d:pick(DB._jin10_today)},
    {n:'RSS',t:pick(DB._rss_db,sumN(V.rss,A.news)),d:pick(DB._rss_today)},
    {n:'鲸鱼',t:pick(DB.whale_transfers,sumN(V.whale,A.whale)),d:pick(DB._whale_today)},
    {n:'ETH',t:pick(DB.addresses,V.eth),d:pick(DB._eth_today)}
  ];
  if(!Object.keys(DB).length&&!Object.keys(V).length&&!Object.keys(A).length)
    return '<div class="na" data-fallback="数据缺失兜底">行数未采集（monitor 未返回 volumes/dbStats/archVolumes 任一字段）</div>';
  return items.map(function(i){
    return '<div class="dv-item">'+i.n+' <b>'+(i.t===null?DASH:i.t)+'</b>条'
      +' <span style="color:var(--cy);font-size:9px">+'+(i.d===null?DASH:i.d)+' 今日</span></div>';
  }).join('');
}
function rMkt(v){
  const m=v.marketSnapshot;
  if(!m||typeof m!=='object')return '<div class="na" data-fallback="数据缺失兜底">无数据（monitor 未返回 marketSnapshot 上游字段）</div>';
  const b=m.btc?m.btc:{},e=m.eth?m.eth:{};
  const pr=function(x){const n=num(x);return n===null?DASH:(n>=1000?'$'+(n/1000).toFixed(1)+'k':'$'+n.toFixed(2));};
  const ch=function(x){const n=num(x);return n===null?DASH:(n>=0?'+':'')+n.toFixed(2)+'%';};
  const cu=function(x){const n=num(x);return n===null?'':(n>=0?'up':'dn');};
  const dom=num(m.btcDominance),cap=num(m.totalMarketCap);
  return '<div class="mk">'
    +'<div class="it"><div class="v">'+pr(b.price)+'</div><div class="l">BTC <span class="'+cu(b.change24h)+'">'+ch(b.change24h)+'</span></div></div>'
    +'<div class="it"><div class="v">'+pr(e.price)+'</div><div class="l">ETH <span class="'+cu(e.change24h)+'">'+ch(e.change24h)+'</span></div></div>'
    +'<div class="it"><div class="v">'+(dom===null?DASH:dom.toFixed(1)+'%')+'</div><div class="l">BTC.D</div></div>'
    +'<div class="it"><div class="v">'+(cap===null?DASH:'$'+(cap/1e12).toFixed(2)+'T')+'</div><div class="l">总市值</div></div></div>'
    +'<div class="meta" style="margin-top:4px">时间 '+bjTime(m.updated)+' 北京 · 缺失显示 '+DASH+'（不当 0）</div>';
}
function rFresh(v){
  const list=Array.isArray(v.freshness)?v.freshness:null;
  if(list===null)return '<div class="na" data-fallback="数据缺失兜底">新鲜度未知（monitor 未返回 freshness 数组）</div>';
  if(!list.length)return '<div class="na" data-fallback="数据缺失兜底">新鲜度未知（freshness 为空数组）</div>';
  return list.map(function(f){
    const nm=f?esc(f.name):DASH;
    const s=num(f?f.delay:null);
    if(s===null)return '<div class="fbar"><div class="lb"><span>'+nm+'</span><i>'+miss('无 delay 字段')+'</i></div></div>';
    const lim=srcLimits(f?f.name:null,f);
    const st=srcStatus(s,lim);
    const max=st==='fresh'?30:st==='stale'?180:600;
    const pct=Math.min(100,s/max*100);
    const cls=st==='fresh'?'ok':st==='stale'?'warn':'bad';
    const col=st==='fresh'?'var(--gr)':st==='stale'?'var(--yl)':'var(--rd)';
    const txt=st==='fresh'?'正常':st==='stale'?'滞后':'已停更';
    const apiSt=(f&&f.status)?esc(f.status):'接口未给 status';
    return '<div class="fbar"><div class="lb"><span>'+nm+'</span>'
      +'<i style="color:'+col+'">'+txt+' · '+humanAge(s)+'前 · 阈值 '+Math.round(lim.freshMs/1000)+'s/'+Math.round(lim.deadMs/1000)+'s · 接口状态 '+apiSt+'</i>'
      +'</div><div class="track"><div class="fill '+cls+'" style="width:'+pct.toFixed(1)+'%"></div></div></div>';
  }).join('');
}
function rQuality(dq){
  const c=(dq.checks&&typeof dq.checks==='object')?dq.checks:null;
  if(c===null)return '<div class="na" data-fallback="数据缺失兜底">质量指标未就绪（data-quality 未返回 checks）</div>';
  const names={jin10:'金十',rss:'RSS',whale:'鲸鱼',eth:'ETH',alerts:'异动',market_snapshot:'快照',data_quality:'质量',alerts_log:'告警'};
  const keys=Object.keys(c);
  if(!keys.length)return '<div class="na" data-fallback="数据缺失兜底">质量指标未就绪（checks 为空）</div>';
  let html='<div class="meta" style="grid-column:1/-1">总体 '+show(dq.overall_score,'%')+' · 状态 '+esc(dq.status===undefined?DASH:dq.status)
    +' · 汇总 ok='+show(dq.counts?dq.counts.ok:null)+' warn='+show(dq.counts?dq.counts.warn:null)
    +' error='+show(dq.counts?dq.counts.error:null)+' dead='+show(dq.counts?dq.counts.dead:null)+'</div>';
  html+=keys.map(function(k){
    const v=c[k]||{};
    const sc=num(v.score);
    const col=sc===null?'var(--mut)':sc>=80?'var(--gr)':sc>=50?'var(--yl)':'var(--rd)';
    const d=num(v.delay);
    const errN=Array.isArray(v.errors)?v.errors.length:null;
    const tip=v.diagnosis?(' title="诊断：'+esc(v.diagnosis)+'"'):'';
    return '<div class="qb"'+(v.diagnosis?' style="cursor:help"':'')+tip+'><div class="v" style="color:'+col+'">'+(sc===null?DASH:sc+'%')+'</div>'
      +'<div class="n">'+(names[k]||esc(k))+'</div>'
      +'<div class="n">'+(d===null?miss('无 delay'):humanAge(d)+'前')+'</div>'
      +(errN===null?'':'<div class="n" style="color:var(--rd)">'+errN+' 个问题</div>')+'</div>';
  }).join('');
  return html;
}
function rHealth(dc){
  const srcs=(dc&&typeof dc==='object')?dc.sources:null;
  if(!Array.isArray(srcs))return '<div class="na" data-fallback="数据缺失兜底">源状态未知（datacenter 未返回 sources 数组）</div>';
  if(!srcs.length)return '<div class="na" data-fallback="数据缺失兜底">源状态未知（sources 为空数组）</div>';
  return srcs.map(function(s){
    const ok=(s&&s.ok===true)?'🟢':(s&&s.ok===false)?'🔴':DASH;
    const last=(s&&s.lastSync)?esc(s.lastSync):miss('无 lastSync');
    const st=(s&&s.status)?esc(s.status):miss('无 status');
    return '<div class="row"><span>'+ok+' '+esc(s&&s.name?s.name:DASH)+'</span>'
      +'<span class="meta">状态 '+st+' · 同步 '+last+'</span></div>';
  }).join('');
}
function rKline(dc){
  const cv=(dc&&dc.coverage&&dc.coverage.kline)?dc.coverage.kline:null;
  if(cv===null)return '<div class="na" data-fallback="数据缺失兜底">覆盖数未采集（datacenter 未返回 coverage.kline）</div>';
  const pct=num(cv.pct),cached=num(cv.cached),target=num(cv.target);
  const col=pct===null?'var(--mut)':pct>70?'var(--gr)':pct>40?'var(--yl)':'var(--rd)';
  return '<div style="text-align:center;font-size:22px;font-weight:bold;color:'+col+'">'+(pct===null?DASH:pct+'%')+'</div>'
    +'<div style="text-align:center" class="meta">已缓存 '+show(cached)+' / 目标 '
    +(target===null?miss('后端未提供 target，前端不写死'):target)+' 币</div>'
    +'<div class="meta" style="text-align:center">注：target 一律取接口字段；无日线池数（19 池已知不补）未在 datacenter 返回 → '+miss('coverage 无该字段')+'</div>';
}
function rArchive(v,tag){
  const a=(v&&typeof v.archive==='object'&&v.archive)?v.archive:null;
  if(a===null)return '<div class="na" data-fallback="数据缺失兜底">无归档记录（未返回 archive 字段；归档目录可能为空或未挂载）</div>';
  const keys=Object.keys(a);
  if(!keys.length)return '<div class="na" data-fallback="数据缺失兜底">无归档记录（archive 为空对象；目录为空或未挂载）</div>';
  return keys.map(function(k){
    const o=a[k]||{};
    return '<div class="row"><span class="k">'+esc(k)+'</span>'
      +'<span class="meta">'+show(o.total,'条')+' / '+show(o.files,'天')+' · 源 '+tag+'</span></div>';
  }).join('');
}
function rBatch(j){
  const d=(j&&typeof j.data==='object'&&j.data)?j.data:null;
  if(d===null)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.batch+'<br>原因：响应 data 为 null'+(j&&j.reason?'，reason='+esc(j.reason):'（未给 reason）')+'</div>';
  const list=Array.isArray(d.batches)?d.batches:null;
  if(list===null||!list.length)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.batch+'<br>原因：data.batches 缺失或为空</div>';
  const col={done:'var(--gr)',doing:'var(--cy)',blocked:'var(--rd)',todo:'var(--mut)'};
  const zh={done:'完成',doing:'进行中',blocked:'阻塞',todo:'待开始'};
  let html='<div class="meta" style="margin-bottom:4px">当前批次：<b style="color:var(--cy)">'+esc(d.current===undefined?DASH:d.current)+'</b></div>';
  html+=list.map(function(b){
    const st=(b&&b.state)?String(b.state):null;
    const c=col[st]?col[st]:'var(--mut)';
    const t=zh[st]?zh[st]:miss('未知 state'+(st?'='+esc(st):''));
    return '<div class="row"><span class="k">'+esc(b&&b.id?b.id:DASH)+' '+esc(b&&b.title?b.title:DASH)+'</span>'
      +'<span class="meta" style="color:'+c+'">'+t
      +(b&&b.exit_criteria?' · 出口判据：'+esc(b.exit_criteria):'')
      +(st==='blocked'?(b&&b.reason?' · 原因：'+esc(b.reason):' · 原因未给（契约要求 blocked 必带 reason）'):'')+'</span></div>';
  }).join('');
  return html;
}
function rFunnel(j){
  const d=(j&&typeof j.data==='object'&&j.data)?j.data:null;
  if(d===null)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.funnel+'<br>原因：响应 data 为 null'+(j&&j.reason?'，reason='+esc(j.reason):'')+'</div>';
  const st=Array.isArray(d.stages)?d.stages:null;
  if(st===null||!st.length)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.funnel+'<br>原因：data.stages 缺失或为空</div>';
  let mx=null;
  st.forEach(function(s){const n=num(s?s.count:null);if(n!==null&&(mx===null||n>mx))mx=n;});
  if(mx===null||mx<=0)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.funnel+'<br>原因：stages 计数全缺失（'+miss('count 为 null')+'）</div>';
  S.sieveN=num(st[st.length-1]?st[st.length-1].count:null);
  let html=st.map(function(s){
    const n=num(s?s.count:null);
    const w=n===null?0:Math.max(2,n/mx*100);   /* 条形宽度为展示比例；计数本身缺失时不画满条 */
    return '<div class="stage"><span style="width:96px">'+esc(s&&s.name?s.name:DASH)+'</span>'
      +'<span class="bar"><i style="width:'+w.toFixed(1)+'%;background:var(--blue)"></i></span>'
      +'<b style="min-width:80px;text-align:right">'+(n===null?miss('count'):n.toLocaleString('en-US'))+'</b></div>';
  }).join('');
  const ob=d.observation;
  if(ob&&typeof ob==='object'){
    const on=num(ob.count);
    html+='<div class="row" style="margin-top:4px"><span class="k">'+esc(ob.name?ob.name:'观察名单')+'</span>'
      +'<span class="meta">'+(on===null?miss('count'):on.toLocaleString('en-US')+' 条')+(ob.reason?' · 原因：'+esc(ob.reason):'')+'</span></div>';
  }else html+='<div class="row"><span class="k">观察名单</span><span class="meta">'+miss('data.observation（含 reason）')+'</span></div>';
  return html;
}
function rVerdict(j){
  const list=(j&&Array.isArray(j.data))?j.data:null;
  if(list===null)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.verdict+'<br>原因：响应 data 不是数组'+(j&&j.reason?'，reason='+esc(j.reason):'')+'</div>';
  if(!list.length)return '<div class="na" data-fallback="数据缺失兜底">'+FALLBACK.verdict+'<br>原因：判词列表为空（'+miss('data: []')+'，源：判词索引）</div>';
  return '<table><tr><th>日期</th><th>判词</th><th>判者</th><th>sha256</th></tr>'
    +list.map(function(v){
      const h=(v&&(v.verdict_doc_sha256||v.sha256))?String(v.verdict_doc_sha256||v.sha256).slice(0,8):null;
      return '<tr><td>'+(v&&v.date?esc(v.date):DASH)+'</td>'
        +'<td>'+esc(v&&v.title?v.title:DASH)+'<div class="meta">'+esc(v&&v.verdict_id?v.verdict_id:DASH)+'</div></td>'
        +'<td>'+(v&&v.judge?esc(v.judge):miss((v&&v.judge_reason)?String(v.judge_reason):'judge'))+'</td>'
        +'<td><code>'+(h===null?miss('sha256'):h)+'</code></td></tr>';
    }).join('')+'</table>';
}
/* ── 策略卡：头部 + 15 字段 5 组（值/单位/来源/冻结标记） ── */
function rCardHead(d,root){
  const ga=(d&&d.generated_at)?d.generated_at:((root&&root.generated_at)?root.generated_at:null);
  const pre=(d&&d.prereg_sha256)?String(d.prereg_sha256).slice(0,8):null;
  const fp=(d&&d.card_fingerprint_sha256)?String(d.card_fingerprint_sha256).slice(0,8):null;
  return '策略 <b style="color:var(--cy)">'+esc(d&&d.strategy_id?d.strategy_id:DASH)+'</b>'
   +' · 参数表版本 '+esc(d&&d.param_table_version?d.param_table_version:miss('param_table_version'))
   +' · 预注册指纹 <code>'+(pre===null?miss('prereg_sha256'):pre)+'</code>'
   +' · 卡指纹 <code>'+(fp===null?miss('card_fingerprint_sha256'):fp)+'</code>'
   +' · 生成时间 '+bjTime(ga)+' 北京'
   +' · <span style="color:var(--yl)">只读</span>'
   +((d&&d.signed===false)?' · <span class="unsig" data-flag="unsigned">&lt;UNSIGNED&gt; 未签（signed:false，禁洗成已签）</span>':'')
   +identityProvHtml(d);
}
function costHtml(d){
  const cb=(d&&Array.isArray(d.cost_breakdown))?d.cost_breakdown:null;
  const map={};(cb||[]).forEach(function(x){if(x&&x.key)map[String(x.key)]=x;});
  let incomplete=(cb===null||cb.length!==4);
  const rows=COST.map(function(c){
    const key=c[0],o=map[c[1]];
    const sg=!!(o&&o.signed===true),az=!!(o&&o.is_always_zero===true);
    const v=(o&&o.value!==undefined)?o.value:null;
    if(!sg||az||v===null)incomplete=true;
    const val=(v===null)?miss((o&&o.reason)?String(o.reason):'成本值未采集（契约 C-02）'):fmtVal(o,'');
    return '<tr data-field="'+key+'" data-flag="signed" data-signed="'+(o?String(sg):'missing')+'">'
      +'<td>'+c[2]+'<div class="meta"><code>'+key+'</code></div></td>'
      +'<td class="fval">'+val+'</td>'
      +'<td>'+(sg?'<span class="vok">✅ 已签（signed:true）</span>':'<span class="unsig" data-flag="unsigned" data-fallback="未签">&lt;UNSIGNED&gt; 未签（signed:'+(o?String(o.signed):'未下发')+'）· 禁洗成已签</span>')+'</td>'
      +'<td><span data-flag="always-zero" data-value="'+(o?String(az):'missing')+'">恒零标志：'+(o?(az?'true（恒为零，不得当已闭合）':'false'):'未下发')+'</span>'
      +(o&&o.zero_reason?'<div class="meta">zero_reason：'+esc(String(o.zero_reason))+'</div>':'')+'</td></tr>';
  }).join('');
  let html='<table><tr><th>成本项</th><th>现值</th><th>签署（signed）</th><th>恒零（is_always_zero）</th></tr>'+rows+'</table>';
  html+='<div class="meta" style="margin-top:4px" data-flag="cost-gate">成本门 cost_gate：'+((d&&(d.cost_gate===true||d.cost_gate===false))?String(d.cost_gate)+'（契约 C-02 Δ-1）':miss('cost_gate 未下发'))
    +' · reason：'+esc((d&&d.cost_gate_reason)?String(d.cost_gate_reason):'接口未给 cost_gate_reason（禁裸 false）')
    +' · 四项现值出处 params.yaml:1266-1273（静态注记）</div>';
  if(incomplete)html+='<div class="wm" data-watermark="cost-incomplete">⚠️ 成本口径未闭合（null / signed≠true / 恒零 / 缺项）⇒ 不得据以判「正预期」；4 行不省略、不落 0。</div>';
  if(cb===null)html='<div class="na" data-fallback="成本四项未采集">成本四项未采集：cost_breakdown 为 null'+(d&&d.reason?'（reason='+esc(String(d.reason))+'）':'（未给 reason）')+' ⇒ 4 行保留、值显示 '+DASH+'（未采集），不落 0。</div>'+html;
  return html;
}
function supplementHtml(d){
  const arr=(d&&Array.isArray(d.supplement))?d.supplement.filter(function(x){return x&&x.key===SUP_KEY;}):[];
  const it=arr.length?arr[0]:null;
  const v=it?num(it.value):null;
  let cells;
  if(it===null){
    cells='<td>'+miss('补充口径未接入（契约 C-02 supplement 未下发）')+'</td>'
      +'<td>依据行（静态注记）：'+SUP_SRC+'<div class="meta">并列：'+SUP_SRC_MORE+'</div></td>'
      +'<td>值一律取接口；前端不硬编码任何数值（本页未内置）</td>';
  }else{
    const val=(v===null)?miss((it.reason)?String(it.reason):'unverified（未证）'):String(v);
    cells='<td class="fval">'+val+(it.provisional===true?'<div class="meta">PROVISIONAL（临时，来源未背书）</div>':'')+'</td>'
      +'<td>'+esc(it.source?String(it.source):('未下发 · 静态注记 '+SUP_SRC))+'<div class="meta">并列：'+SUP_SRC_MORE+'</div></td>'
      +'<td>'+(v===null?'—（未证）：接口未给值，禁以默认值/0 代替':'来自接口 supplement[].value')+'</td>';
  }
  const n=num(S.sieveN);
  let judge;
  if(v===null||n===null)judge='判不了态：筛出池数（漏斗）与 min_pools_for_verdict 未同时下发 ⇒ 暂无法判定（禁落 0、禁落默认）；口径见 PREREG :171';
  else if(n<v)judge='判不了态：筛出 '+n+' 池 &lt; '+v+' ⇒ 暂时判不了（口径 PREREG :171）';
  else judge='筛出 '+n+' 池 ≥ '+v+' ⇒ 本行不判限（判词仍由判词接口给出，面板不倒逼口径）';
  return '<table><tr><th>补充口径键</th><th>现值</th><th>依据行（source）</th><th>说明</th></tr>'
    +'<tr data-field="'+SUP_KEY+'"'+(it===null?' data-fallback="补充口径未接入"':'')+'>'
    +'<td><code>'+SUP_KEY+'</code><div class="meta">补充口径 · 不计入 15 字段基数</div></td>'+cells+'</tr></table>'
    +'<div class="meta" style="margin-top:4px">'+judge+'</div>';
}
function fmtVal(f,unit){
  const u=(f&&f.unit)?String(f.unit):(unit===undefined?'':unit);
  const v=(f===null||f===undefined)?undefined:f.value;
  if(v===null||v===undefined)return miss((f&&f.reason)?esc(String(f.reason)):'接口未给 reason');
  const n=num(v);
  if(n===null)return esc(String(v))+(u?' '+u:'');
  if(u==='USD')return '$'+n.toFixed(2);
  if(u==='%')return n+'%';
  if(u==='分钟')return n+' 分钟';
  if(u==='倍')return n.toFixed(1)+' 倍';
  if(u==='秒')return n+' 秒';
  if(u==='个')return n+' 个';
  return n+(u?' '+u:'');
}
function fieldsHtml(d){
  const map={};
  (Array.isArray(d.fields)?d.fields:[]).forEach(function(f){if(f&&f.key)map[f.key]=f;});
  let html='';
  GROUPS.forEach(function(gname,gi){
    const rows=FIELDS.filter(function(f){return f.g===gi;});
    html+='<div class="sect" style="margin-top:8px">'+gname+'</div>'
      +'<table><tr><th>字段</th><th>值</th><th>单位</th><th>来源</th><th>冻结标记 / 校验（阈值来自接口）</th></tr>'
      +rows.map(function(f){
        const o=map[f.k];
        if(!o)return '<tr data-field="'+f.k+'" data-fallback="字段未下发（契约 C-02）"><td><code>'+f.k+'</code></td><td colspan="4">'+miss('接口未返回该字段（契约 C-02）')+'</td></tr>';
        const frz=(o.frozen===true)?('🔒 已冻结'+(o.frozen_at?' · '+esc(o.frozen_at):' · 冻结时间未采集')+(o.frozen_by?' · '+esc(o.frozen_by):' · 冻结人未采集'))
                 :(o.frozen===false?'○ 未冻结':miss('frozen 标志'));
        const ro=(o.readonly===true)?'只读':(o.readonly===false?'<span style="color:var(--rd)">可写（与本期只读红线冲突，需上报）</span>':miss('readonly'));
        const ck=fieldCheck(o),sg=signedBadge(o),ceo=needCeo(o);
        const pm=provMeta(o,f.k,Array.isArray(d.unverified_fields)?d.unverified_fields:[]);
        return '<tr data-field="'+f.k+'" class="prow'+(pm.unverified?' prov-unv':'')+'" data-provenance="'+esc(String(pm.p||''))+'">'
          +'<td><code>'+f.k+'</code>'+(f.note?'<div class="meta">'+f.note+'</div>':'')+'</td>'
          +'<td class="fval '+(ck.cls)+'">'+fmtVal(o,f.u)+provBadge(pm)
          +((o.value===null||o.value===undefined)?reasonTag(o):'')+'</td>'
          +'<td>'+esc(o.unit?o.unit:f.u)+'</td>'
          +'<td>'+esc(o.source?o.source:miss('source'))+' · '+ro+'</td>'
          +'<td>'+frz+(sg?'<div>'+sg+'</div>':'')+(ceo?'<div>'+ceo+'</div>':'')+'<div>'+ck.txt+'</div></td></tr>';
      }).join('')+'</table>';
  });
  const known={};FIELDS.forEach(function(f){known[f.k]=1;});
  const extra=(Array.isArray(d.fields)?d.fields:[]).filter(function(f){return f&&f.key&&!known[f.key];});
  if(extra.length){
    html+='<div class="sect" style="margin-top:8px">附：接口附带字段（非 15 字段）</div><table><tr><th>字段</th><th>值</th><th>来源</th><th>说明</th></tr>'
      +extra.map(function(o){
        const empty=(o.value===null||o.value===undefined||o.value==='');
        const note=(o.key==='settle.payout_address'&&empty)?'已明确暂缓、不阻塞（契约 C-02 · 设计 §3 第 15 行）'
          :(empty?miss((o.reason)?String(o.reason):'接口未给 reason'):'');
        return '<tr data-field="'+esc(o.key)+'"><td><code>'+esc(o.key)+'</code></td><td>'+fmtVal(o,'')+'</td><td>'+esc(o.source?o.source:miss('source'))+'</td><td class="meta">'+note+'</td></tr>';
      }).join('')+'</table>';
  }
  html+='<div class="sect" style="margin-top:8px">选池补充口径（FR-5-03）</div>'+supplementHtml(d);
  const unvalidated=FIELDS.filter(function(f){return !map[f.key];}).length;
  html+='<div class="meta" style="margin-top:6px">字段级红/黄框判定阈值一律取接口（批次 B4）；未下发 ⇒ 显示「阈值未下发」，前端不硬编码任何业务常量与目标值。本次未返回字段数：'+unvalidated+' / 15。</div>';
  return html;
}
function skeletonHtml(){
  return '<table><tr><th>组</th><th>字段</th><th>单位</th><th>值</th></tr>'
    +FIELDS.map(function(f){return '<tr data-field="'+f.k+'" data-fallback="参数表未接入（批次 B4）"><td class="meta">'+GROUPS[f.g]+'</td><td><code>'+f.k+'</code></td><td>'+f.u+'</td><td>'+miss('参数表未接入（批次 B4）')+'</td></tr>';}).join('')+'</table>'
    +'<div class="sect" style="margin-top:8px">成本四项（契约 C-02）</div>'+costHtml(null)
    +'<div class="sect" style="margin-top:8px">选池补充口径（FR-5-03）</div>'+supplementHtml(null);
}

export { rProcs, rAlerts, rDatavol, rMkt, rFresh, rQuality, rHealth, rKline, rArchive,
  rBatch, rFunnel, rVerdict, rCardHead, costHtml, supplementHtml, fmtVal, fieldsHtml, skeletonHtml };
