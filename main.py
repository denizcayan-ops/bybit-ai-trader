
import json
import urllib.request
import urllib.error
import urllib.parse

BASE_URL = "https://api.bybit.com/v5/market/tickers"


def get_price(symbol):
    params = urllib.parse.urlencode({
        "category": "spot",
        "symbol": symbol
    })

    url = f"{BASE_URL}?{params}"

    request = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0"}
    )

    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            data = json.loads(response.read().decode("utf-8"))

        if data.get("retCode") != 0:
            print(f"Bybit API error: {data}")
            return None, None

        tickers = data["result"]["list"]

        if not tickers:
            print(f"No ticker found for {symbol}")
            return None, None

        ticker = tickers[0]

        price = float(ticker["lastPrice"])
        change = float(ticker["price24hPcnt"]) * 100

        return price, change

    except urllib.error.HTTPError as error:
        print(f"HTTP Error: {error.code}")
        print(error.read().decode("utf-8", errors="replace"))
        return None, None

    except Exception as error:
        print(f"Connection error: {error}")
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
