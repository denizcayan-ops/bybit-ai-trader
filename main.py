
import json
import urllib.request

BASE_URL = "https://api.bybit.com/v5/market/tickers"

def get_price(symbol):
    url = f"{BASE_URL}?category=spot&symbol={symbol}"

    try:
        request = urllib.request.Request(
            url,
            headers={"User-Agent": "BybitAITrader/1.0"}
        )

        with urllib.request.urlopen(request, timeout=15) as response:
            data = json.loads(response.read())

        ticker = data["result"]["list"][0]

        price = float(ticker["lastPrice"])
        change = float(ticker["price24hPcnt"]) * 100

        return price, change

    except Exception as error:
        print(f"Error for {symbol}: {error}")
        return None, None


def main():
    print("================================")
    print("       BYBIT AI TRADER")
    print("================================")

    for symbol in ["BTCUSDT", "ETHUSDT"]:
        price, change = get_price(symbol)

        if price is not None:
            print(f"\n{symbol}")
            print(f"Price: ${price:,.2f}")
            print(f"24h change: {change:+.2f}%")

    print("\n================================")
    print("Analysis completed.")
    print("Trading mode: SIMULATION ONLY")
    print("================================")


if __name__ == "__main__":
    main()
