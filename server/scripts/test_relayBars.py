import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock

from relayBars import collect, symbol
from relayMarket import classify


def bar(day, last=800, close=801):
    return SimpleNamespace(
        time=datetime(2026, 1, day), amount=2e8, up_count=3, down_count=2,
        last_close_price_milli=last, close_price_milli=close,
    )


def series(code, *bars):
    return SimpleNamespace(code=code, bars=bars)


class RelayBarsTest(unittest.TestCase):
    def test_same_source_broken_and_closed_limits(self):
        self.assertEqual(classify("sh600001", 5, 10050, 11060, 11060), "up")
        self.assertEqual(classify("sh600001", 5, 10050, 11060, 11050), "broken")
        self.assertEqual(classify("sz300001", 8, 10000, 12000, 11000), "broken")
        self.assertEqual(classify("bj920001", 1, 10000, 13000, 13000), "up")
        self.assertIsNone(classify("sh688001", 4, 10000, 12000, 11000))
        self.assertIsNone(classify("sz300001", 6, 10000, 11990, 11000))

    def setUp(self):
        self.client = Mock()
        self.indices = {
            "sh000001": series("000001", bar(7), bar(5)),
            "sz399001": series("399001", bar(5), bar(7)),
            "sh880863": series("880863", bar(7)),
        }

    def test_common_dates_stock_index_collision_and_missing_previous_close(self):
        self.client.bars.get.side_effect = [
            self.indices,
            {"sz000001": series("000001", bar(5, last=None), bar(7, close=799))},
        ]
        days = collect(self.client, ["000001", "920001"])["days"]
        self.assertEqual([day["date"] for day in days], ["2026-01-05", "2026-01-07"])
        self.assertEqual(days[0]["returns"], {})
        self.assertIsNone(days[0]["proxyPct"])
        self.assertIsNone(days[0]["advancers"])
        self.assertEqual(days[1]["turnover"], 4)
        self.assertEqual(days[1]["proxyPct"], 0.13)
        self.assertEqual(days[1]["returns"], {"000001": -0.13})

    def test_missing_session_rejected(self):
        self.indices["sh000001"] = series("000001", bar(7), bar(6), bar(5))
        self.client.bars.get.return_value = self.indices
        with self.assertRaises(ValueError):
            collect(self.client, [])

    def test_duplicate_index_rejected(self):
        self.indices["sh000001"] = series("000001", bar(5), bar(5))
        self.client.bars.get.return_value = self.indices
        with self.assertRaises(ValueError):
            collect(self.client, [])

    def test_beijing_limit_rounds_half_up_and_excludes_initial_trade(self):
        self.client.codes.latest_stock_list.return_value = [
            SimpleNamespace(code="920001", name="A"),
            SimpleNamespace(code="920002", name="B"),
        ]
        quotes = {}
        for code, close in [("920001", 1370), ("920002", 1350)]:
            first, last = bar(5, last=None), bar(7, last=1050, close=close)
            first.high_price_milli = 1050
            last.high_price_milli = 1370
            quotes["bj" + code] = series(code, first, last)
            quotes["bj" + code].adjust_mode = "none"
        self.client.bars.get.side_effect = [self.indices, quotes]
        first, last = collect(self.client, [], include_bj=True)["days"]
        self.assertEqual(first["bjUp"], [])
        self.assertEqual(first["bjBroken"], [])
        self.assertEqual(last["bjUp"], [{"code": "920001", "name": "A"}])
        self.assertEqual(last["bjBroken"], [{"code": "920002", "name": "B"}])

    def test_beijing_missing_stock_does_not_become_zero_or_lose_indices(self):
        self.client.codes.latest_stock_list.return_value = [SimpleNamespace(code="920001", name="A")]
        self.client.bars.get.side_effect = [self.indices, {}]
        day = collect(self.client, [], include_bj=True)["days"][-1]
        self.assertIsNone(day["bjUp"])
        self.assertIsNone(day["bjBroken"])
        self.assertEqual(day["turnover"], 4)

    def test_market(self):
        self.assertEqual([symbol(code) for code in ["600519", "000001", "920001"]],
                         ["sh600519", "sz000001", "bj920001"])
        with self.assertRaises(ValueError):
            symbol("00001")


if __name__ == "__main__":
    unittest.main()
