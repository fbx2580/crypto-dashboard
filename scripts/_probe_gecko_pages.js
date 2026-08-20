const axios = require('axios');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pages = [1, 2, 5, 10, 20, 50, 100, 200, 400, 600, 800, 1000, 1500, 2000, 3000];
(async () => {
  for (const pg of pages) {
    try {
      const r = await axios.get(`https://api.geckoterminal.com/api/v2/networks/bsc/dexes/pancakeswap-v3-bsc/pools?page=${pg}`, { timeout: 30000, validateStatus: s => true });
      const d = r.data.data || [];
      const first = d[0]?.attributes;
      console.log(`page=${pg} status=${r.status} len=${d.length} first_vol_h24=${first?.volume_usd?.h24} first_addr=${d[0]?.attributes?.address}`);
    } catch (e) {
      console.log(`page=${pg} ERR ${e.message}`);
    }
    await sleep(11000);
  }
})();
