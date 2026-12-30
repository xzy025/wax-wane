"""Audit local tdx_quotes evidence. Never query the provider or publish a snapshot."""
import argparse
import datetime as dt
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re
import struct

SH = dt.timezone(dt.timedelta(hours=8))
STAGES = ("0915", "0920", "0925")


def stamp(value):
    t = dt.datetime.fromisoformat(value)
    if t.utcoffset() is None:
        raise ValueError("missing timezone")
    return t.astimezone(SH)


def num(value):
    if not re.fullmatch(r"[0-9]{1,16}(?:\.[0-9]{1,8})?", str(value)):
        raise ValueError("invalid number")
    return Decimal(str(value))


def f32(value):
    return struct.unpack('!f', struct.pack('!f', float(value)))[0]


def compare_amount(price, lots, unit, reported):
    expected = price * lots * unit
    # Reproduction experiment only. This is not a tolerance for final trade imports.
    calc = f32(f32(f32(price) * f32(lots)) * f32(unit))
    if expected == reported:
        status = "exact"
    elif abs(Decimal.from_float(calc) - reported) <= Decimal("0.0005"):
        status = "float32_candidate"
    else:
        status = "mismatch"
    return dict(recomputed=str(expected), delta=str(reported - expected), amountCheck=status)


def audit_quote(row, start, scheduled):
    code = row["code"]
    quote = row["quote"]
    h, b = quote["HQInfo"], quote["BaseInfo"]
    if (not isinstance(code, str) or not re.fullmatch("[036][0-9]{5}", code)
            or b["Code"] != code or str(row["setcode"]) != ("1" if code.startswith("6") else "0")
            or str(b.get("Setcode", "0")) != str(row["setcode"])):
        raise ValueError("security mismatch")
    request, response = stamp(row["requestTime"]), stamp(row["responseTime"])
    raw_time = str(h["HQTime"])
    if not re.fullmatch(r"[0-9]{5,6}", raw_time):
        raise ValueError("invalid quote clock")
    market = dt.datetime.strptime(str(h["HQDate"]) + raw_time.zfill(6),
                                  "%Y%m%d%H%M%S").replace(tzinfo=SH)
    end = start + dt.timedelta(minutes=5)
    if not (start <= request <= response < end and start <= market <= response):
        raise ValueError("wrong stage or clock order")
    offset = int((market-start).total_seconds())
    result = dict(code=code, market=market.strftime("%H:%M:%S"), offsetSeconds=offset,
                  requestDelayMs=round((request-scheduled).total_seconds()*1000),
                  responseMs=round((response-request).total_seconds()*1000),
                  ageMs=round((response-market).total_seconds()*1000))
    amo = quote.get("ProInfo", {}).get("OpenAmo")
    result["openAmo"] = None if amo is None else str(num(amo))
    if start.minute == 25:
        # Do not apply the virtual book convention to post-auction quotes.
        result["kind"] = "post_auction_snapshot"
        result["amountCheck"] = "unconfirmed"
        if any(v is None for v in (h.get("Open"), h.get("Volume"), h.get("Amount"), amo)):
            return result
        price, lots, unit = num(h["Open"]), num(h["Volume"]), num(b["Unit"])
        result.update(open=str(price), volume=str(lots), amount=str(num(h["Amount"])))
        if not price or not lots or unit != 100:
            return result
        result.update(compare_amount(price, lots, unit, num(amo)))
        if num(h["Amount"]) != num(amo):
            result["amountCheck"] = "mismatch"
        return result
    result["kind"] = "target_window" if offset <= 10 else "late_snapshot"
    book = quote["BspInfo"]
    first = book[0]
    price, lots = num(first["BuyP"]), num(first["BuyV"])
    unit = num(b["Unit"])
    if (price <= 0 or price != num(first["SellP"]) or lots != num(first["SellV"])
            or lots <= 0 or unit != 100):
        raise ValueError("virtual match not reconciled")
    result.update(compare_amount(price, lots, unit, num(amo)))
    second = book[1] if len(book)>1 else {}
    # Report the actual side keys, never synthesize an omitted side as zero.
    result.update(virtualPrice=str(price), matchedLots=str(lots),
                  secondLevel={k: str(num(second[k])) for k in ("BuyV", "SellV") if k in second})
    return result


def audit(doc, date, stage, codes):
    start = dt.datetime.combine(date, dt.time(9, int(stage[2:])), SH)
    scheduled = stamp(doc["scheduledAt"])
    if (stage not in STAGES or doc["stage"] != stage
            or doc["fetchedBy"] != "workbuddy-tdx-mcp/tdx_quotes"
            or not start <= scheduled < start+dt.timedelta(minutes=1)):
        raise ValueError("invalid schedule")
    rows = doc["quotes"]
    if len(rows) != len(codes) or {r["code"] for r in rows} != set(codes):
        raise ValueError("duplicate or incomplete sample")
    return [audit_quote(r, start, scheduled) for r in rows]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="YYYY-MM-DD directory")
    parser.add_argument("--codes", nargs="+", default=["600000", "000001", "300750"])
    args = parser.parse_args()
    date = dt.date.fromisoformat(args.directory.name)
    if len(set(args.codes)) != len(args.codes):
        parser.error("duplicate codes")
    report = {}
    status = 0
    for stage in STAGES:
        path = args.directory / (stage + "-raw.json")
        try:
            if path.is_symlink() or path.stat().st_size > 8*1024*1024:
                raise ValueError()
            raw = json.loads(path.read_text(encoding="utf-8-sig"), parse_float=Decimal)
            report[stage] = audit(raw, date, stage, args.codes)
            if any(r.get("amountCheck") == "mismatch" for r in report[stage]):
                status = 2
            if any(r["kind"] == "late_snapshot" or r.get("amountCheck") in ("unconfirmed", "float32_candidate") for r in report[stage]):
                status = max(status, 1)
        except FileNotFoundError:
            report[stage] = "missing"
            status = max(status, 1)
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, InvalidOperation):
            report[stage] = "invalid"
            status = 2
    print(json.dumps(report, indent=2))
    return status


if __name__ == "__main__":
    raise SystemExit(main())
