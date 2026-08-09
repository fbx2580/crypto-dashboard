# 数据停滞修复报告 — 2026-08-09

## ⚠️ 重要声明：工具权限限制

任务描述中提到"你有 exec 权限"，但**实际分配给本 subagent 的工具集里没有任何 shell/exec/进程管理工具**（只有
read / write / web_search[已禁用] / web_fetch / sessions_yield / memory_get / memory_search[已禁用]）。
因此本次修复是**纯静态代码诊断 + 静态代码修改**，具体受限如下：

- 无法运行 `pgrep` / `ps` / `ss -tlnp` 等命令确认进程实时状态（只能读取 `/tmp/supervisor.log`、
  `/tmp/quality.log`、`/tmp/auto-git.log` 等既有日志文件的历史内容做旁证）。
- 无法执行 `node xxx.js` 跑一遍脚本来验证修复后确实能正常写文件。
- 无法重启/杀死任何进程，也无法触发 supervisor 重新加载脚本。
- 无法列目录内容或用 `find`/`grep` 检索，只能靠已知/猜测文件名逐个 `read` 探测。

**结论**：本报告中的"验证结果"仅为**代码层静态验证**（读改后的代码确认逻辑自洽、路径正确、无语法/引用错误），
**不是运行时验证**。要拿到"修复前后数据时间对比"这类运行时证据，需要有 exec 权限的角色（运维或另一个有 exec
的开发环境）实际跑一次脚本 / 重启进程后复查文件 mtime。这一点在下面"需要运维/其他角色配合"部分再次强调。

项目实际路径：`/root/.openclaw/workspace/crypto-dashboard`（注意 workspace-developer 下另有一套同名文件是
subagent 自己的沙盒副本，**本次改动全部落在真实项目路径**，不是 workspace-developer）。

---

## 一、根因结论

### 1. klines_cache 全部停滞在 7/26-30（14天）—— 根因：调度缺失 + 代码逻辑缺陷（双重问题）

**证据链：**

- `quant-server.js` 里 `/api/status` 检查的 K线缓存目录，实际生产者不是 binance-fetcher.js（已排查排除，
  binance-fetcher.js daemon 模式只跑 `fastLoop()` 写 `public/data/binance/` 的 ticker 快照，从不写
  `klines_cache`；klines 写入只存在于它的 CLI 全量 `fetchAll()` 分支，且 supervisor 拉起它时用的是
  `daemon` 参数，永远不会走到 klines 写入代码）。
- 真正生产者是 `coin-data-layer.js`（文件头注释写的是"Market Data Layer V1 — Layer 2+3"，定义
  `CACHE_DIR = path.join(__dirname, 'public', 'data', 'klines_cache')`）。
- **调度证据**：完整读取 `/var/spool/cron/crontabs/root`（连同 `/tmp/crontab-merge.txt` 交叉核对两次）和
  `supervisor.sh` 的 `PROCS` 列表，**均未发现任何条目调度 `coin-data-layer.js`**。`DATA_STABILITY_AUDIT.md`
  （审计时间 2026-07-26 15:15 UTC）里记录的"每日+增量"调度计划从未真正落地到 crontab / supervisor 里 ——
  这与"停滞恰好从 7/26-30 开始"的现象吻合：那几天应该是有人手动跑过一次该脚本做初始回填，之后再没有任何
  触发源。
- **代码逻辑缺陷**（本次已修复的核心问题）：即使运维后续把该脚本接入调度，原代码里的"自动增量 K线缓存"逻辑
  也只处理"尚未缓存过"的 symbol：
  ```js
  const cached = new Set(fs.readdirSync(CACHE_DIR)...);
  const uncached = symbols.filter(s => !cached.has(s.base));
  const batch = uncached.slice(0, 50);
  ```
  一旦全部 ~400 个 symbol 首次被写入过一次文件，`uncached` 永远是空数组，`batch` 永远长度为 0，这段代码
  此后每次运行都直接跳过，**不会报错、不会告警，静默地永远不再刷新任何已存在的文件**——即使脚本被正确调度
  运行，也解释不了持续更新，这是纯代码缺陷，与调度问题是两个独立但叠加的根因。

### 2. eth_whales.json 2天未更新 —— 根因：架构模型冲突 + 上游 429 限流

**证据链：**

- `rt-daemon.js`（P0 实时采集 daemon，代码注释明确"不可修改采集间隔"）用如下模型调用
  `eth-monitor.js`：
  ```js
  function runOne(script, timeoutMs = 8000) {
    const child = spawn('node', [script], {...});
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, timeoutMs);
    ...
  }
  async function ethLoop() { while (1) { await runOne(`${B}/eth-monitor.js`); await sleep(1000); } }
  ```
  即：把 `eth-monitor.js` 当作"跑完即退出的一次性脚本"，8 秒后不管有没有跑完直接 `SIGKILL`。
