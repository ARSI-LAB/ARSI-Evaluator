"""Offline tokenizer double for exercising the CLI without a model installation."""
import atexit
import os
import json
import re
from pathlib import Path

__version__ = "fixture"

# Ascend libraries can write a native shutdown message after the terminal JSON.
atexit.register(os.write, 1, b"native tokenizer shutdown\n")


class AutoTokenizer:
    @classmethod
    def from_pretrained(cls, directory, local_files_only):
        assert local_files_only
        receipt = Path(directory) / "fixture-loads.log"
        if receipt.is_file():
            with receipt.open("a") as stream:
                print(os.getpid(), file=stream)
        tokenizer = cls()
        tokenizer.vocab = json.loads((Path(directory) / "vocab.json").read_bytes())
        return tokenizer

    def get_vocab(self):
        return self.vocab

    def encode(self, text, add_special_tokens):
        assert not add_special_tokens
        return re.findall(r"<[^>]+>|.", text, flags=re.DOTALL)

    def save_pretrained(self, directory):
        (Path(directory) / "vocab.json").write_text(json.dumps(self.vocab, sort_keys=True), encoding="utf-8")
