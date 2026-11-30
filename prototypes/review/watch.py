#!/usr/bin/env python3
"""Follow feedback.jsonl and print one line per new submission.

Started next to server.py with a notification matcher on "submission:", so an
agent watching the job is woken up as soon as the user presses "Отправить фидбек".
"""
from __future__ import annotations

import json
import os
import time

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "feedback.jsonl")


def main():
    position = os.path.getsize(PATH) if os.path.exists(PATH) else 0
    print(f"watching {PATH} from byte {position}", flush=True)
    while True:
        if os.path.exists(PATH):
            size = os.path.getsize(PATH)
            if size < position:
                position = 0
            if size > position:
                with open(PATH, encoding="utf-8") as handle:
                    handle.seek(position)
                    chunk = handle.read()
                    position = handle.tell()
                for line in chunk.splitlines():
                    if not line.strip():
                        continue
                    try:
                        record = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    print(
                        "submission: %d ratings path=%s" % (record.get("count"), record.get("path")),
                        flush=True,
                    )
        time.sleep(1)


if __name__ == "__main__":
    main()
