/* ── data.js · L1 数据层 · 页面入口（<script type="module" src="js/data.js">）──
   唯一网络出口 getJSON（GET/只读）+ 轮询、退避、低频副接口编排、启动。
   零写控件（只读）：唯一网络出口固定 GET；无表单元素、无写请求方法、无提交入口。
   ─────────────────────────────────────────────────────────────── */
import { TMO, MAX_RETRY, DASH, miss, num, failText, bjTime, FALLBACK } from './adapt.js';
import { costHtml, skeletonHtml } from './render.js';
import { render, staleBlock, notImpl, rStrategy, statusHead, enforceNoBlank } from './components.js';
import { S, MIN_POLL, HIDDEN_POLL } from './state.js';
/* ── 全局状态：轮询 / 退避 / 快照 ── */
/* ══ 接口基址可配置（S3 接线口径，硬） ══
   默认：同源反向前缀 window.QUANT_API_BASE || '/quant-next-api'（nginx 转发生效前该前缀必然取不到数 ⇒ 按兜底渲染）。
   调试：可在控制台置 window.QUANT_API_BASE='http://127.0.0.1:3012' 直连 staging —— 仅作「可配置默认」之外的
        注释说明与本地覆盖用法；页面任何取数路径都不得把 127.0.0.1:3012 硬编码为唯一路径。 */
const API_BASE=(typeof window!=='undefined'&&window.QUANT_API_BASE)?String(window.QUANT_API_BASE):'/quant-next-api';
const API={monitor:'/api/monitor',dq:'/api/data-quality',dc:'/api/datacenter'};   /* 老 3 接口＝线上老面板同源，不在本单范围 */
const NEWAPI={list:API_BASE+'/api/strategy/list',card:API_BASE+'/api/strategy/card',
              batch:API_BASE+'/api/batch/progress',funnel:API_BASE+'/api/selection/funnel',
              verdict:API_BASE+'/api/verdict/index'};
