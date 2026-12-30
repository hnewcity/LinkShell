#!/usr/bin/env python3
"""Capture and hardware encoding on the desktop session you are logged in to.

The sender captures the real screen (Wayland/PipeWire, or X11) and encodes it; the receiver on
this computer decodes. No input is sent and no picture is kept. The desktop shows its
screen-sharing indicator meanwhile, and a Wayland portal may ask you to allow it.
LINKSHELL_WAYLAND_PORTAL=off uses GNOME Mutter instead, which does not ask.

    live-e2e.py <linkshell-screen> <receiver example> [seconds]
    LINKSHELL_E2E_ENCODER=nvenc|vaapi|x264 (default: whatever the engine picks)
"""

import json
import os
import subprocess
import sys
import threading
import queue
import time


def main() -> int:
    binary, receiver = sys.argv[1], sys.argv[2]
    seconds = float(sys.argv[3]) if len(sys.argv) > 3 else 10
    env = dict(os.environ, LINKSHELL_RECEIVER_NO_INPUT="1")
    wanted = os.environ.get("LINKSHELL_E2E_ENCODER")
    if wanted:
        env["LINKSHELL_LINUX_ENCODER"] = wanted

    def start(args):
        proc = subprocess.Popen(args, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=None if os.environ.get("LINKSHELL_E2E_VERBOSE") else subprocess.DEVNULL, text=True, bufsize=1)
        lines: queue.Queue = queue.Queue()

        def read():
            for line in proc.stdout:
                if line.startswith("{"):
                    lines.put(json.loads(line))

        threading.Thread(target=read, daemon=True).start()
        return proc, lines

    def send(proc, message):
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()

    def wait(lines, what, accept, timeout=60):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                message = lines.get(timeout=max(0.1, deadline - time.time()))
            except queue.Empty:
                break
            if message.get("t") in ("native.error", "error"):
                raise AssertionError(f"{what}: {message}")
            if accept(message):
                return message
        raise AssertionError(f"timed out waiting for {what}")

    engine, from_engine = start([binary, "--engine", "--parent-pid", str(os.getpid())])
    viewer, from_viewer = start([receiver, "127.0.0.1"])
    try:
        status = wait(from_engine, "status", lambda m: m.get("t") == "status")
        print(f"ENGINE: {status.get('captureBackend')} -> {status.get('encoder')} on {status.get('adapter')}")
        assert not wanted or status.get("encoder") == wanted
        send(engine, {"t": "native.open", "v": "live", "screen": 0, "maxWidth": 1920, "maxFps": 60, "ips": "127.0.0.1"})
        offer = wait(from_engine, "offer (is a portal dialog waiting?)", lambda m: m.get("t") == "native.offer")
        send(viewer, {"offer": offer["offer"]})
        answer = wait(from_viewer, "answer", lambda m: "answer" in m)
        send(engine, {"t": "native.answer", "v": "live", "answer": answer["answer"]})
        totals = {"frames": 0, "keys": 0, "refused": 0}
        size = None
        print("Waiting for the first picture. If the desktop asks to share the screen, allow it.", flush=True)
        end = time.time() + 90
        first = True
        while time.time() < end:
            try:
                message = from_viewer.get(timeout=1)
            except queue.Empty:
                continue
            if "frames" in message:
                for key in totals:
                    totals[key] += message[key]
                if message["width"]:
                    size = (message["width"], message["height"])
                if first and totals["frames"]:
                    first, end = False, time.time() + seconds
        print(f"RECEIVED over {seconds:.0f}s: {totals}, size {size}")
        assert totals["frames"] >= 1 and totals["keys"] >= 1, "no picture arrived"
        assert totals["refused"] == 0, "pictures arrived that could not be decoded"
        send(engine, {"t": "native.close", "v": "live"})
        send(engine, {"t": "quit"})
        engine.wait(timeout=10)
        print("LIVE SESSION E2E PASSED")
        return 0
    finally:
        for proc in (engine, viewer):
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)


if __name__ == "__main__":
    raise SystemExit(main())