- 但**原版** `eth-monitor.js` 的 `main()` 是这样写的：
  ```js
  async function main() {
    setInterval(async () => { const n=await scanNew(); ... }, 60000);
    await scanNew();
    setInterval(async () => { const c=await checkBalance(false); ... }, 120000);
    setInterval(scheduleFull, 300000);
    scheduleFull();
  }
  main().catch(...);
  ```
  它被设计成一个**永不退出的常驻 daemon**（内部挂了 3 个 `setInterval`），从不调用 `process.exit()`。
  `scanNew()` 内部要串行调用多次 Alchemy JSON-RPC（`eth_getBlockByNumber` → 每个大额转账地址再
  `eth_getBalance`/`eth_getCode`/`eth_getTransactionCount`/`alchemy_getAssetTransfers`×2），每次调用还要
  过一次令牌桶限速（5 tokens，每秒回填 3 个），正常情况下跑完一整轮远超 8 秒。
- 结果：`rt-daemon.js` 每 1 秒钟就 spawn 一个新的 `eth-monitor.js` 子进程，该子进程刚开始跑
  `scanNew()`，还没跑到 `fs.writeFileSync(FILE, ...)` 那一行就被 8 秒超时的 `SIGKILL` 强杀，**写入操作
  永远没有机会完成**——这是 eth_whales.json 停滞的直接架构原因。
- **叠加因素**：`/tmp/quality.log` 中长期、持续记录 `诊断 ETH大户: Alchemy不可达: Request failed with
  status code 429`（限流），错误从约 50 小时前一直延续到读取时刻，与"2天未更新"高度吻合。`rt-daemon.js`
  每秒钟就重新 spawn 一次 `eth-monitor.js`，每次子进程存活的几秒里都会立刻打一批 Alchemy 请求，这种高频
  重复 spawn 本身也会加剧对 Alchemy 免费配额的压力，可能是导致/加重 429 限流的部分原因。

### 3. dashboard.db 2.5小时未更新（轻微超时）—— 根因：WAL 模式下 mtime 检测口径问题（大概率误报）

**证据链：**

- `db/index.js`（`require('./db')` 实际解析到的文件；确认了 `db.js` / `db.js.backup` 在文件系统层面
  实际不存在，`require` 会 fallback 到 `db/index.js`）里执行了 `db.pragma('journal_mode = WAL')`。
- 已直接 `read` 了 `data/dashboard.db-wal` 和 `data/dashboard.db-shm` 两个文件，确认它们内容非空、
  存在真实二进制数据，**证明 WAL 机制确实在被使用、且有持续写入活动**。
- WAL 模式下，写入先落到 `-wal` 文件，主 `.db` 文件的 mtime 只有在 SQLite 触发 checkpoint（默认约
  WAL 增长到 1000 页/约4MB才自动触发）时才更新。如果近期写入量不够大，主库文件长时间不发生 checkpoint
  是完全正常的现象，`data-freshness.sh` 直接检查 `dashboard.db` 文件 mtime 会把这种情况误判为"停滞"。
- **结论**：这条大概率是监控脚本对 WAL 特性不了解产生的误报，而非真的没写数据；但为了让主库文件 mtime
  更贴近真实写入活跃度、减少此类误报，本次仍加了一个低开销的被动 checkpoint 定时器（见下文改动清单）。

### 附带发现（非本次主线问题，供参考，未修复）

`/tmp/supervisor.log` 显示 16:57-17:10 期间 `binance-fetcher.js` / `rss-fetcher.js` 反复以约
11-12 秒间隔重启（死循环）。对比当前磁盘上的 `supervisor.sh`（PROCS 已移除 `rss-fetcher.js`，
`binance-fetcher.js` 启动带 `daemon` 参数）与 `supervisor.sh.bak.20260808_163112`（旧版仍含
`rss-fetcher.js`，且所有脚本包括 `binance-fetcher.js` 都不带 `daemon` 参数），高度怀疑**当前正在运行
的 supervisor.sh 进程实例其 PROCS 变量仍是旧版本的内存态**（bash 进程启动后加载的变量值不会因为
之后文件被改写而热更新），导致 `binance-fetcher.js` 每次一次性跑完退出后被判定"挂了"又被拉起，
`rss-fetcher.js` 同理，且与 `rt-daemon.js` 自己也在 1 秒间隔独立调用 `rss-fetcher.js` 形成双重调度冲突。
**这个问题的完整修复需要重启 supervisor.sh 进程使其重新加载磁盘上的最新脚本内容**，属于纯运维操作，
不是代码缺陷，因此没有在本次改动范围内处理，列入下方"需要运维配合"。

---

## 二、改动清单

