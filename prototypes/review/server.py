#!/usr/bin/env python3
"""Local collector for prototypes/review/harness.js.

Run:  python3 prototypes/review/server.py [--port 8771]

Serves the prototypes tree, so /converge/c09-mode-workbench.html and the
absolute /review/harness.js both resolve, and accepts POST /api/feedback:
one JSON line per submission is appended to prototypes/review/feedback.jsonl.
Nothing leaves the machine; the agent reads that file.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PROTOTYPES = os.path.dirname(HERE)
FEEDBACK = os.path.join(HERE, "feedback.jsonl")
MAX_BODY = 1 << 20


class Handler(SimpleHTTPRequestHandler):
    server_version = "cg-review/1"

    def __init__(self, *args, directory=None, **kwargs):
        super().__init__(*args, directory=directory, **kwargs)

    def do_POST(self):
        if self.path.split("?")[0] != "/api/feedback":
            self.send_json(404, {"ok": False, "error": "unknown endpoint"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self.send_json(413, {"ok": False, "error": "empty or oversized body"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_json(400, {"ok": False, "error": "invalid JSON"})
            return
        ratings = payload.get("ratings") if isinstance(payload, dict) else None
        if not isinstance(ratings, list):
            self.send_json(400, {"ok": False, "error": "ratings must be a list"})
            return
        record = {
            "received_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "remote": self.client_address[0],
            "page": payload.get("page"),
            "path": payload.get("path"),
            "title": payload.get("title"),
            "version": payload.get("version"),
            "sent_at": payload.get("sentAt"),
            "count": len(ratings),
            "ratings": ratings,
        }
        try:
            with open(FEEDBACK, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError as error:
            self.send_json(500, {"ok": False, "error": str(error)})
            return
        print(f"feedback: {len(ratings)} ratings from {record['path']} -> {FEEDBACK}", flush=True)
        self.send_json(200, {"ok": True, "count": len(ratings), "file": FEEDBACK})

    def do_GET(self):
        if self.path.split("?")[0] == "/api/feedback":
            lines = 0
            if os.path.exists(FEEDBACK):
                with open(FEEDBACK, encoding="utf-8") as handle:
                    lines = sum(1 for _ in handle)
            self.send_json(200, {"ok": True, "file": FEEDBACK, "submissions": lines})
            return
        super().do_GET()

    def send_json(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=8771)
    parser.add_argument("--root", default=PROTOTYPES)
    options = parser.parse_args()
    server = ThreadingHTTPServer(
        ("127.0.0.1", options.port),
        lambda *args, **kwargs: Handler(*args, directory=options.root, **kwargs),
    )
    print(f"serving {options.root}", flush=True)
    print(f"open http://127.0.0.1:{options.port}/converge/index.html", flush=True)
    print(f"feedback -> {FEEDBACK}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
