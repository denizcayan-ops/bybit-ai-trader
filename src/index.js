const API = "https://api.bybit.eu/v5/market";
const SYMBOLS = ["BTCUSDC", "ETHUSDC"];
const WORKER_URL = "https://bybit-ai-trader.deniz-cayan.workers.dev/market-check";
async function bybit(path, params) {
  const url = new URL(`${API}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { accept: "application/json" }
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`Bybit не JSON, HTTP ${res.status}: ${text.slice(0, 100)}`); }
  if (!res.ok || data.retCode !== 0) {
    throw new Error(`Bybit HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data.result;
}
const avg = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const round = (v) => Number(v.toFixed(2));
function rsi(closes) {
  let gain = 0, loss = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain += Math.max(d, 0);
    loss += Math.max(-d, 0);
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function emaAt(closes, i, period) {
  const k = 2 / (period + 1);
  let value = closes[Math.max(0, i - 299)];
  for (let j = Math.max(1, i - 299); j <= i; j++) {
    value = closes[j] * k + value * (1 - k);
  }
  return value;
}
function signalAt(closes, i, opt = {}, list = null) {
  const fast = opt.fast || 20, slow = opt.slow || 50;
  const close = closes[i];
  const sma20 = avg(closes.slice(i - fast + 1, i + 1));
  const sma50 = avg(closes.slice(i - slow + 1, i + 1));
  const sma200 = i >= 199 ? avg(closes.slice(i - 199, i + 1)) : null;
  const rsi14 = rsi(closes.slice(i - 14, i + 1));
  const trendOk = !opt.trend200 || (sma200 && close > sma200 && sma50 > sma200);
  let signal = "HOLD";
  if (opt.strategy && list) {
    if (opt.strategy === "donchian") {
      const high20 = Math.max(...list.slice(i - 20, i).map((c) => c.high));
      const low10 = Math.min(...list.slice(i - 10, i).map((c) => c.low));
      if (close > high20 && sma200 && close > sma200) signal = "BUY_WATCH";
      else if (close < low10) signal = "SELL_WATCH";
    } else if (opt.strategy === "bollinger") {
      const window = closes.slice(i - 19, i + 1);
      const sd = Math.sqrt(avg(window.map((v) => (v - sma20) ** 2)));
      if (close < sma20 - 2 * sd && rsi14 < 35) signal = "BUY_WATCH";
      else if (close >= sma20) signal = "SELL_WATCH";
    } else if (opt.strategy === "ema") {
      const ema9 = emaAt(closes, i, 9), ema21 = emaAt(closes, i, 21);
      if (ema9 > ema21 && close > ema21 && sma200 && close > sma200 &&
          rsi14 >= 45 && rsi14 <= 65) signal = "BUY_WATCH";
      else if (ema9 < ema21) signal = "SELL_WATCH";
    } else if (opt.strategy === "rsi_bounce") {
      const prevRsi = rsi(closes.slice(i - 15, i));
      if (prevRsi < 30 && rsi14 >= 30 && close > sma50) signal = "BUY_WATCH";
      else if (rsi14 > 60 || close < sma20) signal = "SELL_WATCH";
    }
    return { signal, sma20, sma50, sma200, rsi14, close };
  }
  if (trendOk && sma20 > sma50 && close > sma20 &&
      rsi14 >= (opt.rsiMin ?? 45) && rsi14 <= (opt.rsiMax ?? 65)) {
    signal = "BUY_WATCH";
  } else if (sma20 < sma50 && close < sma20 && rsi14 >= 35 && rsi14 <= 55) {
    signal = "SELL_WATCH";
  }
  return { signal, sma20, sma50, sma200, rsi14, close };
}
function mapCandle(c) {
  return {
    start: Number(c[0]),
    time: new Date(Number(c[0])).toISOString(),
    open: Number(c[1]), high: Number(c[2]),
    low: Number(c[3]), close: Number(c[4])
  };
}
async function candles(symbol, total = 100) {
  const map = new Map();
  let end;
  while (map.size < total) {
    const params = { category: "spot", symbol, interval: "15", limit: "1000" };
    if (end) params.end = String(end);
    const list = (await bybit("kline", params)).list || [];
    if (!list.length) break;
    list.forEach((c) => map.set(Number(c[0]), mapCandle(c)));
    end = Math.min(...list.map((c) => Number(c[0]))) - 1;
    if (list.length < 1000) break;
  }
  return [...map.values()]
    .filter((c) => c.start + 900000 <= Date.now())
    .sort((a, b) => a.start - b.start)
    .slice(-total);
}
async function analyze(symbol) {
  const [tickerData, list] = await Promise.all([
    bybit("tickers", { category: "spot", symbol }),
    candles(symbol, 100)
  ]);
  const ticker = tickerData.list?.[0];
  if (!ticker || list.length < 50) throw new Error(`${symbol}: мало данных`);
  const closes = list.map((c) => c.close);
  const s = signalAt(closes, closes.length - 1);
  let reason = "Нет подтверждения";
  if (s.signal === "BUY_WATCH") reason = "Тренд вверх";
  if (s.signal === "SELL_WATCH") reason = "Тренд вниз";
  if (s.rsi14 > 70) reason = "RSI > 70";
  if (s.rsi14 < 30) reason = "RSI < 30";
  return {
    symbol,
    price: Number(ticker.lastPrice),
    change24h: round(Number(ticker.price24hPcnt) * 100),
    timeframe: "15m",
    lastClosedCandle: list[list.length - 1].time,
    lastClose: round(s.close),
    sma20: round(s.sma20), sma50: round(s.sma50),
    rsi14: round(s.rsi14),
    trend: s.sma20 > s.sma50 ? "UP" : "DOWN",
    signal: s.signal, reason
  };
}
function backtest(symbol, list, opt = {}) {
  const closes = list.map((c) => c.close);
  const fee = 0.001;
  let balance = 1000, peak = 1000, maxDD = 0, pos = null;
  const trades = [];
  for (let i = 210; i < list.length - 1; i++) {
    const c = list[i], next = list[i + 1];
    if (pos) {
      let exit = null, why = null;
      if (c.low <= pos.entry * (1 - (opt.stop || 0.02))) { exit = pos.entry * (1 - (opt.stop || 0.02)); why = "STOP_LOSS"; }
      else if (c.high >= pos.entry * (1 + (opt.take || 0.04))) { exit = pos.entry * (1 + (opt.take || 0.04)); why = "TAKE_PROFIT"; }
      else if (signalAt(closes, i, opt, list).signal === "SELL_WATCH") {
        exit = next.open; why = "SELL_SIGNAL";
      }
      if (exit !== null) {
        const net = pos.qty * exit * (1 - fee);
        const profit = net - pos.cost;
        balance += net;
        trades.push({
          entryTime: pos.time, exitTime: c.time,
          entryPrice: round(pos.entry), exitPrice: round(exit),
          profit: round(profit),
          profitPercent: round(profit / pos.cost * 100),
          reason: why
        });
        pos = null;
      }
    }
    if (!pos && signalAt(closes, i, opt, list).signal === "BUY_WATCH") {
      const budget = balance * 0.2;
      const qty = budget / (next.open * (1 + fee));
      const cost = qty * next.open * (1 + fee);
      balance -= cost;
      pos = { time: next.time, entry: next.open, qty, cost };
    }
    const equity = balance + (pos ? pos.qty * c.close : 0);
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
  }
  const finalEquity = balance + (pos ? pos.qty * list[list.length - 1].close : 0);
  const wins = trades.filter((t) => t.profit > 0).length;
  return {
    name: opt.name || "base",
    symbol, timeframe: "15m", candles: list.length,
    startBalance: 1000, finalEquity: round(finalEquity),
    returnPercent: round((finalEquity - 1000) / 10),
    maxDrawdownPercent: round(maxDD * 100),
    trades: trades.length, wins, losses: trades.length - wins,
    winRatePercent: trades.length ? round(wins / trades.length * 100) : 0,
    openPosition: pos ? { entryTime: pos.time, entryPrice: round(pos.entry) } : null
  };
}
async function backtestVariants(symbol) {
  const list = await candles(symbol, 5000);
  const variants = [
    { name: "sma_trend200", trend200: true },
    { name: "donchian20", strategy: "donchian" },
    { name: "bollinger_reversion", strategy: "bollinger" },
    { name: "ema9_21_trend200", strategy: "ema" },
    { name: "rsi_bounce", strategy: "rsi_bounce" },
    { name: "donchian_wide", strategy: "donchian", stop: 0.03, take: 0.06 },
    { name: "bollinger_wide", strategy: "bollinger", stop: 0.03, take: 0.06 }
  ];
  return variants.map((opt) => {
    const r = backtest(symbol, list, opt);
    return r;
  });
}
async function marketAnalysis() {
  const settled = await Promise.allSettled(SYMBOLS.map(analyze));
  const market = [], errors = [];
  settled.forEach((r) => r.status === "fulfilled"
    ? market.push(r.value)
    : errors.push(String(r.reason?.message || r.reason)));
  return { market, errors };
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/backtest") {
      const symbol = url.searchParams.get("symbol") || "BTCUSDC";
      if (!SYMBOLS.includes(symbol)) {
        return Response.json({ error: "Только BTCUSDC или ETHUSDC" }, { status: 400 });
      }
      try {
        return Response.json({
          bot: "BYBIT AI TRADER",
          mode: "BACKTEST FAMILIES - NO REAL MONEY",
          timestamp: new Date().toISOString(),
          variants: await backtestVariants(symbol)
        });
      } catch (e) {
        return Response.json({ error: String(e?.message || e) }, { status: 502 });
      }
    }
    const { market, errors } = await marketAnalysis();
    return Response.json({
      bot: "BYBIT AI TRADER",
      mode: "READ ONLY - PAPER SIGNALS",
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