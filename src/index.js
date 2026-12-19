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

function signalForCloses(closes, endIndex = closes.length - 1) {
  const lastClose = closes[endIndex];
  const sma20 = average(closes.slice(endIndex - 19, endIndex + 1));
  const sma50 = average(closes.slice(endIndex - 49, endIndex + 1));
  const rsi14 = rsi(closes.slice(endIndex - 14, endIndex + 1), 14);

  let signal = "HOLD";
  if (sma20 > sma50 && lastClose > sma20 && rsi14 >= 45 && rsi14 <= 65) {
    signal = "BUY_WATCH";
  } else if (sma20 < sma50 && lastClose < sma20 && rsi14 >= 35 && rsi14 <= 55) {
    signal = "SELL_WATCH";
  }

  return { signal, sma20, sma50, rsi14, lastClose };
}

async function getCandles(symbol, limit = 100) {
  const result = await bybitGet("kline", {
    category: "spot",
    symbol,
    interval: "15",
    limit: String(limit)
  });

  return (result.list || [])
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
}

async function getCandlesHistory(symbol, total = 5000) {
  const byTime = new Map();
  let end;

  while (byTime.size < total) {
    const params = {
      category: "spot",
      symbol,
      interval: "15",
      limit: "1000"
    };
    if (end) params.end = String(end);

    const result = await bybitGet("kline", params);
    const list = result.list || [];
    if (list.length === 0) break;

    for (const candle of list) {
      const start = Number(candle[0]);
      byTime.set(start, {
        time: new Date(start).toISOString(),
        start,
        open: Number(candle[1]),
        high: Number(candle[2]),
        low: Number(candle[3]),
        close: Number(candle[4]),
        volume: Number(candle[5])
      });
    }

    const oldestStart = Math.min(...list.map((candle) => Number(candle[0])));
    end = oldestStart - 1;
    if (list.length < 1000) break;
  }

  const now = Date.now();
  return [...byTime.values()]
    .filter((candle) => candle.start + 15 * 60 * 1000 <= now)
    .sort((a, b) => a.start - b.start)
    .slice(-total);
}

async function backtestSymbol(symbol) {
  const candles = await getCandlesHistory(symbol, 5000);
  const closes = candles.map((candle) => candle.close);
  const feeRate = 0.001;
  const positionFraction = 0.2;
  const stopLoss = 0.02;
  const takeProfit = 0.04;

  let balance = 1000;
  let peakBalance = balance;
  let maxDrawdown = 0;
  let position = null;
  const trades = [];

  for (let i = 50; i < candles.length - 1; i++) {
    const candle = candles[i];
    const nextCandle = candles[i + 1];

    if (position) {
      const stopPrice = position.entryPrice * (1 - stopLoss);
      const takePrice = position.entryPrice * (1 + takeProfit);
      let exitPrice = null;
      let exit