const API = "https://api.bybit.eu/v5/market";
const WORKER_URL = "https://bybit-ai-trader.deniz-cayan.workers.dev/market-check";
const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const round = (v) => Number(v.toFixed(2));
async function bybit(path, params) {
  const url = new URL(`${API}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.retCode !== 0) {
    throw new Error(`Bybit HTTP ${res.status}`);
  }
  return data.result;
}
async function candles(symbol, total, interval) {
  const map = new Map();
  let end;
  while (map.size < total) {
    const p = { category: "spot", symbol, interval, limit: "1000" };
    if (end) p.end = String(end);
    const list = (await bybit("kline", p)).list || [];
    if (!list.length) break;
    list.forEach((c) => map.set(Number(c[0]), {
      start: Number(c[0]), close: Number(c[4])
    }));
    end = Math.min(...list.map((c) => Number(c[0]))) - 1;
    if (list.length < 1000) break;
  }
  const step = interval === "D" ? 86400000 : Number(interval) * 60000;
  return [...map.values()]
    .filter((c) => c.start + step <= Date.now())
    .sort((a, b) => a.start - b.start).slice(-total);
}
async function ticker(symbol) {
  const data = await bybit("tickers", { category: "spot", symbol });
  const t = data.list?.[0];
  if (!t) throw new Error(`${symbol}: нет данных`);
  return {
    symbol, price: Number(t.lastPrice),
    change24h: round(Number(t.price24hPcnt) * 100)
  };
}
async function marketCheck() {
  const settled = await Promise.allSettled(["BTCUSDC", "ETHUSDC"].map(ticker));
  const market = [], errors = [];
  settled.forEach((r) => r.status === "fulfilled"
    ? market.push(r.value) : errors.push(String(r.reason?.message || r.reason)));
  return { market, errors };
}
function simulate(closes, period, hysteresis = 0) {
  const start = 100;
  let equity = 1000, peak = 1000, maxDD = 0, inMarket = false, switches = 0;
  for (let i = start; i < closes.length - 1; i++) {
    const sma = avg(closes.slice(i - period + 1, i + 1));
    const threshold = sma * (inMarket ? 1 - hysteresis : 1 + hysteresis);
    const next = closes[i] > threshold;
    if (next !== inMarket) {
      equity *= 1 - 0.001;
      switches++;
      inMarket = next;
    }
    if (inMarket) equity *= closes[i + 1] / closes[i];
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
  }
  return {
    returnPercent: round((equity - 1000) / 10),
    maxDrawdownPercent: round(maxDD * 100), switches, inMarket
  };
}
async function momentumTest() {
  const list = await candles("BTCUSDC", 1000, "D");
  const closes = list.map((c) => c.close);
  const variants = [
    ["btc_sma20_daily", 20, 0], ["btc_sma30_daily", 30, 0],
    ["btc_sma40_daily", 40, 0], ["btc_sma50_daily", 50, 0],
    ["btc_sma60_daily", 60, 0], ["btc_sma75_daily", 75, 0],
    ["btc_sma100_daily", 100, 0], ["btc_sma50_hyst0_5", 50, 0.005],
    ["btc_sma50_hyst1", 50, 0.01], ["btc_sma50_hyst2", 50, 0.02],
    ["btc_sma40_hyst1", 40, 0.01], ["btc_sma60_hyst1", 60, 0.01]
  ].map(([name, period, hysteresis]) => ({
    name, ...simulate(closes, period, hysteresis)
  }));
  return {
    candles: list.length,
    from: new Date(list[100].start).toISOString(),
    to: new Date(list[list.length - 1].start).toISOString(),
    variants,
    benchmarks: {
      btcHoldPercent: round((closes[closes.length - 1] / closes[100] - 1) * 100)
    }
  };
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/momentum") {
        return Response.json({
          bot: "BYBIT AI TRADER", mode: "BTC TREND TEST - NO REAL MONEY",
          timestamp: new Date().toISOString(), ...(await momentumTest())
        });
      }
    } catch (e) {
      return Response.json({ error: String(e?.message || e) }, { status: 502 });
    }
    const { market, errors } = await marketCheck();
    return Response.json({
      bot: "BYBIT AI TRADER", mode: "READ ONLY - PAPER SIGNALS",
      timestamp: new Date().toISOString(), market, errors
    }, { status: market.length ? 200 : 502 });
  },
  async scheduled(controller) {
    const res = await fetch(WORKER_URL);
    const result = await res.json();
    console.log(JSON.stringify({
      event: "scheduled_market_check",
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
      status: res.status, market: result.market, errors: result.errors
    }));
    if (result.errors?.length) console.error("Market data errors:", result.errors);
  }
};