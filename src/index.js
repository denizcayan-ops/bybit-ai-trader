
const BYBIT_API = "https://api.bybit.eu/v5/market/tickers";

async function getMarketData() {
  const results = [];

  for (const symbol of ["BTCUSDT", "ETHUSDT"]) {
    const url = new URL(BYBIT_API);
    url.searchParams.set("category", "spot");
    url.searchParams.set("symbol", symbol);

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || data.retCode !== 0) {
      throw new Error(`Bybit error: ${JSON.stringify(data)}`);
    }

    const ticker = data.result.list[0];

    results.push({
      symbol,
      price: Number(ticker.lastPrice),
      change24h: Number(ticker.price24hPcnt) * 100
    });
  }

  return results;
}

export default {
  async fetch() {
    try {
      const market = await getMarketData();

      return Response.json({
        bot: "BYBIT AI TRADER",
        mode: "READ ONLY",
        timestamp: new Date().toISOString(),
        market
      });
    } catch (error) {
      return Response.json(
        { error: error.message },
        { status: 502 }
      );
    }
  },

  async scheduled(controller, env, ctx) {
    try {
      const market = await getMarketData();

      console.log(JSON.stringify({
        event: "scheduled_market_check",
        scheduledTime: new Date(controller.scheduledTime).toISOString(),
        market
      }));

    } catch (error) {
      console.error("Scheduled check failed:", error);
    }
  }
};
