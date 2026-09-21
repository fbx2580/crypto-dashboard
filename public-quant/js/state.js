/* ── state.js · L0 runtime state (zero deps) ────────────────────────────
   state container S (poll interval / backoff counter / block snapshots / sieveN)
   and the poll interval constants.
   layers: L0 state -> L1 data(data.js) -> L2 contract adapt(adapt.js)
           -> L3 view(render.js/table.js) -> L4 components(components.js)
   ─────────────────────────────────────────────────────────────────────── */
const MIN_POLL = 5;               /* hard floor, aligned with exec.poll_interval_s */
const HIDDEN_POLL = 60;           /* lower rate while the tab is hidden */

const S = { busy: false, timer: null, interval: MIN_POLL, paused: false, fail: 0,
  lastOk: new Date(), snap: {},
  blocks: ['blk-batch', 'blk-funnel', 'blk-verdict', 'strategy-panel', 'cost-breakdown', 'blk-rules'],
  sieveN: null,
  /* P2B2: strategy tabs - resolved from /api/strategy/list each round; the page
     renders exactly one strategy's card (the active tab) and never another's. */
  strategies: [], activeSid: null };

export { MIN_POLL, HIDDEN_POLL, S };
