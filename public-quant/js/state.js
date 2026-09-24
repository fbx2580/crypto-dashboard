/* ── state.js · L0 runtime state (zero deps) ────────────────────────────
   P2 (2026-09-21): polling/backoff state removed — the 14-step view is a
   slow-moving projection, refreshed by hand (「刷新」) instead of a timer.
   layers: L0 state -> L1 data(data.js) -> L2 contract adapt(adapt.js)
           -> L3 view(render.js/table.js) -> L4 components(components.js)
   ─────────────────────────────────────────────────────────────────────── */
const S = {
  busy: false,
  snap: {},                    /* per-block rendered snapshot (fault isolation) */
  /* blank-guard targets = 内容叶子节点（不许是容器：兜底会覆写容器 innerHTML，
     把嵌套的内容节点一起抹掉 —— 2026-09-21 实测到的坑） */
  blocks: ['topline', 'steps', 'cardhead', 'stratbody', 'rulesbody'],
  strategies: [],              /* enabled rows from the strategy list */
  activeSid: null,
  sum: null,                   /* current strategy's process summary */
  sumAt: null,
  cache: {},                   /* strategy_id -> {data, at} (front-side short cache) */
  loaded: {},                  /* 'sid:no' -> {html, at, json} (lazy step detail) */
  card: null,                  /* {data, sid, at} once the card fold has been opened */
  asis: null,                 /* {sid, data, at} 策略原貌：只在点开入口时拉，一次一份（切策略即失效） */
  replay: null,               /* {sid, data, at} 回放结果：只在点开第 8 格时拉，一次一份（切策略/刷新即失效） */
  replayOpen: false,          /* 第 8 格回放块是否已展开（展开/收起由格子的懒加载状态决定，不发请求） */
  asisOpen: false,            /* 原貌面板是否展开（展开/收起不发请求） */
  radar: null,                /* {data, at} 合约雷达：只在点开第三个 tab 时拉，30s TTL 内不重取 */
  view: 'steps',              /* 顶部并列视图：'steps'=14 步进度 / 'asis'=策略原貌 / 'radar'=合约雷达（切视图不发请求） */
  timing: null,                /* first-screen request breakdown */
  sieveN: null
};
const REPLAY_STEP = 8;          /* 第 8 格 = backtest_replay（回测 / 回放）；结构常量，非业务数值 */
export { S, REPLAY_STEP };
