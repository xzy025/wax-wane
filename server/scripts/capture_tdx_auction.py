"""Export a read-only TdxAiData sample. Each explicit capture may consume SDK credits."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
import re
import sys
import tempfile

from probe_tdx_auction import SH, probe, sdk_environment, seconds


def check_calendar(day):
    holidays = os.environ.get("A_SHARE_HOLIDAYS") or os.environ.get("TRADING_HOLIDAYS", "")
    if day.weekday() >= 5 or day.isoformat() in {value.strip() for value in holidays.split(",")}:
        raise ValueError("Weekend or configured holiday")
    path = os.environ.get("TRADING_CALENDAR_FILE") or os.environ.get("A_SHARE_TRADING_CALENDAR_FILE")
    if path:
        calendar = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        if (not isinstance(calendar, dict) or calendar.get("schemaVersion") != "cn-trading-calendar-v1"
                or not isinstance(calendar.get("tradingDates"), list)
                or day.isoformat() not in calendar["tradingDates"]):
            raise ValueError("Trading date not confirmed by local calendar")


def check_window(day, phase, mode, when):
    start = dt.datetime.combine(day, dt.time(9, int(phase[2:])), SH)
    if mode == "live":
        if not start <= when < start + dt.timedelta(minutes=1):
            raise ValueError("Outside the first minute of the selected phase")
    elif when < start.replace(minute=25):
        raise ValueError("Replay needs a completed auction")


def validate_codes(codes):
    # Prefix and suffix must agree before the suffix is stripped in the interchange file.
    pattern = r"(?:6[0-9]{5}\.SH|[03][0-9]{5}\.SZ|(?:[48][0-9]|92)[0-9]{4}\.BJ)"
    if (not codes or len(codes) > 20000 or len({code[:6] for code in codes}) != len(codes)
            or not all(re.fullmatch(pattern, code) for code in codes)):
        raise ValueError("Supply unique A-share codes with matching .SH, .SZ or .BJ suffixes")


def publish(target, payload):
    # Link only after the complete file is closed. An existing live sample must
    # never be clobbered by another worker or a later replay.
    temp = tempfile.NamedTemporaryFile(dir=target.parent, delete=False)
    path = Path(temp.name)
    try:
        with temp:
            temp.write(json.dumps(payload, allow_nan=False).encode("utf-8"))
        os.link(path, target)
    finally:
        path.unlink(missing_ok=True)


def now():
    return dt.datetime.now(SH)


def capture(out, phase, replay, codes, ini):
    validate_codes(codes)
    started = now()
    mode = "replay" if replay else "live"
    day = replay or started.date()
    check_calendar(day)
    check_window(day, phase, mode, started)
    folder = out / day.isoformat()
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / (phase + ".json")
    if target.exists():
        raise FileExistsError("Already captured")
    with sdk_environment(ini) as env:
        check_window(day, phase, mode, now())
        response = probe(phase, day.strftime("%Y%m%d"), codes, env)
        received = now()
    check_window(day, phase, mode, received)
    if received < started:
        raise ValueError("Clock moved backwards during capture")
    if response["status"] != "returned":
        raise ValueError("SDK " + response["status"])
    rows = []
    for symbol in codes:
        entry = response["records"][symbol]
        if entry["status"] != "sampled":
            continue
        if mode == "live" and seconds(entry["last"]) > seconds(received.strftime("%H%M%S")):
            raise ValueError("SDK returned a future tick")
        rows.append({"code": symbol[:6], **entry["point"]})
    if not rows:
        raise ValueError("No valid ticks in the target window")
    publish(target, {"version": 1, "source": "tdxaidata", "date": day.isoformat(), "phase": phase,
                     "capturedAt": received.isoformat(timespec="milliseconds"), "mode": mode,
                     "requested": len(codes), "rows": rows})
    return len(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-ini", help="Local Windows INI path, never the key")
    parser.add_argument("--out", type=Path, required=True, help="Local exchange folder outside the repository")
    parser.add_argument("--phase", choices=("0915", "0920"), required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--live", action="store_true")
    mode.add_argument("--replay", type=dt.date.fromisoformat, metavar="YYYY-MM-DD")
    parser.add_argument("codes", nargs="+")
    args = parser.parse_args()
    try:
        count = capture(args.out, args.phase, args.replay, args.codes, args.client_ini)
    except FileExistsError:
        print("Target already exists, no overwrite", file=sys.stderr)
        return 1
    except (OSError, ImportError):
        print("Check local SDK, INI and output folder (hard links required)", file=sys.stderr)
        return 1
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(f"Published {args.phase} sample, {count}/{len(args.codes)} valid")
    return 0 if count == len(args.codes) else 3


if __name__ == "__main__":
    sys.exit(main())
