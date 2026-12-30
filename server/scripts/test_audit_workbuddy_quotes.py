import datetime as dt
import unittest
from audit_workbuddy_quotes import audit


def sample():
    return dict(stage="0920", scheduledAt="2026-03-02T09:20:10+08:00",
                fetchedBy="workbuddy-tdx-mcp/tdx_quotes", quotes=[
                    dict(code="600001", setcode="1", requestTime="2026-03-02T09:20:11+08:00",
                         responseTime="2026-03-02T09:20:12+08:00", quote={
                             "HQInfo": {"HQDate": "20260302", "HQTime": "92010"},
                             "BaseInfo": {"Code": "600001", "Setcode": 1, "Unit": 100},
                             "ProInfo": {"OpenAmo": 2400},
                             "BspInfo": [{"BuyP": 12, "SellP": 12, "BuyV": "2", "SellV": "2"},
                                         {"BuyV": "5"}]})])


def run(doc):
    return audit(doc, dt.date(2026, 3, 2), doc["stage"], ["600001"])[0]


class TestEvidence(unittest.TestCase):
    def test_window_and_late(self):
        doc = sample()
        r = run(doc)
        self.assertEqual(r["kind"], "target_window")
        self.assertEqual(r["ageMs"], 2000)
        self.assertEqual(r["secondLevel"], {"BuyV": "5"})
        doc["quotes"][0]["quote"]["HQInfo"]["HQTime"] = 92011
        self.assertEqual(run(doc)["kind"], "late_snapshot")

    def test_reject_reused_or_future_quote(self):
        for key, value in [("HQDate", "20260227"), ("HQTime", "91959"), ("HQTime", "92013")]:
            doc = sample()
            doc["quotes"][0]["quote"]["HQInfo"][key] = value
            with self.assertRaises(ValueError):
                run(doc)

    def test_inconsistent_book(self):
        for field in ("SellV", "SellP"):
            doc = sample()
            doc["quotes"][0]["quote"]["BspInfo"][0][field] = 22
            with self.assertRaises(ValueError):
                run(doc)
        doc = sample()
        doc["quotes"][0]["quote"]["ProInfo"]["OpenAmo"] = 2401
        self.assertEqual(run(doc)["amountCheck"], "mismatch")

    def test_float32_candidate_is_not_exact(self):
        doc = sample()
        q = doc["quotes"][0]["quote"]
        q["BspInfo"][0].update(BuyP=9.33, SellP=9.33, BuyV="440", SellV="440")
        q["ProInfo"]["OpenAmo"] = 410520.031
        result = run(doc)
        self.assertEqual(result["amountCheck"], "float32_candidate")
        self.assertEqual(result["delta"], "0.031")
        q["ProInfo"]["OpenAmo"] = 410520
        self.assertEqual(run(doc)["amountCheck"], "exact")

    def test_mismatched_security_and_duplicate(self):
        doc = sample()
        doc["quotes"][0]["quote"]["BaseInfo"]["Code"] = "600002"
        with self.assertRaises(ValueError):
            run(doc)
        doc = sample()
        doc["quotes"] *= 2
        with self.assertRaises(ValueError):
            run(doc)

    def test_final_does_not_decode_continuous_book(self):
        doc = sample()
        doc["stage"] = "0925"
        doc["scheduledAt"] = "2026-03-02T09:25:10+08:00"
        row = doc["quotes"][0]
        row["requestTime"] = "2026-03-02T09:25:11+08:00"
        row["responseTime"] = "2026-03-02T09:25:12+08:00"
        row["quote"]["HQInfo"].update(HQTime=92500, Open=12, Volume="2", Amount=2400)
        row["quote"]["BspInfo"] = []
        r = run(doc)
        self.assertEqual(r["open"], "12")
        self.assertNotIn("virtualPrice", r)
        self.assertEqual(r["amountCheck"], "exact")
        row["quote"]["HQInfo"]["Amount"] = 2399
        self.assertEqual(run(doc)["amountCheck"], "mismatch")
        row["quote"]["HQInfo"].pop("Volume")
        self.assertEqual(run(doc)["amountCheck"], "unconfirmed")


if __name__ == "__main__":
    unittest.main()
