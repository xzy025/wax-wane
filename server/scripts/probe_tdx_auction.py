"""Read-only TdxAiData capability probe. No trade calls, persistence or amount estimates."""
import argparse
import contextlib
import datetime as dt
import io
import json
import math
import os
from pathlib import Path
import shutil
import tempfile
import re
import subprocess
import sys
import time
from importlib.metadata import version

FIELDS = ["Time", "Price", "Volume", "LeaveQty"]
SH = dt.timezone(dt.timedelta(hours=8))


def seconds(raw):
    if not re.fullmatch(r"[0-9]{6}", str(raw)):
        raise ValueError
    stamp = dt.datetime.strptime(str(raw), "%H%M%S")
    return stamp.hour * 3600 + stamp.minute * 60 + stamp.second


def number(raw):
    if isinstance(raw, bool):
        raise ValueError
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError
    return value


def inspect_curve(record):
    if not record:
        return {"status": "empty"}
    try:
        cols = [record[k] for k in FIELDS]
        if not all(isinstance(c, list) for c in cols):
            raise ValueError
        points = []
        for stamp, price, volume, left in zip(*cols, strict=True):
            t = seconds(stamp)
            if not seconds("091500") <= t <= seconds("092500") or (points and t <= points[-1]):
                raise ValueError
            if number(price) <= 0 or number(volume) < 0:
                raise ValueError
            number(left)
            points.append(t)
    except (ValueError, TypeError, KeyError, OverflowError):
        return {"status": "invalid"}
    if not points:
        return {"status": "empty"}
    offsets = {}
    for start in ("091500", "092000"):
        offsets[start] = next((t - seconds(start) for t in points
                               if 0 <= t - seconds(start) <= 10), None)
    return {"status": "sampled" if None not in offsets.values() else "missing_window",
            "count": len(points), "first": cols[0][0], "last": cols[0][-1],
            "offset_seconds": offsets, "has_092500_tick": seconds("092500") in points}


def inspect_window(record, phase, date):
    """Expose only the first matching raw tick, without assigning direction or units."""
    summary = inspect_curve(record)
    if "offset_seconds" not in summary:
        return summary
    # The four normal fields contain only wall-clock times. Reject conflicting
    # date evidence if a vendor build adds it to the response.
    for key in ("Date", "HQDate"):
        if key in record:
            values = record[key] if isinstance(record[key], list) else [record[key]]
            if not values or any(str(value).replace("-", "") != date for value in values):
                return {"status": "wrong_date"}
    offset = summary["offset_seconds"][phase + "00"]
    if offset is None:
        return {"status": "missing_window"}
    stamp = phase + f"{offset:02d}"
    i = record["Time"].index(stamp)
    return {"status": "sampled", "last": summary["last"],
            "point": {"time": stamp, "price": number(record["Price"][i]),
                      "volume": number(record["Volume"][i]), "leaveQty": number(record["LeaveQty"][i])}}


def inspect_snapshot(record):
    if not record:
        return {"status": "empty"}
    try:
        if any(number(record[k]) <= 0 for k in ("Open", "Volume", "Amount")):
            raise ValueError
    except (ValueError, TypeError, KeyError, OverflowError):
        return {"status": "unconfirmed"}
    return {"status": "fields_present"}


def query(kind, date, codes):
    # Capture SDK prints locally. Some SDK errors return empty records and exit zero.
    log = io.StringIO()
    with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
        from tdxaidata import tqs
        started = time.perf_counter()
        if kind in ("curve", "0915", "0920"):
            data = tqs.get_call_auction_batch(stock_list=codes, field_list=FIELDS, type=1, date=date)
            check = inspect_curve if kind == "curve" else lambda row: inspect_window(row, kind, date)
        else:
            data = tqs.get_market_snapshot_batch(stock_list=codes)
            check = inspect_snapshot
        elapsed = round(1000 * (time.perf_counter() - started))
    if "tokenkey insufficient or key error" in log.getvalue().lower():
        return {"status": "quota_or_key_error"}
    if "token" in log.getvalue().lower():
        return {"status": "token_error"}
    if log.getvalue().strip() or not isinstance(data, dict):
        return {"status": "sdk_diagnostic"}
    return {"status": "returned", "elapsed_ms": elapsed,
            "records": {code: check(data.get(code)) for code in codes}}


