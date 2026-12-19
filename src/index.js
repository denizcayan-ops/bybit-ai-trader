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

function signalAt(closes, i) {
  const close = closes[i];
  const sma20 = avg(closes.slice(i - 19, i + 1));
  const sma50 = avg(closes.slice(i - 49, i + 1));
  const rsi14 = rsi(closes.slice(i - 14, i + 1));
  let signal = "HOLD";
  if (sma20 > sma50 && close > sma20 && rsi14 >= 45 && rsi14 <= 65) {
    signal = "BUY_WATCH";
  } else if (sma20 < sma50 && close < sma20 && rsi14 >= 35 && rsi14 <= 55) {
    signal = "SELL_WATCH";
  }
  return { signal, sma20, sma50, rsi14, close };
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
  let reason = "Нет сильного подтверждения тренда";
  if (s.signal === "BUY_WATCH") reason = "Тренд вверх, цена выше SMA20, RSI не перегрет";
  if (s.signal === "SELL_WATCH") reason = "Тренд вниз, цена ниже SMA20, RSI не перепродан";
  if (s.rsi14 > 70) reason = "RSI выше 70: рынок перегрет";
  if (s.rsi14 < 30) reason = "RSI ниже 30: рынок перепродан";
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

async function backtest(symbol) {
  const list = await candles(symbol, 5000);
  const closes = list.map((c) => c.close);
  const fee = 0.001;
  let balance = 1000, peak = 1000, maxDD = 0, pos = null;
  const trades = [];

  for (let i = 50; i < list.length - 1; i++) {
    const c = list[i], next = list[i + 1];
    if (pos) {
      let exit = null, why = null;
      if (c.low <= pos.entry * 0.98) { exit = pos.entry * 0.98; why = "STOP_LOSS"; }
      else if (c.high >= pos.entry * 1.04) { exit = pos.entry * 1.04; why = "TAKE_PROFIT"; }
      else if (signalAt(closes, i).signal === "SELL_WATCH") {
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
    if (!pos && signalAt(closes, i).signal === "BUY_WATCH") {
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
    symbol, timeframe: "15m", candles: list.length,
    from: list[0]?.time, to: list[list.length - 1]?.time,
    startBalance: 1000, finalEquity: round(finalEquity),
    returnPercent: round((finalEquity - 1000) / 10),
    maxDrawdownPercent: round(maxDD * 100),
    trades: trades.length, wins, losses: trades.length - wins,
    winRatePercent: trades.length ? round(wins / trades.length * 100) : 0,
    openPosition: pos ? { entryTime: pos.time, entryPrice: round(pos.entry) } : null,
    lastTrades: trades.slice(-10)
  };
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
          mode: "BACKTEST 50 DAYS - NO REAL MONEY",
          timestamp: new Date().toISOString(),
          result: await backtest(symbol)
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