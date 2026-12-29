"""Read daily bars for relay research. Stdin: {"codes": [...], "includeBj": true}."""

import json
import math
import os
import re
import sys
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path


def symbol(code):
    if not isinstance(code, str) or not re.fullmatch(r"(?:[03648][0-9]|92)[0-9]{4}", code):
        raise ValueError("invalid A-share code")
    return ("sh" if code[0] == "6" else "sz" if code[0] in "03" else "bj") + code


def change(bar):
    if bar is None:
        return None
    close, prev = bar.close_price_milli, bar.last_close_price_milli
    if not all(type(price) is int and price > 0 for price in (close, prev)):
        return None
    pct = Decimal((close - prev) * 100) / prev
    return float(pct.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def by_date(series, key):
    if series is None or series.code != key[2:]:
        return {}
    result = {}
    for bar in series.bars:
        day = bar.time.date().isoformat()
        if day in result:
            raise ValueError("duplicate daily bar")
        result[day] = bar
    return result


def beijing_pools(client, dates):
    # This is a reconstruction with today's stock list, not an exchange archive.
    roster = client.codes.latest_stock_list("bj")
    entries = {symbol(s.code): s for s in roster}
    if not entries or len(entries) != len(roster) or any(
        not key.startswith("bj") or not s.name for key, s in entries.items()
    ):
        raise ValueError("invalid Beijing roster")
    # Include a warm-up session so the beginning of the chart has a prior close.
    stocks = client.bars.get(list(entries), period="day", count=121, adjust=None, batch_size=40)
    pools = {day: {"bjUp": [], "bjBroken": []} for day in dates}
    for key, stock in entries.items():
        series = stocks.get(key)
        if not series or series.code != stock.code or series.adjust_mode != "none":
            raise ValueError("incomplete unadjusted Beijing bars")
        bars = by_date(series, key)
        if not bars:
            if stock.previous_close_price == 0:
                continue  # Listed in the code directory before the first trade.
            raise ValueError("empty Beijing bars")
        first = min(bars)
        for day in dates:
            if day not in pools or day < first:
                continue
            bar = bars.get(day)
            if not bar:
                # A suspended stock and a missing quote cannot be distinguished.
                del pools[day]
                continue
            prev, high, close = bar.last_close_price_milli, bar.high_price_milli, bar.close_price_milli
            if day == first and not prev:
                continue
            if not all(type(p) is int and p > 0 for p in (prev, high, close)):
                del pools[day]
                continue
            # Source prices use thousandths of a yuan; round 130% to whole fen.
            limit = ((prev * 13 + 50) // 100) * 10
            if close > high or high > limit:
                del pools[day]
            elif high == limit:
                kind = "bjUp" if close == limit else "bjBroken"
                pools[day][kind].append({"code": stock.code, "name": stock.name})
    return pools


def collect(client, codes, include_bj=False):
    symbols = sorted({symbol(code) for code in codes})
    indices = ["sh000001", "sz399001", "sh880863"]
    bars = client.bars.get(indices, period="day", count=120, batch_size=40)
    sh, sz, proxy = (by_date(bars.get(key), key) for key in indices)
    days = {}
    if sh.keys() != sz.keys() or proxy.keys() - sh.keys():
        raise ValueError("inconsistent market sessions")
    for day in sorted(sh):
        amounts = (sh[day].amount, sz[day].amount)
        if not all(a and a > 0 and math.isfinite(a) for a in amounts):
            raise ValueError("missing market turnover")
        bar = proxy.get(day)
        up, down = (bar.up_count, bar.down_count) if bar else (None, None)
        if not all(type(n) is int and n >= 0 for n in (up, down)):
            up = down = None
        days[day] = {
            "date": day,
            "turnover": round(sum(amounts) / 1e8),
            "proxyPct": change(bar),
            "advancers": up,
            "decliners": down,
            "returns": {},
        }
    if not days:
        raise ValueError("no common market sessions")

    if include_bj:
        try:
            pools = beijing_pools(client, days)
        except Exception:
            pools = {}
            print("Beijing daily bars incomplete", file=sys.stderr)
        for date, day in days.items():
            day.update(pools.get(date, {"bjUp": None, "bjBroken": None}))

    # A failed stock batch must not discard the index series. The caller
    # withholds the equal-weight metric unless its entire cohort is covered.
    for start in range(0, len(symbols), 40):
        batch = symbols[start:start + 40]
        try:
            stocks = client.bars.get(batch, period="day", count=120, batch_size=40)
        except Exception:
            print("stock bar batch unavailable", file=sys.stderr)
            break
        for key in batch:
            for day, bar in by_date(stocks.get(key), key).items():
                pct = change(bar)
                if day in days and pct is not None:
                    days[day]["returns"][key[2:]] = pct
                    if getattr(bar, "low_price_milli", 0) and 0 < bar.low_price_milli < bar.high_price_milli:
                        days[day].setdefault("ranged", []).append(key[2:])
    return {"days": list(days.values())}


def main():
    payload = json.load(sys.stdin)
    codes = payload["codes"]
    if not isinstance(codes, list):
        raise ValueError("expected codes array")
    try:
        import eltdx
    except ModuleNotFoundError as exc:
        if exc.name != "eltdx" or os.name != "nt" or not os.getenv("APPDATA"):
            raise
        sys.path.append(str(Path(os.environ["APPDATA"]) / "Python/Python313/site-packages"))
        import eltdx
    with eltdx.Client(timeout=6) as client:
        if payload.get("marketDates"):
            from relayMarket import market_pools
            data = {"days": market_pools(client, payload["marketDates"], symbol, by_date)}
        else:
            data = collect(client, codes, include_bj=payload.get("includeBj") is True)
    json.dump(data, sys.stdout, allow_nan=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
