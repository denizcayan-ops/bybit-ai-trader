const BYBIT_API = "https://api.bybit.eu/v5/market";
const SYMBOLS = ["BTCUSDC", "ETHUSDC"];

async function bybitGet(path, params) {
  const url = new URL(`${BYBIT_API}/${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    headers: { accept: "application/json" }
  });

  const text = await response.text();
  let data;

  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `Bybit вернул не JSON, HTTP ${response.status}: ${text.slice(0, 120)}`
    );
  }

  if (!response.ok || data.retCode !== 0) {
    throw new Error(`Bybit error HTTP ${response.status}: ${JSON.stringify(data)}`);
  }

  return data.result;
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function sma(closes, period) {
  return average(closes.slice(-period));
}

function rsi(closes, period = 14) {
  const changes = [];
  for (let i = closes.length - period; i < closes.length; i++) {
    changes.push(closes[i] - closes[i - 1]);
  }

  const gains = changes.map((change) => Math.max(change, 0));
  const losses = changes.map((change) => Math.max(-change, 0));
  const avgGain = average(gains);
  const avgLoss = average(losses);

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function round(value, digits = 2) {
  return Number(value.toFixed(digits));
}

async function analyzeSymbol(symbol) {
  const [tickerResult, klineResult] = await Promise.all([
    bybitGet("tickers", { category: "spot", symbol }),
    bybitGet("kline", {
      category: "spot",
      symbol,
      interval: "15",
      limit: "100"
    })
  ]);

  const ticker = tickerResult.list?.[0];
  if (!ticker) {
    throw new Error(`${symbol}: Bybit вернул пустой ticker`);
  }

  const candles = (klineResult.list || [])
    .slice(1)
    .map((candle) => ({
      time: new Date(Number(candle[0])).toISOString(),
      open: Number(candle[1]),
      high: Number(candle[2]),
      low: Number(candle[3]),
      close: Number(candle[4]),
      volume: Number(candle[5])
    }))
    .reverse();

  if (candles.length < 50) {
    throw new Error(`${symbol}: недостаточно свечей: ${candles.length}`);
  }

  const closes = candles.map((candle) => candle.close);
  const lastClose = closes[closes.length - 1];
  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const rsi14 = rsi(closes, 14);

  let signal = "HOLD";
  let reason = "Нет сильного подтверждения тренда";

  if (sma20 > sma50 && lastClose > sma20 && rsi14 >= 45 && rsi14 <= 65) {
    signal = "BUY_WATCH";
    reason = "Тренд вверх, цена выше SMA20, RSI не перегрет";
  } else if (sma20 < sma50 && lastClose < sma20 && rsi14 >= 35 && rsi14 <= 55) {
    signal = "SELL_WATCH";
    reason = "Тренд вниз, цена ниже SMA20, RSI не перепродан";
  } else if (rsi14 > 70) {
    reason = "RSI выше 70: рынок перегрет, покупать опасно";
  } else if (rsi14 < 30) {
    reason = "RSI ниже 30: рынок перепродан, продавать опасно";
  }

  return {
    symbol,
    price: Number(ticker.lastPrice),
    change24h: round(Number(ticker.price24hPcnt) * 100),
    timeframe: "15m",
    lastClosedCandle: candles[candles.length - 1].time,
    lastClose: round(lastClose),
    sma20: round(sma20),
    sma50: round(sma50),
    rsi14: round(rsi14),
    trend: sma20 > sma50 ? "UP" : "DOWN",
    signal,
    reason
  };
}

async function getMarketAnalysis() {
  const settled = await Promise.allSettled(SYMBOLS.map(analyzeSymbol));
  const market = [];
  const errors = [];

  for (const result of settled) {
    if (result.status === "fulfilled") {
      market.push(result.value);
    } else {
      errors.push(String(result.reason?.message || result.reason));
    }
  }

  return { market, errors };
}

export default {
  async fetch() {
    const { market, errors } = await getMarketAnalysis();

    return Response.json(
      {
        bot: "BYBIT AI TRADER",
        mode: "READ ONLY - PAPER SIGNALS",
        timestamp: new Date().toISOString(),
        market,
        errors
      },
      { status: market.length > 0 ? 200 : 502 }
    );
  },

  async scheduled(controller, env, ctx) {
    const response = await fetch(
      "https://bybit-ai-trader.deniz-cayan.workers.dev/market-check"
    );
    const result = await response.json();

    console.log(JSON.stringify({
      event: "scheduled_market_check",
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
      status: response.status,
      market: result.market,
      errors: result.errors
    }));

    if (result.errors?.length > 0) {
      console.error("Market data errors:", result.errors);
    }
  }
};