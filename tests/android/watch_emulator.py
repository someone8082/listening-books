#!/usr/bin/env python3
"""Host-side emulator / qemu / app / WebView PID & exit-code watcher (Stage 6 isolation).

Continuously records timeline snapshots into a JSONL log without mutating app DB or re-importing books.
Distinguishes:
  1. App process exit (pidof <pkg>)
  2. WebView renderer process exit (ps -A | grep webview)
  3. ADB offline / disconnect
  4. Host emulator/qemu process exit + exit code
"""
import argparse
import json
import subprocess
import time
from pathlib import Path


def run_cmd(cmd, timeout=5):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:
        return -1, "", str(e)


def check_windows_pid(pid):
    if not pid:
        return {"pid": pid, "alive": False}
    code, out, _ = run_cmd(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            f"$p = Get-Process -Id {int(pid)} -ErrorAction SilentlyContinue; if ($p) {{ 'ALIVE' }} else {{ 'EXITED' }}",
        ]
    )
    return {"pid": pid, "alive": out == "ALIVE"}


def sample_once(adb, serial, pkg, emu_pid, qemu_pids):
    adb_rc, adb_state, _ = run_cmd([adb, "-s", serial, "get-state"])
    app_pid = ""
    webview_pids = []
    if adb_rc == 0 and adb_state == "device":
        _, app_pid, _ = run_cmd([adb, "-s", serial, "shell", "pidof", pkg])
        _, ps_out, _ = run_cmd([adb, "-s", serial, "shell", "ps", "-A"])
        for line in ps_out.splitlines():
            if "webview" in line.lower() or pkg in line:
                parts = line.split()
                if len(parts) >= 2:
                    webview_pids.append({"pid": parts[1], "name": parts[-1]})
    return {
        "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "serial": serial,
        "adbState": adb_state if adb_rc == 0 else "offline",
        "appPid": app_pid,
        "webviewProcs": webview_pids,
        "emulatorHost": check_windows_pid(emu_pid),
        "qemuHosts": [check_windows_pid(p) for p in qemu_pids],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--adb", default="adb")
    ap.add_argument("--serial", required=True)
    ap.add_argument("--pkg", default="cn.qinggu.tts.mocktest")
    ap.add_argument("--emu-pid", type=int, default=0)
    ap.add_argument("--qemu-pids", default="")
    ap.add_argument("--interval", type=float, default=5.0)
    ap.add_argument("--duration", type=float, default=60.0)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    qemu_pids = [int(x) for x in args.qemu_pids.split(",") if x.strip().isdigit()]
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.time() + args.duration

    with out_path.open("a", encoding="utf-8") as fp:
        while time.time() < deadline:
            snap = sample_once(args.adb, args.serial, args.pkg, args.emu_pid, qemu_pids)
            fp.write(json.dumps(snap, ensure_ascii=False) + "\n")
            fp.flush()
            if not snap["emulatorHost"]["alive"] and args.emu_pid:
                break
            time.sleep(args.interval)


if __name__ == "__main__":
    main()