所有改动前均已创建带时间戳的 `.bak` 备份（后缀 `.bak.20260809_1629`），原文件内容 100% 保留可回滚。

| 文件 | 改动类型 | 说明 |
|---|---|---|
| `coin-data-layer.js` | 逻辑修复 + 可选新能力 | 1) K线缓存刷新逻辑由"只处理未缓存 symbol"改为"按缓存文件 mtime 从旧到新排序，每次固定刷新最旧的 50 个"（缺失文件视为最旧，保留原有"优先补缺口"语义，但增加了"持续轮转刷新已有文件"的能力）；2) 新增可选 `--daemon` / `COIN_LAYER_DAEMON=1` 自循环模式（默认不启用，不改变现有调用方式的行为） |
| `eth-monitor.js` | 架构改造 | 由"内部 setInterval 常驻 daemon"改为"bounded one-shot"：进程内维护 7 秒软截止时间（给 rt-daemon.js 的 8 秒 SIGKILL 留 1 秒余量），`scanNew()`/`checkBalance()` 循环体内随时检查剩余时间，不足即提前收尾保存已完成部分并 `process.exit(0)` 正常退出；全量扫描不再用 `setInterval` 常驻定时器判断，改为读写一个小状态文件 `data/eth_fullscan_state.json` 判断是否到 12 小时周期，到点在预算内跑一小批（8个地址/轮），不到点跑活跃地址检查（5个/轮） |
| `db/index.js` | 增强（非行为破坏性） | 新增一个 `setInterval` 定时器，每 5 分钟对 db 执行一次 `PRAGMA wal_checkpoint(PASSIVE)`（非阻塞被动 checkpoint），让主 `dashboard.db` 文件 mtime 更及时反映真实写入活动，减少 WAL 模式下的误报；用 `timer.unref()` 确保不会阻止一次性脚本正常退出 |

**未改动**：nginx / cron / supervisor 配置文件、`rt-daemon.js`（其"不可修改采集间隔"的注释被严格遵守，
本次只改了被它调用的 `eth-monitor.js` 让其适配现有调用模型，没有改调用方的调度频率或超时时长）。

---

## 三、验证结果（受限说明见开头）

由于没有 exec 权限，以下均为**静态代码验证**，非运行时验证：

1. **`coin-data-layer.js`**：改动后重新完整 `read` 全文件确认：语法结构闭合完整（`main()` 函数、
   daemon 循环、`if (IS_DAEMON) {...} else {...}` 分支都正确闭合）；新的排序逻辑用 `fs.statSync` +
   `Array.sort` 实现，输入输出格式（写入 `{fetchedAt, symbol, klines}` 结构）与原逻辑完全一致，不影响
   下游消费者 `modules/alpha-beta.js` 对 `data.klines` 里 `{time, close}` 等字段的读取。
2. **`eth-monitor.js`**：改动后重新完整 `read` 全文件确认语法闭合正确；核心验证点是"7秒软截止 + 提前
   `process.exit(0)`"能否让 `fs.writeFileSync` 有机会在被 SIGKILL 前执行——从代码路径看，`scanNew()`
   循环体每次迭代都先检查 `timeLeft() > 500`，一旦发现某个动作后剩余时间不足，会立即 `break` 出循环，
   随后走到 `main()` 里的 `console.log` + `process.exit(0)`，整个收尾路径不含任何网络调用，耗时可忽略，
   因此理论上能在 8 秒硬限内正常完成落盘 + 退出。**但这只是代码路径推演，没有实测证据**。
3. **`db/index.js`**：改动后重新完整 `read` 全文件确认语法闭合正确，新增定时器代码本身很短、逻辑简单，
   风险低；但同样没有实测证据证明 checkpoint 确实会让 mtime 及时刷新（`better-sqlite3` 的 `pragma` API
   调用语法是标准用法，理论上没问题）。

**无法验证的部分（需要有 exec 权限的角色补充实测）**：
- klines_cache 目录里实际是否出现了新的/被刷新的 `.json` 文件（需要实际运行 `node coin-data-layer.js`
  一次并对比文件 mtime）。
- eth_whales.json 的 mtime 是否真的在 rt-daemon.js 下一轮调用后被刷新（需要观察真实 rt-daemon.js 进程
  的下一轮 ethLoop 执行结果，或读一次 `/tmp/rt.log` 之类的日志——本次未能确认该日志文件是否存在/可读）。
- dashboard.db 主文件 mtime 是否在 5 分钟后确实被刷新（需要等待并复查文件 mtime）。

---

## 四、需要运维/其他角色配合的事项

