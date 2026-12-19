const API = "https://api.bybit.eu/v5/market";
const SYMBOLS = ["BTCUSDC", "ETHUSDC"];
const WORKER_URL = "https://bybit-ai-trader.deniz-cayan.workers.dev/market-check";
const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const round = (v) => Number(v.toFixed(2));
async function bybit(path, params) {
  const url = new URL(`${API}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Bybit HTTP ${res.status}`); }
  if (!res.ok || data.retCode !== 0) throw new Error(`Bybit: ${JSON.stringify(data)}`);
  return data.result;
}
function rsi(closes) {
  let gain = 0, loss = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain += Math.max(d, 0); loss += Math.max(-d, 0);
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}
function signalAt(closes, i, opt = {}, list = null) {
  const close = closes[i];
  const sma20 = avg(closes.slice(i - 19, i + 1));
  const sma50 = avg(closes.slice(i - 49, i + 1));
  const sma200 = i >= 199 ? avg(closes.slice(i - 199, i + 1)) : null;
  const rsi14 = rsi(closes.slice(i - 14, i + 1));
  let signal = "HOLD";
  if (opt.strategy && list) {
    if (opt.strategy === "donchian") {
      const high20 = Math.max(...list.slice(i - 20, i).map((c) => c.high));
      const low10 = Math.min(...list.slice(i - 10, i).map((c) => c.low));
      if (close > high20 && sma200 && close > sma200) signal = "BUY_WATCH";
      else if (close < low10) signal = "SELL_WATCH";
    } else if (opt.strategy === "rsi_bounce") {
      const prev = rsi(closes.slice(i - 15, i));
      if (prev < 30 && rsi14 >= 30 && close > sma50) signal = "BUY_WATCH";
      else if (rsi14 > 60 || close < sma20) signal = "SELL_WATCH";
    }
  } else {
    const trendOk = !opt.trend200 || (sma200 && close > sma200 && sma50 > sma200);
    if (trendOk && sma20 > sma50 && close > sma20 && rsi14 >= 45 && rsi14 <= 65) {
      signal = "BUY_WATCH";
    } else if (sma20 < sma50 && close < sma20 && rsi14 >= 35 && rsi14 <= 55) {
      signal = "SELL_WATCH";
    }
  }
  return { signal, sma20, sma50, rsi14, close };
}
async function candles(symbol, total = 100, interval = "15") {
  const map = new Map();
  let end;
  while (map.size < total) {
    const p = { category: "spot", symbol, interval, limit: "1000" };
    if (end) p.end = String(end);
    const list = (await bybit("kline", p)).list || [];
    if (!list.length) break;
    list.forEach((c) => map.set(Number(c[0]), {
      start: Number(c[0]), time: new Date(Number(c[0])).toISOString(),
      open: Number(c[1]), high: Number(c[2]), low: Number(c[3]), close: Number(c[4])
    }));
    end = Math.min(...list.map((c) => Number(c[0]))) - 1;
    if (list.length < 1000) break;
  }
  return [...map.values()]
    .filter((c) => c.start + (interval === "D" ? 86400000 : Number(interval) * 60000) <= Date.now())
    .sort((a, b) => a.start - b.start).slice(-total);
}
async function analyze(symbol) {
  const [tickers, list] = await Promise.all([
    bybit("tickers", { category: "spot", symbol }), candles(symbol, 100)
  ]);
  const t = tickers.list?.[0];
  if (!t || list.length < 50) throw new Error(`${symbol}: мало данных`);
  const s = signalAt(list.map((c) => c.close), list.length - 1);
  return { symbol, price: Number(t.lastPrice),
    change24h: round(Number(t.price24hPcnt) * 100), timeframe: "15m",
    lastClose: round(s.close), sma20: round(s.sma20), sma50: round(s.sma50),
    rsi14: round(s.rsi14), trend: s.sma20 > s.sma50 ? "UP" : "DOWN", signal: s.signal };
}
async function topSymbols() {
  const data = await bybit("tickers", { category: "spot" });
  return (data.list || []).filter((t) => t.symbol.endsWith("USDC"))
    .map((t) => ({
      symbol: t.symbol, price: Number(t.lastPrice),
      change24h: round(Number(t.price24hPcnt) * 100),
      turnover24h: round(Number(t.turnover24h))
    })).sort((a, b) => b.turnover24h - a.turnover24h);
}
async function momentumTest(limit = 20) {
  const established = ["BTCUSDC", "ETHUSDC", "SOLUSDC", "XRPUSDC", "ADAUSDC",
    "DOGEUSDC", "LINKUSDC", "LTCUSDC", "AVAXUSDC", "NEARUSDC", "AAVEUSDC",
    "UNIUSDC", "XLMUSDC", "ALGOUSDC", "HBARUSDC"];
  const items = established.map((symbol) => ({ symbol }));
  const series = [];
  for (const item of items) {
    const list = await candles(item.symbol, 1000, "D");
    series.push({ symbol: item.symbol, byTime: new Map(list.map((c) => [c.start, c.close])) });
  }
  const times = [...series[0].byTime.keys()].sort((a, b) => a - b);
  series.forEach((s) => {
    s.closes = times.map((t) => s.byTime.get(t) ?? null); delete s.byTime;
  });
  const start = 200;
  function simulate(opt) {
    let equity = 1000, peak = 1000, maxDD = 0, weights = new Map(), rebalances = 0;
    const btc = series.find((s) => s.symbol === "BTCUSDC");
    const simStart = start + (opt.startOffset || 0);
    for (let i = simStart; i < times.length - 1; i++) {
      if ((i - simStart) % opt.hold === 0) {
        const universe = series.slice(0, opt.universe || 20)
          .filter((s) => !(opt.exclude || []).includes(s.symbol));
        let ranked = universe
          .filter((s) => s.closes[i] && s.closes[i - opt.lookback])
          .filter((s) => !opt.absolute || (
            s.closes[i] / s.closes[i - opt.lookback] > 1 &&
            s.closes[i] > avg(s.closes.slice(i - 199, i + 1).filter(Boolean))
          ))
          .map((s) => ({
          symbol: s.symbol, score: s.closes[i] / s.closes[i - opt.lookback] - 1
        })).sort((a, b) => b.score - a.score).slice(0, opt.top);
        if (opt.btcFilter) {
          const sma200 = avg(btc.closes.slice(i - 199, i + 1));
          if (btc.closes[i] <= sma200) ranked = [];
        }
        const next = new Map(ranked.map((r) => [r.symbol, (opt.exposure || 1) / ranked.length]));
        let turnover = 0;
        new Set([...weights.keys(), ...next.keys()]).forEach((symbol) => {
          turnover += Math.abs((next.get(symbol) || 0) - (weights.get(symbol) || 0));
        });
        equity *= 1 - turnover * 0.001;
        weights = next; rebalances++;
      }
      let change = 0;
      weights.forEach((weight, symbol) => {
        const s = series.find((x) => x.symbol === symbol);
        if (s.closes[i] && s.closes[i + 1]) {
          change += weight * (s.closes[i + 1] / s.closes[i] - 1);
        }
      });
      equity *= 1 + change;
      peak = Math.max(peak, equity);
      maxDD = Math.max(maxDD, (peak - equity) / peak);
    }
    return {
      name: opt.name, returnPercent: round((equity - 1000) / 10),
      maxDrawdownPercent: round(maxDD * 100), rebalances,
      holdings: [...weights.keys()]
    };
  }
  const base = { lookback: 30, hold: 7, top: 3 };
  const variants = [
    { ...base, name: "relative_mom30_top3" },
    { ...base, name: "absolute_mom30_top3", absolute: true },
    { ...base, name: "absolute_mom60_top3", lookback: 60, absolute: true },
    { ...base, name: "absolute_mom90_top3", lookback: 90, absolute: true },
    { ...base, name: "absolute_mom30_top5", top: 5, absolute: true },
    { ...base, name: "absolute_mom30_monthly", hold: 30, absolute: true },
    { ...base, name: "absolute_mom30_btc_filter", absolute: true, btcFilter: true },
    { ...base, name: "absolute_mom30_half_cash", absolute: true, exposure: 0.5 },
    { ...base, name: "btc_trend_or_cash", top: 1, absolute: true, universe: 1 }
  ].map(simulate);
  const btc = series.find((s) => s.symbol === "BTCUSDC");
  const last = times.length - 1;
  const benchmarks = {
    btcHoldPercent: round((btc.closes[last] / btc.closes[start] - 1) * 100),
    equalWeightHoldPercent: round(avg(series
      .filter((s) => s.closes[start] && s.closes[last])
      .map((s) => (s.closes[last] / s.closes[start] - 1) * 100)))
  };
  return {
    symbols: series.map((s) => s.symbol), candles: times.length,
    from: new Date(times[start]).toISOString(), to: new Date(times[last]).toISOString(),
    variants, benchmarks
  };
}
async function marketAnalysis() {
  const settled = await Promise.allSettled(SYMBOLS.map(analyze));
  const market = [], errors = [];
  settled.forEach((r) => r.status === "fulfilled"
    ? market.push(r.value) : errors.push(String(r.reason?.message || r.reason)));
  return { market, errors };
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/symbols") {
        const symbols = await topSymbols();
        return Response.json({
          bot: "BYBIT AI TRADER", mode: "USDC PAIRS - READ ONLY",
          timestamp: new Date().toISOString(), count: symbols.length, symbols
        });
      }
      if (url.pathname === "/momentum") {
        const limit = Math.min(30, Math.max(5, Number(url.searchParams.get("limit") || 30)));
        return Response.json({
          bot: "BYBIT AI TRADER", mode: "MOMENTUM TEST - NO REAL MONEY",
          timestamp: new Date().toISOString(), ...(await momentumTest(limit))
        });
      }
    } catch (e) {
      return Response.json({ error: String(e?.message || e) }, { status: 502 });
    }
    const { market, errors } = await marketAnalysis();
    return Response.json({
      bot: "BYBIT AI TRADER", mode: "READ ONLY - PAPER SIGNALS",
      timestamp: new Date().toISOString(), market, errors
    }, { status: market.length ? 200 : 502 });
  },
  async scheduled(controller) {
    const res = await fetch(WORKER_URL);
    const result = await res.json();
    console.log(JSON.stringify({ event: "scheduled_market_check",
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
      status: res.status, market: result.market, errors: result.errors }));
    if (result.errors?.length) console.error("Market data errors:", result.errors);
  }
};