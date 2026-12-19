const BYBIT_API = "https://api.bybit.eu/v5/market/tickers";

async function getPrice(symbol) {
  const url = new URL(BYBIT_API);
  url.searchParams.set("category", "spot");
  url.searchParams.set("symbol", symbol);

  const response = await fetch(url);
  const data = await response.json();

  if (!response.ok || data.retCode !== 0) {
    throw new Error(`Bybit error for ${symbol}: ${JSON.stringify(data)}`);
  }

  const ticker = data.result.list[0];

  return {
    symbol,
    price: Number(ticker.lastPrice),
    change24h: Number(ticker.price24hPcnt) * 100
  };
}

export default {
  async fetch(request) {
    try {
      const results = await Promise.all([
        getPrice("BTCUSDT"),
        getPrice("ETHUSDT")
      ]);

      return new Response(JSON.stringify({
        bot: "BYBIT AI TRADER",
        mode: "READ ONLY",
        timestamp: new Date().toISOString(),
        market: results
      }, null, 2), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store"
        }
      });
    } catch (error) {
      return new Response(JSON.stringify({
        error: error.message
      }, null, 2), {
        status: 502,
        headers: {
          "Content-Type": "application/json"
        }
      });
    }
  }
};