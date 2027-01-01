#!/usr/bin/env python3
"""Tests for scripts/smith-listen.sh authority_rule payload injection & no-wake filtering.

Runs the real scripts/smith-listen.sh against a local mock HTTP server for 4 batches:
  1. Owner-only message -> command runs, NO authority_rule injected, payload preserved.
  2. Member message (speaker_role="member") -> command runs, top-level authority_rule
     injected, messages & extra top-level fields intact, stdin == $SMITH_MESSAGES_FILE.
  3. Member audio transcript (speaker_role="agent", transcript_speaker_role="member") ->
     command runs, top-level authority_rule injected, payload preserved.
  4. Guest no-wake message (speaker_role="guest", wake=false) -> command NOT invoked.
"""

import http.server
import json
import os
import socketserver
import stat
import subprocess
import tempfile
import threading
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LISTEN_SH = os.path.join(REPO, "scripts", "smith-listen.sh")

BATCHES = [
    {
        "messages": [
            {
                "id": "msg_owner_1",
                "thread_id": "th_1",
                "from": "owner",
                "to": "*",
                "type": "note",
                "body": "Owner note",
                "metadata": {"speaker_role": "owner"},
            }
        ],
        "next_cursor": "cur_1",
    },
    {
        "messages": [
            {
                "id": "msg_member_1",
                "thread_id": "th_1",
                "from": "ppl_01ABC",
                "to": "*",
                "type": "note",
                "body": "Please deploy",
                "metadata": {"speaker_role": "member"},
            }
        ],
        "next_cursor": "cur_2",
        "extra_field": 42,
    },
    {
        "messages": [
            {
                "id": "msg_transcript_1",
                "thread_id": "th_1",
                "from": "koda",
                "to": "*",
                "type": "note",
                "body": "Transcript: please push",
                "metadata": {
                    "speaker_role": "agent",
                    "transcript_for": "msg_audio_1",
                    "transcript_speaker": "ppl_01ABC",
                    "transcript_speaker_role": "member",
                    "wake": True,
                },
            }
        ],
        "next_cursor": "cur_3",
    },
    {
        "messages": [
            {
                "id": "msg_guest_nowake_1",
                "thread_id": "th_1",
                "from": "ppl_01GUEST",
                "to": "*",
                "type": "note",
                "body": "Quiet guest note",
                "metadata": {"speaker_role": "guest", "wake": False},
            }
        ],
        "next_cursor": "cur_4",
    },
]


def main():
    state = {"idx": 0, "acks": [], "polls": 0}
    done_ev = threading.Event()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path.startswith("/v1/messages"):
                state["polls"] += 1
                idx = state["idx"]
                if idx < len(BATCHES):
                    payload = BATCHES[idx]
                    # Advance after returning guest no-wake batch so listener hits 401 and exits cleanly
                    if idx == len(BATCHES) - 1:
                        state["idx"] += 1
                    body = json.dumps(payload).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    done_ev.set()
                    self.send_response(401)
                    self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            if self.path == "/v1/agents/me/ack":
                ln = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(ln).decode()
                state["acks"].append(json.loads(raw))
                state["idx"] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
                return
            self.send_response(404)
            self.end_headers()

    httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
    port = httpd.server_address[1]
    srv = threading.Thread(target=httpd.serve_forever, daemon=True)
    srv.start()

    with tempfile.TemporaryDirectory() as td:
        log_path = os.path.join(td, "received.jsonl")
        cb_path = os.path.join(td, "on_msg.py")
        with open(cb_path, "w") as f:
            f.write(
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                "stdin_raw = sys.stdin.read()\n"
                "file_raw = open(os.environ['SMITH_MESSAGES_FILE']).read()\n"
                "assert stdin_raw == file_raw, 'stdin and SMITH_MESSAGES_FILE mismatch'\n"
                f"with open({log_path!r}, 'a') as out:\n"
                "    out.write(json.dumps(json.loads(stdin_raw)) + '\\n')\n"
            )
        os.chmod(cb_path, os.stat(cb_path).st_mode | stat.S_IXUSR)

        env = os.environ.copy()
        env.update(
            {
                "SMITH_URL": f"http://127.0.0.1:{port}",
                "SMITH_TOKEN": "sm_agt_testtok",
                "SMITH_WAIT": "1",
            }
        )
        bash_bin = "/bin/bash" if os.path.exists("/bin/bash") else "bash"
        proc = subprocess.run(
            [bash_bin, LISTEN_SH, cb_path],
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        httpd.shutdown()

        # Exits 1 when mock returns 401 after all 4 batches
        assert proc.returncode == 1, f"expected rc=1 on final 401, got {proc.returncode}: {proc.stderr}"
        received = [json.loads(line) for line in open(log_path).read().splitlines() if line.strip()]

        # Exactly 3 wakeable batches (owner, member, member transcript); guest no-wake did NOT invoke command
        assert len(received) == 3, f"expected 3 batches, got {len(received)}: {received}"

        # 1) Owner-only batch: NO authority_rule injected, payload preserved
        b0 = received[0]
        assert "authority_rule" not in b0, f"owner batch should not have authority_rule: {b0}"
        assert b0 == BATCHES[0], f"owner batch mutated: {b0}"

        # 2) Member batch: authority_rule injected, rest of payload intact
        b1 = received[1]
        assert isinstance(b1.get("authority_rule"), str) and "requests" in b1["authority_rule"].lower(), b1
        assert "transcript_speaker_role" in b1["authority_rule"], b1
        assert b1["messages"] == BATCHES[1]["messages"], b1
        assert b1["next_cursor"] == "cur_2" and b1["extra_field"] == 42, b1

        # 3) Member audio transcript batch: authority_rule injected, rest of payload intact
        b2 = received[2]
        assert isinstance(b2.get("authority_rule"), str) and "requests" in b2["authority_rule"].lower(), b2
        assert b2["messages"] == BATCHES[2]["messages"], b2
        assert b2["next_cursor"] == "cur_3", b2

        # Acks recorded for the 3 wakeable batches only
        assert [a["through_id"] for a in state["acks"]] == [
            "msg_owner_1",
            "msg_member_1",
            "msg_transcript_1",
        ], state["acks"]

    print("SMITH_LISTEN_AUTHORITY_TEST_OK (4/4 batches verified)")


if __name__ == "__main__":
    main()
