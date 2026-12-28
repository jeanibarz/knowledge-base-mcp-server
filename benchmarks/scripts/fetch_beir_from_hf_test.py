import json
import sys
import tempfile
import unittest
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))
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


if __name__ == "__main__":
    unittest.main()
