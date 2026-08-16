#!/usr/bin/env node
// QA: 诊断 KINGPINS/WETH 池为何 pool_axis 无数据
const graph = require('../modules/thegraph');

const id = '0x745ed21124474c643bd14a8a924f611e18e928f5';

(async () => {
  const day = await graph.fetchPoolDayDatas(id, 0, {});
  const hour = await graph.fetchPoolHourDatas(id, 0, {});
  console.log(`poolDayDatas count = ${day.length}`);
  console.log(`poolHourDatas count = ${hour.length}`);
  if (day.length) console.log('day[0..2] =', JSON.stringify(day.slice(0,3)));
  if (hour.length) console.log('hour[0..2] =', JSON.stringify(hour.slice(0,3)));
  if (day.length) {
    const d0 = new Date(day[0].time * 1000).toISOString();
    const d1 = new Date(day[day.length-1].time * 1000).toISOString();
    console.log(`day range: ${d0} .. ${d1}`);
  }
  if (hour.length) {
    const h0 = new Date(hour[0].time * 1000).toISOString();
    const h1 = new Date(hour[hour.length-1].time * 1000).toISOString();
    console.log(`hour range: ${h0} .. ${h1}`);
  }
})();
