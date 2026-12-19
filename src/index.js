const API = "https://api.bybit.eu/v5/market";
const WORKER_URL = "https://bybit-ai-trader.deniz-cayan.workers.dev/paper-check";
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
async function paperCheck(env) {
  if (!env.PAPER) throw new Error("KV binding PAPER не подключён");
  const list = await candles("BTCUSDC", 100, "D");
  const closes = list.map((c) => c.close);
  const last = list[list.length - 1];
  const date = new Date(last.start).toISOString().slice(0, 10);
  const price = last.close;
  const sma60 = avg(closes.slice(-60));
  let state = await env.PAPER.get("state", "json");
  if (!state) {
    state = {
      startedAt: new Date().toISOString(), cash: 1000, btc: 0,
      inMarket: false, lastDate: null, trades: [], history: []
    };
  }
  let action = "HOLD_CASH";
  if (state.lastDate !== date) {
    const threshold = sma60 * (state.inMarket ? 0.99 : 1.01);
    const shouldHold = price > threshold;
    if (shouldHold && !state.inMarket) {
      state.btc = state.cash * 0.999 / price;
      state.cash = 0;
      state.inMarket = true;
      action = "BUY";
      state.trades.push({ date, action, price: round(price), btc: state.btc });
    } else if (!shouldHold && state.inMarket) {
      state.cash = state.btc * price * 0.999;
      state.btc = 0;
      state.inMarket = false;
      action = "SELL";
      state.trades.push({ date, action, price: round(price), cash: round(state.cash) });
    } else {
      action = state.inMarket ? "HOLD_BTC" : "HOLD_CASH";
    }
    state.lastDate = date;
    const equity = state.cash + state.btc * price;
    state.history.push({ date, price: round(price), equity: round(equity), action });
    state.trades = state.trades.slice(-100);
    state.history = state.history.slice(-365);
    await env.PAPER.put("state", JSON.stringify(state));
  } else {
    action = state.inMarket ? "HOLD_BTC" : "HOLD_CASH";
  }
  const equity = state.cash + state.btc * price;
  return {
    strategy: "BTC SMA60 daily + hysteresis 1%",
    date, price: round(price), sma60: round(sma60),
    entryThreshold: round(sma60 * 1.01), exitThreshold: round(sma60 * 0.99),
    action, inMarket: state.inMarket,
    cash: round(state.cash), btc: state.btc,
    equity: round(equity), returnPercent: round((equity - 1000) / 10),
    trades: state.trades, history: state.history.slice(-30)
  };
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/paper" || url.pathname === "/paper-check") {
        return Response.json({
          bot: "BYBIT AI TRADER", mode: "PAPER PORTFOLIO - NO REAL MONEY",
          timestamp: new Date().toISOString(), ...(await paperCheck(env))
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
      event: "scheduled_paper_check",
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
      status: res.status, paper: result, errors: result.errors
    }));
    if (result.errors?.length) console.error("Market data errors:", result.errors);
  }
};