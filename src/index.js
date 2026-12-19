const BYBIT_API = "https://api.bybit.eu/v5/market/tickers";
const SYMBOLS = ["BTCUSDC", "ETHUSDC"];

async function getTicker(symbol) {
  const url = new URL(BYBIT_API);
  url.searchParams.set("category", "spot");
  url.searchParams.set("symbol", symbol);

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
      `${symbol}: Bybit вернул не JSON, HTTP ${response.status}: ${text.slice(0, 120)}`
    );
  }

  if (!response.ok || data.retCode !== 0) {
    throw new Error(`${symbol}: Bybit error HTTP ${response.status}: ${JSON.stringify(data)}`);
  }

  const ticker = data.result?.list?.[0];
  if (!ticker) {
    throw new Error(`${symbol}: Bybit вернул пустой список`);
  }

  return {
    symbol,
    price: Number(ticker.lastPrice),
    change24h: Number(ticker.price24hPcnt) * 100
  };
}

async function getMarketData() {
  const settled = await Promise.allSettled(SYMBOLS.map(getTicker));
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
    const { market, errors } = await getMarketData();

    return Response.json(
      {
        bot: "BYBIT AI TRADER",
        mode: "READ ONLY",
        timestamp: new Date().toISOString(),
        market,
        errors
      },
      { status: market.length > 0 ? 200 : 502 }
    );
  },

  async scheduled(controller, env, ctx) {
    const { market, errors } = await getMarketData();

    console.log(JSON.stringify({
      event: "scheduled_market_check",
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
      market,
      errors
    }));

    if (errors.length > 0) {
      console.error("Market data errors:", errors);
    }
  }
};