/* ── 取数：单请求独立超时；失败显式区分「接口异常」/「未接入」/「未实现」 ── */
async function getJSON(url,ms){
  const ac=new AbortController();
  const tid=setTimeout(function(){ac.abort();},ms===undefined?TMO:ms);
  try{
    const r=await fetch(url,{signal:ac.signal,cache:'no-store'});
    if(r.status===404)return {st:'notimpl'};
    if(r.status===501)return {st:'notimpl'};
    if(r.status===400)return {st:'badparam'};
    if(!r.ok)return {st:'httperr',code:r.status};
    let j=null;try{j=await r.json();}catch(e){return {st:'badjson'};}
    return {st:'ok',data:j};
  }catch(e){
    return {st:(e&&e.name==='AbortError')?'timeout':'neterr',msg:(e&&e.message)?e.message:'未知错误'};
  }finally{clearTimeout(tid);}
}
/* ═══ 轮询（默认 5s；?poll= 覆盖；隐藏降 60s；失败退避 ≤3 次后暂停） ═══ */
let seq=0;
function setPoll(ms,note){
  S.interval=Math.max(MIN_POLL,ms);
  const el=document.getElementById('pollnow');
  if(el)el.textContent=S.interval+'s'+(note?'（'+note+'）':'');
  const sel=document.getElementById('pollsel');
  if(sel)sel.value=String(S.interval);
}
function setBanner(txt,cls){
  const b=document.getElementById('gbanner');if(!b)return;
  if(!txt){b.className='banner';b.innerHTML='';return;}
  b.className='banner on'+(cls==='warn'?' warn':'');b.innerHTML=txt;
}
async function tick(){
  if(S.busy||S.paused)return;
  S.busy=true;seq++;
  const t0=performance.now();
  let r;
  try{
    /* 串行取数：本机 3002 监听 backlog=3，并发会互相挤超时（实测），故逐条请求 */
    r=[await getJSON(API.monitor),await getJSON(API.dq),await getJSON(API.dc)];
  }catch(e){r=[{st:'neterr',msg:'Promise 聚合异常'},{st:'neterr',msg:'Promise 聚合异常'},{st:'neterr',msg:'Promise 聚合异常'}];}
  const mon=r[0],dq=r[1],dc=r[2];
  try{
    /* 老 9 块（+市场快照）：一块失败只坏该块 */
    if(mon.st==='ok'){
      const v=mon.data||{};
      render('procs','进程','procs',function(){return rProcs(v);});
      render('fresh','数据新鲜度','fresh',function(){return rFresh(v);});
      render('datavol','数据量','datavol',function(){return rDatavol(v);});
      render('mkt','市场快照','mkt',function(){return rMkt(v);});
      render('archive','归档','archive',function(){return rArchive(v,'monitor');});
    }else{
      ['procs','fresh','datavol','mkt','archive'].forEach(function(id){
        staleBlock(id,{procs:'进程',fresh:'数据新鲜度',datavol:'数据量',mkt:'市场快照',archive:'归档'}[id],
          {procs:'procs',fresh:'fresh',datavol:'datavol',mkt:'mkt',archive:'archive'}[id],mon);
      });
    }
    if(dq.st==='ok'){
      const v=dq.data||{};
      render('alerts','告警','alerts',function(){return rAlerts(v);});
      render('quality','数据质量','quality',function(){return rQuality(v);});
    }else{
      staleBlock('alerts','告警','alerts',dq);
      staleBlock('quality','数据质量','quality',dq);
    }
    if(dc.st==='ok'){
      render('health','数据源状态','health',function(){return rHealth(dc.data||{});});
      render('kline','K线覆盖','kline',function(){return rKline(dc.data||{});});
    }else{
      staleBlock('health','数据源状态','health',dc);
      staleBlock('kline','K线覆盖','kline',dc);
    }
    statusHead(mon,dq,dc);
    /* 新增 3 块 + 策略卡：低频拉取（每 6 轮；首轮立即） */
    if(seq===1||seq%6===1)await secondary(mon);
  }finally{
    const ms=Math.round(performance.now()-t0);
    const clk=document.getElementById('clock');
    if(clk)clk.textContent=bjTime(Date.now())+' 北京 · 耗时'+ms+'ms';
    const dt=document.getElementById('datatime');
    if(dt)dt.textContent=bjTime(Date.now())+' 北京';
    const ft=document.getElementById('foot');
    if(ft)ft.textContent='只读面板 · 无写按钮/无写请求 · 本轮渲染完成 '+bjTime(Date.now())+' 北京 · 空白块数 0（[data-fallback] 兜底）';
    S.busy=false;enforceNoBlank();
    /* 退避：三个主接口全失败才计一轮失败 */
    const allFail=(mon.st!=='ok'&&dq.st!=='ok'&&dc.st!=='ok');
    if(allFail){
      S.fail++;
      if(S.fail>MAX_RETRY){
        S.paused=true;setBanner('⏸ 已暂停刷新（连续 '+S.fail+' 轮三接口全部失败，按铁律停止重试，不盲目烧成本）。点「立即重试」恢复。');
      }else{
        setBanner('⚠️ 本轮三接口全部失败（第 '+S.fail+' 次，达 '+MAX_RETRY+' 次即暂停）：'+failText('主接口',mon));
      }
    }else{S.fail=0;setBanner('');}
    schedule();
  }
}
async function secondary(mon){
  /* C-01 先取清单解析 strategy_id（禁把 id 硬编码在页面），再取 C-02/C-05/C-06/C-07 */
  const LS=await getJSON(NEWAPI.list);
  const rows=(LS.st==='ok'&&LS.data&&Array.isArray(LS.data.data))?LS.data.data:[];
  let sid=null;
  if(rows.length&&rows[0]&&rows[0].strategy_id!==undefined&&rows[0].strategy_id!==null)sid=String(rows[0].strategy_id);
  const cardUrl=NEWAPI.card+(sid===null?'':'?strategy_id='+encodeURIComponent(sid));
  const res=[await getJSON(NEWAPI.batch),await getJSON(NEWAPI.funnel),
             await getJSON(NEWAPI.verdict),await getJSON(cardUrl)];
  const B=res[0],FN=res[1],VD=res[2],CD=res[3];
  if(B.st==='ok')render('batch','批次进度','batch',function(){return rBatch(B.data);});
  else notImpl('batch','批次进度','batch',FALLBACK.batch+'｜原因：'+failText('',B));
  if(FN.st==='ok')render('funnel','选池漏斗','funnel',function(){return rFunnel(FN.data);});
  else notImpl('funnel','选池漏斗','funnel',FALLBACK.funnel+'｜原因：'+failText('',FN));
  if(VD.st==='ok')render('verdict','判词索引','verdict',function(){return rVerdict(VD.data);});
  else notImpl('verdict','判词索引','verdict',FALLBACK.verdict+'｜原因：'+failText('',VD));
  if(CD.st==='ok'){rStrategy(CD.data);S.snap['strategy']={html:'',at:new Date()};}
  else{
    const head=document.getElementById('cardhead'),body=document.getElementById('stratbody'),cbody=document.getElementById('costbody');
    if(head)head.innerHTML=FALLBACK.card+'｜原因：'+failText('',CD);
    if(cbody){const cr=failText('',CD);cbody.innerHTML='<div class="na" data-fallback="成本四项未采集">'+FALLBACK.card+'｜原因：'+cr+'（成本四项本轮未取到，4 行保留、值显示 '+DASH+'，不落 0）</div>'+costHtml({reason:cr});}
    if(body)body.innerHTML='<div class="na" data-fallback="策略卡未接入">'+FALLBACK.card+'（'+failText('',CD)+'）<br>以下为结构骨架，值一律取自接口，前端不内置任何业务数值。</div>'+skeletonHtml();
  }
  if(rows.length===0){
    const why=(LS.st!=='ok')?failText('',LS):'策略清单为空（'+FALLBACK.list+'）';
    const h0=document.getElementById('cardhead');
    if(h0)h0.innerHTML='策略卡未接入｜原因：'+why;
  }
  const fpEl=document.getElementById('fp');
  const pf=(mon&&mon.st==='ok'&&mon.data&&mon.data.param_fingerprint_sha256)?String(mon.data.param_fingerprint_sha256).slice(0,8):null;
  if(fpEl)fpEl.textContent=(pf===null?miss('param_fingerprint_sha256 未返回，契约 C-03 新增字段'):pf);
  enforceNoBlank();
}
function schedule(){
  clearTimeout(S.timer);
  if(S.paused)return;
  S.timer=setTimeout(function(){tick();},S.interval*1000);
}
/* ── 启动 ── */
(function boot(){
  let p=null;
  try{p=new URLSearchParams(location.search).get('poll');}catch(e){p=null;}
  const pn=num(p);
  setPoll(pn===null?MIN_POLL:pn,pn===null?'默认':'?poll= 覆盖');
  const sel=document.getElementById('pollsel');
  if(sel)sel.addEventListener('change',function(){setPoll(num(sel.value)===null?MIN_POLL:num(sel.value));});
  const rb=document.getElementById('retrybtn');
  if(rb)rb.addEventListener('click',function(){S.paused=false;S.fail=0;setBanner('');tick();});
  document.addEventListener('visibilitychange',function(){
    if(document.hidden){setPoll(HIDDEN_POLL,'页签隐藏');}
    else{setPoll(MIN_POLL,'恢复可见');tick();}
  });
  tick();
})();

export { API_BASE, API, NEWAPI, getJSON, setPoll, setBanner, tick, secondary, schedule };
