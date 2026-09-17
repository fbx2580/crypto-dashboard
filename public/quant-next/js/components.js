/* ── components.js · L4 组件层 ──────────────────────────────────
   DOM 挂载与块级容错（失败只坏该块、保留上一快照）、空白守卫、策略卡组件、状态条组件。
   ─────────────────────────────────────────────────────────────── */
import { DASH, esc, num, miss, bjTime, humanAge, srcLimits, srcStatus, failText,
  fpLine, mismatch, fcv } from './adapt.js';
import { costHtml, skeletonHtml, fieldsHtml, rCardHead } from './render.js';
import { S } from './state.js';
/* 块级渲染：单块独立 try/catch；失败只坏该块，保留上一快照 + 数据时间 */
function block(id,label,contentEl,fn){
  const box=document.getElementById(contentEl);
  if(!box)return;
  try{fn(box);}
  catch(e){
    const t=bjTime(S.snap[id]?S.snap[id].at:Date.now());
    box.innerHTML='<div class="fail" data-fallback="数据未取到或渲染失败">⚠️ '+label+'渲染失败（'+esc((e&&e.message)?e.message:'未知错误')+')'
      +(S.snap[id]?'<br><span class="blk-stale">以上为上一快照 · 数据时间：'+t+' 北京</span>':'')+'</div>';
  }
}
function snapOk(id,html,when){S.snap[id]={html:html,at:when===undefined?new Date():when};}
function render(id,label,contentEl,fn,when){
  const box=document.getElementById(contentEl);
  if(!box)return;
  try{S.snap[id]={html:fn(),at:when===undefined?new Date():when};box.innerHTML=S.snap[id].html;}
  catch(e){
    const t=S.snap[id]?bjTime(S.snap[id].at):DASH;
    box.innerHTML='<div class="fail" data-fallback="数据未取到或渲染失败">⚠️ '+label+'渲染失败（'+esc((e&&e.message)?e.message:'未知错误')+')'
      +(S.snap[id]?'<br><span class="blk-stale">显示上一快照 · 数据时间：'+t+' 北京</span>':'')+'</div>';
  }
}
/* 拉取失败：保留上一快照 + 顶部红条（含数据时间），绝不清空成白屏 */
function staleBlock(id,label,contentEl,r){
  const box=document.getElementById(contentEl);
  if(!box)return;
  const t=S.snap[id]?bjTime(S.snap[id].at):DASH;
  if(S.snap[id]){
    box.innerHTML='<div class="fail" data-fallback="拉取失败（保留上一快照）" style="margin-bottom:6px">⚠️ '+failText(label,r)
      +'<br><span class="blk-stale">显示上一快照 · 数据时间：'+t+' 北京（已过期）</span></div>'+S.snap[id].html;
  }else{
    box.innerHTML='<div class="fail" data-fallback="数据未取到或渲染失败">⚠️ '+failText(label,r)+'<br>无可用快照（首次加载即失败）</div>';
  }
}
function notImpl(id,label,contentEl,txt){
  const box=document.getElementById(contentEl);if(!box)return;
  box.innerHTML='<div class="na" data-fallback="接口未接入">⏳ '+txt+'</div>';
}
/* ══ 空白守卫：「空白数 = 0」机器判法（设计 §2 规则 5）══ */
function enforceNoBlank(){
  (S.blocks||[]).forEach(function(id){
    const el=document.getElementById(id);if(!el)return;
    const txt=String(el.textContent===undefined||el.textContent===null?'':el.textContent).replace(/\s/g,'');
    if(txt===''){el.innerHTML='<div class="na" data-fallback="空白块兜底">本块无数据（按「空白数=0」规则注入兜底文案）</div>';return;}
    const nodes=el.querySelectorAll?el.querySelectorAll('[data-fallback]'):[];
    Array.prototype.forEach.call(nodes,function(nd){
      const t=String(nd.textContent===undefined||nd.textContent===null?'':nd.textContent).replace(/\s/g,'');
      if(t==='')nd.textContent='兜底：'+String(nd.getAttribute?nd.getAttribute('data-fallback'):'未给原因');
    });
  });
}
function rStrategy(j){
  const d=(j&&typeof j.data==='object'&&j.data)?j.data:null;
  const head=document.getElementById('cardhead'),body=document.getElementById('stratbody'),
        card=document.getElementById('strategy-panel'),bar=document.getElementById('driftbar'),
        cbody=document.getElementById('costbody');
  if(d===null){
    if(card)card.classList.remove('gray');
    if(bar)bar.className='banner';
    if(head)head.innerHTML='策略卡未就绪';
    if(cbody)cbody.innerHTML=costHtml(null);
    if(body)body.innerHTML='<div class="na" data-fallback="参数表未建（批次 B4）">参数表未建（批次 B4）<br>原因：响应 data 为 null'
      +(j&&j.reason?'，reason='+esc(j.reason):'（未给 reason）')+'<br>以下 15 字段为结构骨架，值一律取自接口，前端不内置任何业务数值。</div>'+skeletonHtml();
    return;
  }
  const fl=(d&&typeof d.fingerprint_match==='boolean')?d.fingerprint_match:null;
  const fp=fpLine(d);
  if(head)head.innerHTML=rCardHead(d,j)+'<br><span style="color:'+(fp.cls==='bad'?'var(--rd)':fp.cls==='warn'?'var(--yl)':fp.cls==='ok'?'var(--gr)':'var(--mut)')+'">'+fp.txt+'</span>';
  if(card)card.classList.toggle('gray',fl===false||fp.cls==='bad');
  if(cbody)cbody.innerHTML=costHtml(d);
  if(bar){
    if(fl===false||fp.cls==='bad'){
      bar.className='banner on';
      bar.innerHTML='🚫 参数已漂移，与预注册指纹不一致（禁止据此上线）· 不一致字段：'+mismatch(d);
    }else if(fp.cls==='warn'){bar.className='banner on warn';bar.innerHTML='⚠️ '+fp.txt;}
    else bar.className='banner';
  }
  if(body)body.innerHTML=fieldsHtml(d);
}
function statusHead(mon,dq,dc){
  const hs=document.getElementById('hstatus'),hd=document.getElementById('hdot'),hx=document.getElementById('hstate');
  if(!hs)return;
  const sc=document.getElementById('statuscopy');
  const set=function(cls,head,sub){hs.textContent=head;hd.className='dot '+cls;hx.textContent=sub;document.title=head;
    if(sc)sc.innerHTML='<div'+(cls==='ok'?'':' data-fallback="状态非正常（未知/停更）"')+'><span class="dot '+cls+'"></span> '+esc(head)+' · '+esc(sub)+'</div>';};
  if(mon.st!=='ok'){set('bad','🛡 数据状态未知','接口不可用，无法判定新鲜度（'+failText('monitor',mon)+'）');return;}
  const v=mon.data||{};
  const fv=Array.isArray(v.freshness)?v.freshness:null;
  if(fv===null){set('bad','🛡 数据状态未知','monitor 未返回 freshness，无法判定');return;}
  let mx=null,stale=null;
  fv.forEach(function(f){
    const s=num(f?f.delay:null);if(s===null)return;
    const lim=srcLimits(f?f.name:null,f);
    if(mx===null||s>mx)mx=s;
    if(s*1000>lim.deadMs&&(stale===null||s>stale))stale=s;
  });
  const dump=[fcv(dq),fcv(dc)];
  if(mx===null&&stale===null){set('bad','🛡 数据状态未知','freshness 全部缺 delay 字段，无法判定');return;}
  const extra=dump.filter(Boolean).length?(' · 另有 '+(dump.filter(Boolean).length)+' 个接口本轮异常：'+dump.filter(Boolean).join(' / ')):'';
  if(stale!==null)set('bad','🛡 数据停更监控','⚠️ 最旧源已停更 '+humanAge(stale)+'（最后 '+bjTime(Date.now()-stale*1000)+' 北京）'+extra);
  else set('ok','🛡 数据新鲜监控','数据新鲜 · 最新 '+humanAge(mx)+'前'+extra);
}

export { block, snapOk, render, staleBlock, notImpl, enforceNoBlank, rStrategy, statusHead };
