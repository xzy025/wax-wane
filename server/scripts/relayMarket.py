"""Reconstruct matched limit pools from a single unadjusted TDX market scan."""
from collections import Counter


def classify(key, index, prev, high, close):
    # Do not infer a limit on the first five sessions of a mainland IPO.
    if index < (1 if key.startswith("bj") else 5) or not prev:
        return None
    factor = 13 if key.startswith("bj") else 12 if key[2:].startswith(("30", "68")) else 11
    ceiling = ((prev * factor + 50) // 100) * 10
    if high != ceiling:
        return None
    return "up" if close == ceiling else "broken"


def market_pools(client, dates, symbol, by_date):
    roster = client.codes.latest_stock_list()
    stocks = {symbol(s.code): s for s in roster}
    counts = Counter(k[:2] for k in stocks)
    if (len(stocks) != len(roster) or counts["sh"] < 2000 or
            counts["sz"] < 2500 or counts["bj"] < 300):
        raise ValueError("incomplete A-share roster")
    days = {d: {"date": d, "up": [], "broken": [], "observed": 0,
                "roster": len(stocks)} for d in dates}
    keys = list(stocks)
    for offset in range(0, len(keys), 80):
        batch = keys[offset:offset+80]
        for attempt in range(3):
            try:
                quotes = client.bars.get(batch, period="day", count=len(dates)+6,
                                         batch_size=40, adjust=None)
                if any(k not in quotes or quotes[k].adjust_mode != "none" for k in batch):
                    raise ValueError("incomplete market batch")
                break
            except Exception:
                if attempt == 2:
                    raise
        for key in batch:
            stock = stocks[key]
            bars = by_date(quotes[key], key)
            if not bars and stock.previous_close_price != 0:
                raise ValueError("unavailable stock series")
            for i, (d, bar) in enumerate(sorted(bars.items())):
                if d not in days:
                    continue
                prev, high, close = bar.last_close_price_milli, bar.high_price_milli, bar.close_price_milli
                if not (high >= close > 0) or (i and not prev):
                    raise ValueError("invalid price")
                day = days[d]
                day["observed"] += 1
                kind = classify(key, i, prev, high, close)
                if kind:
                    day[kind].append({"code": stock.code, "name": stock.name,
                                      "prev": prev, "high": high, "close": close})
    for day in days.values():
        if day["observed"] < day["roster"] * 0.95:
            raise ValueError("insufficient daily coverage")
    return list(days.values())