const API = "https://api.bybit.eu/v5/market";
const SYMBOLS = ["BTCUSDC", "ETHUSDC"];
const WORKER_URL = "https://bybit-ai-trader.deniz-cayan.workers.dev/market-check";
const STRATEGIES = [
  { name: "sma_trend200", trend200: true },
  { name: "donchian_wide", strategy: "donchian", stop: 0.03, take: 0.06 },
  { name: "rsi_bounce", strategy: "rsi_bounce" }
];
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
    .filter((c) => c.start + Number(interval) * 60000 <= Date.now())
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
function backtest(symbol, list, opt = {}) {
  const closes = list.map((c) => c.close), fee = 0.001;
  const stop = opt.stop || 0.02, take = opt.take || 0.04;
  let balance = 1000, peak = 1000, maxDD = 0, pos = null;
  const profits = [];
  for (let i = 210; i < list.length - 1; i++) {
    const c = list[i], next = list[i + 1];
    if (pos) {
      let exit = null;
      if (c.low <= pos.entry * (1 - stop)) exit = pos.entry * (1 - stop);
      else if (c.high >= pos.entry * (1 + take)) exit = pos.entry * (1 + take);
      else if (signalAt(closes, i, opt, list).signal === "SELL_WATCH") exit = next.open;
      if (exit !== null) {
        const net = pos.qty * exit * (1 - fee);
        profits.push(net - pos.cost); balance += net; pos = null;
      }
    }
    if (!pos && signalAt(closes, i, opt, list).signal === "BUY_WATCH") {
      const qty = balance * 0.2 / (next.open * (1 + fee));
      const cost = qty * next.open * (1 + fee);
      balance -= cost;
      pos = { time: next.time, entry: next.open, qty, cost };
    }
    const equity = balance + (pos ? pos.qty * c.close : 0);
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
  }
  const finalEquity = balance + (pos ? pos.qty * list[list.length - 1].close : 0);
  const wins = profits.filter((p) => p > 0).length;
  return {
    name: opt.name, symbol, candles: list.length,
    returnPercent: round((finalEquity - 1000) / 10),
    maxDrawdownPercent: round(maxDD * 100), trades: profits.length,
    winRatePercent: profits.length ? round(wins / profits.length * 100) : 0,
  };
}
async function backtestVariants(symbol, interval = "15") {
  const list = await candles(symbol, 5000, interval);
  return STRATEGIES.map((opt) => backtest(symbol, list, opt));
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
async function scanUniverse(limit = 20, interval = "60") {
  const excluded = new Set(["EURCUSDC"]);
  const symbols = (await topSymbols())
    .filter((s) => !excluded.has(s.symbol)).slice(0, limit);
  const results = [], errors = [];
  for (const item of symbols) {
    try {
      const list = await candles(item.symbol, 3000, interval);
      if (list.length < 500) throw new Error(`мало свечей: ${list.length}`);
      results.push({
        symbol: item.symbol, turnover24h: item.turnover24h, candles: list.length,
        variants: STRATEGIES.map((opt) => backtest(item.symbol, list, opt))
      });
    } catch (e) {
      errors.push({ symbol: item.symbol, error: String(e?.message || e) });
    }
  }
  const summary = STRATEGIES.map((opt) => {
    const rows = results.map((r) => r.variants.find((v) => v.name === opt.name));
    const returns = rows.map((r) => r.returnPercent).sort((a, b) => a - b);
    const mid = Math.floor(returns.length / 2);
    return {
      name: opt.name, symbols: rows.length,
      positive: rows.filter((r) => r.returnPercent > 0).length,
      averageReturn: round(avg(returns)),
      medianReturn: round(returns.length % 2 ? returns[mid] : (returns[mid - 1] + returns[mid]) / 2),
      totalTrades: rows.reduce((s, r) => s + r.trades, 0),
      worstDrawdown: round(Math.max(...rows.map((r) => r.maxDrawdownPercent)))
    };
  });
  return { interval, limit, summary, results, errors };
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
      if (url.pathname === "/scan") {
        const limit = Math.min(30, Math.max(1, Number(url.searchParams.get("limit") || 20)));
        const interval = url.searchParams.get("interval") || "60";
        if (!["15", "60"].includes(interval)) {
          return Response.json({ error: "interval только 15 или 60" }, { status: 400 });
        }
        return Response.json({
          bot: "BYBIT AI TRADER", mode: "UNIVERSE SCAN - NO REAL MONEY",
          timestamp: new Date().toISOString(),
          ...(await scanUniverse(limit, interval))
        });
      }
      if (url.pathname === "/backtest") {
        const symbol = url.searchParams.get("symbol") || "BTCUSDC";
        const interval = url.searchParams.get("interval") || "15";
        if (!symbol.endsWith("USDC") || !["15", "60"].includes(interval)) {
          return Response.json({ error: "Нужна USDC-пара и interval 15 или 60" }, { status: 400 });
        }
        return Response.json({
          bot: "BYBIT AI TRADER", mode: "BACKTEST - NO REAL MONEY",
          timestamp: new Date().toISOString(), interval, variants: await backtestVariants(symbol, interval)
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