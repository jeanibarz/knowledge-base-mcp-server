import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch_beir_from_hf


def _strict_loads(line: str) -> dict:
    def _reject_constant(token: str) -> None:
        raise ValueError(f"invalid JSON constant: {token}")

    return json.loads(line, parse_constant=_reject_constant)


class WriteJsonlTests(unittest.TestCase):
    def test_replaces_missing_values_with_empty_string_and_forbids_nan(self) -> None:
        df = pd.DataFrame(
            [
                {"_id": 1, "title": float("nan"), "text": "hello"},
                {"_id": 2, "title": None, "text": pd.NA},
            ]
        )
        with tempfile.TemporaryDirectory(prefix="kb-fetch-beir-test-") as tmp:
            dest = Path(tmp) / "corpus.jsonl"
            count = fetch_beir_from_hf._write_jsonl(df, ["_id", "title", "text"], str(dest))
            lines = dest.read_text(encoding="utf-8").splitlines()

        self.assertEqual(count, 2)
        self.assertEqual(
            [_strict_loads(line) for line in lines],
            [
                {"_id": "1", "title": "", "text": "hello"},
                {"_id": "2", "title": "", "text": ""},
            ],
        )


class ValidationAndSidecarTests(unittest.TestCase):
    def test_rejects_traversal_split_before_cache_probe(self) -> None:
        with tempfile.TemporaryDirectory(prefix="kb-fetch-beir-split-") as tmp:
            argv = [
                "fetch_beir_from_hf.py",
                "--dataset=demo",
                "--split=../../outside",
                f"--cache-dir={tmp}",
            ]
            with patch.object(sys, "argv", argv), patch("os.path.exists") as mock_exists:
                with self.assertRaises(SystemExit) as ctx:
                    fetch_beir_from_hf.main()
            self.assertIn("unsafe split", str(ctx.exception))
            probed = [str(call.args[0]) for call in mock_exists.call_args_list if call.args]
            self.assertFalse(
                any("outside" in p or tmp in p for p in probed),
                f"unexpected cache/traversal probe: {probed}",
            )

    def test_warn_if_cache_off_pin_tolerates_non_dict_sidecar(self) -> None:
        with tempfile.TemporaryDirectory(prefix="kb-fetch-beir-sidecar-") as tmp:
            sidecar = Path(tmp) / "hf_source.json"
            sidecar.write_text('"not-a-dict"', encoding="utf-8")
            err = io.StringIO()
            with redirect_stderr(err):
                fetch_beir_from_hf._warn_if_cache_off_pin(
                    str(sidecar),
                    {"corpus": ("BeIR/demo", None), "qrels": ("BeIR/demo-qrels", None)},
                )
            self.assertIn("not recorded at", err.getvalue())

    def test_rejects_queries_df_missing_required_columns(self) -> None:
        with tempfile.TemporaryDirectory(prefix="kb-fetch-beir-qdf-") as tmp:
            corpus_df = pd.DataFrame([{"_id": "1", "title": "t", "text": "body"}])
            queries_df = pd.DataFrame([{"wrong": "1"}])
            argv = [
                "fetch_beir_from_hf.py",
                "--dataset=demo",
                "--split=test",
                f"--cache-dir={tmp}",
            ]
            with (
                patch.object(sys, "argv", argv),
                patch.object(fetch_beir_from_hf, "resolve_revision", return_value="a" * 40),
                patch.object(
                    fetch_beir_from_hf,
                    "_siblings",
                    side_effect=[["corpus/0.parquet", "queries/0.parquet"], ["test.tsv"]],
                ),
                patch.object(fetch_beir_from_hf, "_read_parquet_shards", side_effect=[corpus_df, queries_df]),
            ):
                with self.assertRaises(SystemExit) as ctx:
                    fetch_beir_from_hf.main()
            self.assertIn("queries missing column", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