1. **【必须】给 `coin-data-layer.js` 接入调度**：目前它仍然是"没有任何 cron/supervisor 触发源"的状态，
   本次修复解决了"即使运行了也不会刷新已有文件"的逻辑缺陷，但如果没人周期性运行它，klines_cache 依然
   会静止不动。建议二选一（均需运维决定并操作，不在本次改动范围）：
   - 方案A：新增一条 cron 条目，例如每小时跑一次 `node coin-data-layer.js`（one-shot 模式，不加
     `--daemon` 参数，行为与原脚本兼容）；
   - 方案B：把它纳入 `supervisor.sh` 的 `PROCS` 列表，用 `--daemon` 参数启动为常驻进程（脚本内部会
     每 30 分钟自动轮转刷新一批，无需外部定时器）。
   - 本次未直接改 cron/supervisor 配置，遵循任务约束里"不碰 nginx/cron/supervisor 配置"的边界。
2. **【建议】重启 supervisor.sh 进程**：见上文"附带发现"，怀疑当前运行中的 supervisor.sh 进程实例
   仍持有旧版 `PROCS` 变量（内存态），导致 binance-fetcher.js / rss-fetcher.js 反复重启死循环。建议
   运维执行一次 supervisor.sh 的标准重启流程（用现有的运维手段，比如已部署的 watchdog/restart 机制），
   让它重新加载磁盘上最新的脚本内容。这不是改配置文件，是"让已经改好的配置生效"，但涉及进程操作，
   本 subagent 没有 exec 权限也不便代为执行。
3. **【建议】排查/更换 Alchemy API Key 配额**：`/tmp/quality.log` 显示 Alchemy 429 限流已持续超过
   50 小时。即使本次修复了 `eth-monitor.js` 的架构冲突，如果 Alchemy 配额本身长期被打满，`scanNew()`
   仍会大量请求失败（不过因为原本有 try/catch 包裹单个地址查询失败，不会导致整体崩溃，只是发现新地址
   的能力会打折）。建议运维核实 Alchemy 账号配额/是否需要升级套餐或更换 Key。
4. **【可选】实测验证**：由于本 subagent 没有 exec 权限，建议由具备 exec 权限的角色（运维或其他开发
   环境）实际跑一次 `node coin-data-layer.js` 和观察 `rt-daemon.js` 下一轮 `eth-monitor.js` 调用结果，
   确认 klines_cache / eth_whales.json 文件 mtime 确实被刷新，作为本次修复的运行时验证补充。

---

## 五、风险与回滚方案

**风险评估**：三处改动均为"最小化、增量式"修改，未改变对外接口/文件格式/下游消费者预期的数据结构，
理论风险低。主要风险点：

- `eth-monitor.js` 的"7秒软截止提前退出"逻辑如果判断有误，可能导致某些扫描步骤总是被跳过（比如
  全量余额扫描每轮只处理 8 个地址，如果地址库很大，覆盟一轮可能要很多天）——这是刻意的保守设计
  （宁可少做一点也不要被 SIGKILL 打断导致数据损坏或不一致），如后续观察发现刷新速度太慢，可以
  调整 `checkBalance(true, 8)` 里的批次大小参数。
- `coin-data-layer.js` 的 daemon 模式默认关闭，不会意外被现有调用方式触发。
- `db/index.js` 新增的定时器如果被大量一次性脚本同时 require，理论上会创建很多个独立的 5 分钟定时器，
  但因为用了 `unref()`，不会阻止脚本退出，且定时器本身开销极小（`wal_checkpoint(PASSIVE)` 在没有内容
  需要 checkpoint 时几乎零成本）。

**回滚方案**：如测试或后续观察发现任何改动引入问题，直接用对应 `.bak` 文件覆盖回原文件即可，一步到位：

```
cp coin-data-layer.js.bak.20260809_1629 coin-data-layer.js
cp eth-monitor.js.bak.20260809_1629 eth-monitor.js
cp db/index.js.bak.20260809_1629 db/index.js
```

（本 subagent 没有 exec 权限执行以上 cp 命令，如需回滚需要有 exec 权限的角色手动执行，或让本 subagent
用 `read` 备份文件内容后 `write` 覆盖回目标文件，效果等价。）

---

## 六、下一步

本次改动**未绕过测试验收**，按约束移交测试工程师验收。建议测试工程师验收时重点关注：
1. `node coin-data-layer.js` 能否正常跑完一轮，klines_cache 目录里最旧的 ~50 个文件 mtime 是否被刷新；
2. 观察 rt-daemon.js 运行下若干分钟后，`eth_whales.json` mtime 是否有新的更新；
3. 观察 5-10 分钟后 `dashboard.db` 主文件 mtime 是否比之前更及时；
4. 确认 `modules/alpha-beta.js` 等下游消费者读取被刷新后的 klines_cache 文件仍能正常解析（数据结构
   未变，理论上无风险，但建议实测一次跑通）。
