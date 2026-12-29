"""Synthetic fixtures only. No SDK, account, market data or scheduled tasks required."""
import datetime as dt
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import capture_tdx_auction as c
import probe_tdx_auction as p


def curve(*times):
    return {"Time": list(times), "Price": ["13.75"] * len(times),
            "Volume": [0] * len(times), "LeaveQty": ["-12"] * len(times)}


class CaptureTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(c.os.environ, A_SHARE_HOLIDAYS="", TRADING_HOLIDAYS="",
                         TRADING_CALENDAR_FILE="", A_SHARE_TRADING_CALENDAR_FILE="")
        env.start()
        self.addCleanup(env.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.out = Path(temp.name)
        self.day = dt.date(2025, 11, 3)
        self.clock = dt.datetime(2025, 11, 3, 9, 20, 15, tzinfo=p.SH)
        self.path = self.out / self.day.isoformat() / "0920.json"
        self.codes = ["600001.SH", "000001.SZ"]
        self.data = {self.codes[0]: curve("091959", "092002", "092005"),
                     self.codes[1]: curve("092010")}
        self.queries = []

        def query(kind, date, codes, env):
            self.queries.append((kind, date, codes))
            sdk = SimpleNamespace(get_call_auction_batch=lambda **kwargs: self.data)
            with patch.dict(sys.modules, tdxaidata=SimpleNamespace(tqs=sdk)):
                return p.query(kind, date, codes)

        # Never let tests issue a real request.
        probe = patch.object(c, "probe", side_effect=query)
        self.probe = probe.start()
        self.addCleanup(probe.stop)

    def run_capture(self, replay=None):
        with patch.object(c, "now", return_value=self.clock):
            return c.capture(self.out, "0920", replay, self.codes, None)

    def test_first_tick_and_signed_quantity(self):
        self.assertEqual(self.run_capture(), 2)
        result = json.loads(self.path.read_text())
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])
        self.assertEqual(self.queries, [("0920", "20251103", self.codes)])
        self.assertEqual(result, {
            "version": 1, "source": "tdxaidata", "date": "2025-11-03", "phase": "0920",
            "capturedAt": "2025-11-03T09:20:15.000+08:00", "mode": "live", "requested": 2,
            "rows": [{"code": "600001", "time": "092002", "price": 13.75, "volume": 0, "leaveQty": -12},
                     {"code": "000001", "time": "092010", "price": 13.75, "volume": 0, "leaveQty": -12}]
        })

    def test_initial_tick_and_wrong_date(self):
        record = curve("091500", "091503")
        self.assertEqual(p.inspect_window(record, "0915", "20251103")["point"]["time"], "091500")
        record["HQDate"] = "2025-11-04"
        self.assertEqual(p.inspect_window(record, "0915", "20251103")["status"], "wrong_date")

    def test_missing_and_late_ticks(self):
        self.data[self.codes[0]] = curve("091959", "092011")
        self.assertEqual(self.run_capture(), 1)
        result = json.loads(self.path.read_text())
        self.assertEqual(result["requested"], 2)
        self.assertEqual([row["code"] for row in result["rows"]], ["000001"])

    def test_missing_batch_does_not_publish(self):
        self.data.clear()
        with self.assertRaisesRegex(ValueError, "No valid ticks"):
            self.run_capture()
        self.assertFalse(self.path.exists())

    def test_future_tick_or_late_receipt(self):
        self.data[self.codes[0]] = curve("092001", "092100")
        with self.assertRaisesRegex(ValueError, "future tick"):
            self.run_capture()
        with patch.object(c, "now", side_effect=[self.clock, self.clock, self.clock.replace(minute=21)]):
            with self.assertRaisesRegex(ValueError, "Outside"):
                c.capture(self.out, "0920", None, self.codes, None)
        self.assertFalse(self.path.exists())

    def test_late_live_and_premature_replay_rejected_before_query(self):
        for date in (self.day, self.day + dt.timedelta(days=1)):
            with self.assertRaises(ValueError):
                self.run_capture(date)
        self.clock = self.clock.replace(minute=25)
        with self.assertRaises(ValueError):
            self.run_capture()
        self.probe.assert_not_called()
        self.assertEqual(self.run_capture(self.day), 2)
        self.assertEqual(json.loads(self.path.read_text())["mode"], "replay")

    def test_existing_file_is_immutable(self):
        self.run_capture()
        payload = self.path.read_bytes()
        with self.assertRaises(FileExistsError):
            self.run_capture()
        self.probe.assert_called_once()
        with self.assertRaises(FileExistsError):
            c.publish(self.path, {})
        self.assertEqual(self.path.read_bytes(), payload)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_excluded_calendar_day_skips_query(self):
        calendar = self.out / "dates.json"
        calendar.write_text(json.dumps({"schemaVersion": "cn-trading-calendar-v1",
                                        "tradingDates": ["2025-11-04"]}))
        for env in ({"TRADING_CALENDAR_FILE": str(calendar)}, {"A_SHARE_HOLIDAYS": "2025-11-03"}):
            with patch.dict(c.os.environ, env), self.assertRaises(ValueError):
                self.run_capture()
        self.probe.assert_not_called()

    def test_bad_input_rejected_before_query(self):
        for self.codes in ([], ["600001.SZ"], ["600001.SH", "600001.SH"]):
            with self.assertRaises(ValueError):
                self.run_capture()
        self.probe.assert_not_called()


if __name__ == "__main__":
    unittest.main()
