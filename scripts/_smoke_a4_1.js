// 临时只读冒烟：P2-A4-1 验证 liquidity/sqrtPrice 能从 The Graph 拉到非空。
// 只查询、只打印，不写任何库。
// 注意：fetchByField 是分页拉取（first=1 会逐桶翻页直至最新），冒烟必须传 gte=最新时间戳
//      以便单页即停，避免触发全历史回拉。
const { post, toPoolKey, fetchPoolHourDatas, fetchPoolDayDatas, fetchPool } = require('../modules/thegraph');

const POOL = '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640';

async function main() {
  const key = toPoolKey(POOL);
  console.log('poolKey =', key);

  // 1) 按任务指定的最小查询：poolHourDatas(first:1) —— 取最新一条
  const hourQ = `
    query($pool: String!) {
      poolHourDatas(first: 1, where: { pool: $pool }, orderBy: periodStartUnix, orderDirection: desc) {
        periodStartUnix liquidity sqrtPrice
      }
    }`;
  const hourRes = await post(hourQ, { pool: key });
  const hour = (hourRes.poolHourDatas || [])[0] || null;
  console.log('\n[poolHourDatas first:1]');
  console.log(JSON.stringify(hour, null, 2));
  console.log('liquidity  =', hour && hour.liquidity, '| type:', typeof (hour && hour.liquidity));
  console.log('sqrtPrice  =', hour && hour.sqrtPrice, '| type:', typeof (hour && hour.sqrtPrice));

  // 2) 按任务指定的最小查询：poolDayDatas(first:1) —— 取最新一条
  const dayQ = `
    query($pool: String!) {
      poolDayDatas(first: 1, where: { pool: $pool }, orderBy: date, orderDirection: desc) {
        date liquidity sqrtPrice
      }
    }`;
  const dayRes = await post(dayQ, { pool: key });
  const day = (dayRes.poolDayDatas || [])[0] || null;
  console.log('\n[poolDayDatas first:1]');
  console.log(JSON.stringify(day, null, 2));
  console.log('liquidity  =', day && day.liquidity, '| type:', typeof (day && day.liquidity));
  console.log('sqrtPrice  =', day && day.sqrtPrice, '| type:', typeof (day && day.sqrtPrice));

  // 3) 复用模块函数端到端：gte 传最新时间戳，单页即停，验证 normalizeRow 输出 liquidity/sqrt_price 字符串
  if (hour && Number.isFinite(parseInt(hour.periodStartUnix, 10))) {
    const gteH = parseInt(hour.periodStartUnix, 10);
    const hourRows = await fetchPoolHourDatas(POOL, gteH, { first: 1 });
    console.log('\n[fetchPoolHourDatas gte=latest, first:1]');
    console.log(JSON.stringify(hourRows, null, 2));
    console.log('行含 liquidity/sqrt_price 字符串:',
      hourRows.every(r => typeof r.liquidity === 'string' && typeof r.sqrt_price === 'string'));
  }

  if (day && Number.isFinite(parseInt(day.date, 10))) {
    const gteD = parseInt(day.date, 10);
    const dayRows = await fetchPoolDayDatas(POOL, gteD, { first: 1 });
    console.log('\n[fetchPoolDayDatas gte=latest, first:1]');
    console.log(JSON.stringify(dayRows, null, 2));
    console.log('行含 liquidity/sqrt_price 字符串:',
      dayRows.every(r => typeof r.liquidity === 'string' && typeof r.sqrt_price === 'string'));
  }

  // 4) fetchPool 验证 token0/token1 id/symbol/decimals + createdAtTimestamp
  const pool = await fetchPool(POOL);
  console.log('\n[fetchPool]');
  console.log(JSON.stringify(pool, null, 2));

  // 5) 判定
  const hOk = hour && typeof hour.liquidity === 'string' && hour.liquidity !== '' &&
    typeof hour.sqrtPrice === 'string' && hour.sqrtPrice !== '';
  const dOk = day && typeof day.liquidity === 'string' && day.liquidity !== '' &&
    typeof day.sqrtPrice === 'string' && day.sqrtPrice !== '';
  console.log('\n=== 冒烟判定 ===');
  console.log('hour liquidity/sqrtPrice 非空且为字符串:', !!hOk);
  console.log('day  liquidity/sqrtPrice 非空且为字符串:', !!dOk);

  if (!hOk && !dOk) {
    console.error('\n[FAIL] liquidity/sqrtPrice 均为空 —— 疑似 schema 字段名差异，需改查 pool 实体交叉确认');
    process.exit(2);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('冒烟异常:', e && e.message ? e.message : e);
  process.exit(1);
});