@contextlib.contextmanager
def sdk_environment(client_ini):
    env = os.environ.copy()
    if not client_ini:
        yield env
        return
    # Use the installed SDK binaries and hosts, never load the legacy client DLL.
    from tdxaidata import __file__ as package
    lib = Path(package).parent / "lib"
    token = re.search(rb"(?im)^[ \t]*token[ \t]*=([^\r\n]+)", Path(client_ini).read_bytes())
    if not token or not token[1].strip():
        raise ValueError("Missing client token")
    with tempfile.TemporaryDirectory(prefix="wax-tdx-test-") as tmp:
        folder = Path(tmp)
        for file in lib.glob("*.dll"):
            shutil.copyfile(file, folder / file.name)
        ini, count = re.subn(rb"(?im)^token=[^\r\n]*", lambda _: b"token=" + token[1].strip(),
                             (lib / "TdxAiData.ini").read_bytes())
        if count != 1 or not (folder / "TdxAiData.dll").is_file():
            raise ValueError("Windows SDK layout not supported")
        (folder / "TdxAiData.ini").write_bytes(ini)
        env["TDX_AI_DATA_LIB"] = str(folder / "TdxAiData.dll")
        yield env


def probe(kind, date, codes, env):
    try:
        p = subprocess.run([sys.executable, "-B", __file__, "--worker", kind, date, *codes],
                           capture_output=True, timeout=30, env=env)
        if p.returncode == 0:
            return json.loads(p.stdout)
    except subprocess.TimeoutExpired:
        return {"status": "timeout"}
    except (ValueError, UnicodeError):
        pass
    return {"status": "sdk_failure"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", choices=("curve", "snapshot", "0915", "0920"), help=argparse.SUPPRESS)
    parser.add_argument("--client-ini", help="Windows client INI path, never pass a token")
    parser.add_argument("--curve-only", action="store_true", help="Skip the current snapshot request")
    parser.add_argument("date", help="Curve date YYYYMMDD. Snapshot is always current.")
    parser.add_argument("codes", nargs="*", default=["600000.SH", "000001.SZ", "300750.SZ"])
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]{8}", args.date):
        parser.error("Expected YYYYMMDD")
    try:
        date = dt.datetime.strptime(args.date, "%Y%m%d").date()
    except ValueError:
        parser.error("Invalid date")
    if date > dt.datetime.now(SH).date():
        parser.error("Future date")
    if len(set(args.codes)) != len(args.codes) or not all(
            re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", code) for code in args.codes):
        parser.error("Use unique codes with .SH, .SZ or .BJ suffixes")
    if args.worker:
        print(json.dumps(query(args.worker, args.date, args.codes)))
        return 0
    try:
        sdk = version("tdxaidata")
    except ImportError:
        parser.error("Install tdxaidata in a dedicated environment")
    report = {"sdk": sdk, "curve_requested_date": args.date, "started": dt.datetime.now(SH).isoformat(),
              "units_verified": False, "live_latency_verified": False, "final_trade_verified": False}
    ok = True
    checks = [("curve", "sampled")]
    if not args.curve_only:
        checks.append(("snapshot_now", "fields_present"))
    try:
        with sdk_environment(args.client_ini) as env:
            for kind, expected in checks:
                result = probe(kind.split("_")[0], args.date, args.codes, env)
                report[kind] = result
                ok &= all(result.get("records", {}).get(code, {}).get("status") == expected
                          for code in args.codes)
                if result["status"] != "returned":
                    break
    except (OSError, ValueError):
        parser.error("Check local client INI, SDK files and temporary directory")
    print(json.dumps(report, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
