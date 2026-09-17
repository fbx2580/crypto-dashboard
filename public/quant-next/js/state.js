/* ── state.js · L0 运行时状态（零依赖）────────────────────────────
   状态容器 S（轮询档位/退避计数/块快照/sieveN）与轮询档位常量。
   分层：L0 状态 → L1 数据(data.js) → L2 契约适配(adapt.js) → L3 纯渲染(render.js) → L4 组件(components.js)
   ─────────────────────────────────────────────────────────────── */
const MIN_POLL=5;                /* 硬下限，对齐 exec.poll_interval_s */
const HIDDEN_POLL=60;            /* 页签隐藏时降频 */

const S={busy:false,timer:null,interval:MIN_POLL,paused:false,fail:0,
         lastOk:new Date(),snap:{},blocks:['blk-process','blk-alerts','blk-volume','market-snapshot','blk-freshness','blk-quality','blk-sources','blk-coverage','blk-archive','blk-status','blk-batch','blk-funnel','blk-verdict','strategy-panel','cost-breakdown'],sieveN:null};

export { MIN_POLL, HIDDEN_POLL, S };
