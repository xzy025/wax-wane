import unittest
from unittest.mock import patch
from types import SimpleNamespace
import sys
import probe_tdx_auction as p


def sample(*stamps):
    return dict(Time=list(stamps), Price=["10.50"] * len(stamps),
                Volume=["120"] * len(stamps), LeaveQty=["-25"] * len(stamps))


class ProbeTest(unittest.TestCase):
    def test_windows(self):
        row = p.inspect_curve(sample("091502", "091958", "092003", "092500"))
        self.assertEqual(row["offset_seconds"], {"091500": 2, "092000": 3})
        self.assertTrue(row["has_092500_tick"])
        self.assertEqual(row["status"], "sampled")

    def test_no_prelock_substitution(self):
        for stamp in ("091959", "092011"):
            row = p.inspect_curve(sample("091500", stamp))
            self.assertIsNone(row["offset_seconds"]["092000"])
            self.assertEqual(row["status"], "missing_window")

    def test_malformed(self):
        for pair in [("091500", "091500"), ("092002", "091500"),
                     ("091500", "091560"), ("091500", "093000")]:
            self.assertEqual(p.inspect_curve(sample(*pair))["status"], "invalid")
        for field, value in [("Price", ["NaN"]), ("LeaveQty", ["inf"]),
                             ("Volume", [-1]), ("Volume", []), ("Price", [False])]:
            self.assertEqual(p.inspect_curve({**sample("091500"), field: value})["status"], "invalid")

    def test_empty(self):
        for raw in (None, {}, sample()):
            self.assertEqual(p.inspect_curve(raw)["status"], "empty")

    def test_snapshot_does_not_confirm_auction(self):
        self.assertEqual(p.inspect_snapshot({"Open": 1, "Volume": 10, "Amount": 100})["status"],
                         "fields_present")
        self.assertEqual(p.inspect_snapshot({"Open": 1})["status"], "unconfirmed")

    def test_sdk_silent_failure(self):
        def no_auth(**kwargs):
            print("Need TokenKey")
            return {}
        with patch.dict(sys.modules, tdxaidata=SimpleNamespace(
                tqs=SimpleNamespace(get_call_auction_batch=no_auth))):
            self.assertEqual(p.query("curve", "20261228", ["600000.SH"]), {"status": "token_error"})

    def test_quota_stops_requests(self):
        def denied(**kwargs):
            print("TokenKey Insufficient Or Key Error")
            return {}
        with patch.dict(sys.modules, tdxaidata=SimpleNamespace(
                tqs=SimpleNamespace(get_call_auction_batch=denied))):
            result = p.query("curve", "20251201", ["600000.SH"])
        self.assertEqual(result["status"], "quota_or_key_error")
        with patch.object(p, "probe", return_value=result) as probe, patch.object(
                p, "version", return_value="test"), patch.object(
                sys, "argv", ["probe", "20251201"]), patch("builtins.print"):
            self.assertEqual(p.main(), 1)
            self.assertEqual(probe.call_count, 1)

    def test_temp_config_cleanup(self):
        with p.tempfile.TemporaryDirectory() as root:
            folder = p.Path(root)
            lib = folder / "lib"
            lib.mkdir()
            (lib / "TdxAiData.dll").touch()
            (lib / "TdxAiData.ini").write_bytes(b"[Token]\ntoken=\n")
            client = folder / "client.ini"
            client.write_bytes(b"[Token]\ntoken=sample\n")
            with patch.dict(sys.modules, tdxaidata=SimpleNamespace(__file__=str(folder / "sdk.py"))):
                with p.sdk_environment(client) as env:
                    temp = p.Path(env["TDX_AI_DATA_LIB"]).parent
                    self.assertEqual((temp / "TdxAiData.ini").read_bytes(), client.read_bytes())
                self.assertFalse(temp.exists())
            self.assertEqual((lib / "TdxAiData.ini").read_bytes(), b"[Token]\ntoken=\n")

    def test_partial_batch(self):
        def partial(**kwargs):
            return {"600000.SH": sample("091502", "092000")}
        with patch.dict(sys.modules, tdxaidata=SimpleNamespace(
                tqs=SimpleNamespace(get_call_auction_batch=partial))):
            data = p.query("curve", "20261228", ["600000.SH", "000001.SZ"])
            self.assertEqual(data["records"]["000001.SZ"]["status"], "empty")


if __name__ == "__main__":
    unittest.main()
