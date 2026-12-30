"""Audit local tdx_quotes evidence. Optional export is exclusively for research replay."""
import argparse
import datetime as dt
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re
import struct
import sys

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


def replay_metadata(rows, raw):
    # Copy only fields needed for the local audit, never the complete provider response.
    for item, quote in zip(rows, raw["quotes"], strict=True):
        name = quote["quote"]["BaseInfo"]["Name"]
        if (not isinstance(name, str) or not name.strip()
                or not re.fullmatch(r"[\u3400-\u9fffA-Za-z0-9 *.-]{1,30}", name)):
            raise ValueError("invalid security name")
        item.update(name=name, requestTime=stamp(quote["requestTime"]).isoformat(),
                    responseTime=stamp(quote["responseTime"]).isoformat())


def export_replay(root, date, report):
    # Reuse the existing local atomic, no-overwrite publisher. No SDK calls.
    from capture_tdx_auction import publish

    names = {}
    for stage in STAGES:
        rows = report[stage]
        if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
            raise ValueError("missing or invalid stage")
        for row in rows:
            if (row["amountCheck"] not in ("exact", "float32_candidate")
                    or names.setdefault(row["code"], row["name"]) != row["name"]):
                raise ValueError("unverified data")
    folder = root / date.isoformat()
    folder.mkdir(parents=True, exist_ok=True)
    if folder.is_symlink() or folder.resolve().parent != root.resolve():
        raise ValueError("unexpected export directory")
    publish(folder / "quotes-audit.json", dict(
        version=1, date=date.isoformat(), source="workbuddy-tdx-mcp/tdx_quotes", stages=report))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="YYYY-MM-DD directory")
    parser.add_argument("--codes", nargs="+", default=["600000", "000001", "300750"])
    parser.add_argument("--export-replay", type=Path, metavar="ROOT",
                        help="Write ROOT/YYYY-MM-DD/quotes-audit.json only if all stages validate")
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
            if args.export_replay is not None:
                replay_metadata(report[stage], raw)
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
    if args.export_replay is None:
        return status
    try:
        export_replay(args.export_replay, date, report)
    except FileExistsError:
        print("Replay already exists. Refusing to overwrite.", file=sys.stderr)
        return 2
    except (OSError, ValueError):
        print("Replay not exported. Check all three stages and output path.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
