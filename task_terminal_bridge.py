#!/usr/bin/env python3
import argparse
import fcntl
import hashlib
import json
import os
import pty
import selectors
import subprocess
import sys
import termios
import time
import tty
from pathlib import Path

SHORT_SOCKET_ROOT = Path("/tmp/black_star_runtime")
UNIX_SOCKET_PATH_LIMIT = 100


def apply_window_size(src_fd: int, target_fd: int) -> None:
  try:
    packed = fcntl.ioctl(src_fd, termios.TIOCGWINSZ, b"\0" * 8)  # type: ignore[name-defined]
    fcntl.ioctl(target_fd, termios.TIOCSWINSZ, packed)  # type: ignore[name-defined]
  except Exception:
    return


def send_control_ack(conn, ok: bool, error: str | None = None) -> None:
  payload = {"ok": ok}
  if error:
    payload["error"] = error
  try:
    conn.sendall((json.dumps(payload) + "\n").encode("utf-8"))
  except Exception:
    pass


def submit_prompt(master_fd: int, text: str) -> None:
  normalized = str(text or "").replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
  for chunk in normalized.encode("utf-8"):
    os.write(master_fd, bytes([chunk]))
    time.sleep(0.004)
  time.sleep(0.03)
  os.write(master_fd, b"\r")


def normalize_control_socket_path(raw_path: str) -> Path | None:
  value = str(raw_path or "").strip()
  if not value:
    return None

  encoded = value.encode("utf-8", "ignore")
  if len(encoded) <= UNIX_SOCKET_PATH_LIMIT:
    return Path(value)

  SHORT_SOCKET_ROOT.mkdir(parents=True, exist_ok=True)
  digest = hashlib.sha1(encoded).hexdigest()[:16]
  return SHORT_SOCKET_ROOT / f"bs-{digest}.sock"


def main() -> int:
  parser = argparse.ArgumentParser()
  parser.add_argument("--task-dir", required=True)
  parser.add_argument("--control-socket", required=True)
  parser.add_argument("--prompt", required=True)
  args = parser.parse_args()

  task_dir = args.task_dir
  control_socket = normalize_control_socket_path(args.control_socket)
  if control_socket is not None:
    control_socket.parent.mkdir(parents=True, exist_ok=True)
    try:
      control_socket.unlink()
    except FileNotFoundError:
      pass
    except IsADirectoryError:
      control_socket = None

  master_fd, slave_fd = pty.openpty()
  apply_window_size(sys.stdin.fileno(), slave_fd)

  child = subprocess.Popen(
    [
      "codex",
      "--cd",
      task_dir,
      "--dangerously-bypass-approvals-and-sandbox",
      args.prompt
    ],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    start_new_session=True,
    close_fds=True
  )
  os.close(slave_fd)

  old_tty = None
  stdin_fd = sys.stdin.fileno()
  if os.isatty(stdin_fd):
    old_tty = termios.tcgetattr(stdin_fd)
    tty.setraw(stdin_fd)

  selector = selectors.DefaultSelector()
  selector.register(master_fd, selectors.EVENT_READ, ("pty", None))
  selector.register(stdin_fd, selectors.EVENT_READ, ("stdin", None))

  import socket

  server = None
  if control_socket is not None:
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(control_socket))
    server.listen()
    server.setblocking(False)
    selector.register(server, selectors.EVENT_READ, ("server", None))

  should_stop = False
  try:
    while not should_stop:
      if child.poll() is not None:
        break

      for key, _mask in selector.select(timeout=0.2):
        source, _data = key.data

        if source == "pty":
          chunk = os.read(master_fd, 65536)
          if not chunk:
            should_stop = True
            break
          os.write(sys.stdout.fileno(), chunk)
          continue

        if source == "stdin":
          chunk = os.read(stdin_fd, 4096)
          if chunk:
            os.write(master_fd, chunk)
          continue

        if source == "server" and control_socket is not None:
          conn, _addr = server.accept()
          with conn:
            raw = conn.recv(1024 * 1024).decode("utf-8", "ignore").strip()
            if not raw:
              send_control_ack(conn, False, "empty control payload")
              continue

            try:
              payload = json.loads(raw.splitlines()[-1])
            except Exception:
              send_control_ack(conn, False, "invalid control payload")
              continue

            if payload.get("type") != "prompt":
              send_control_ack(conn, False, "unsupported control type")
              continue

            text = str(payload.get("text") or "")
            if not text:
              send_control_ack(conn, False, "empty prompt")
              continue

            submit_prompt(master_fd, text)
            send_control_ack(conn, True)
    return child.wait() if child.poll() is None else child.returncode or 0
  finally:
    try:
      selector.close()
    except Exception:
      pass
    try:
      if server is not None:
        server.close()
    except Exception:
      pass
    if control_socket is not None:
      try:
        control_socket.unlink()
      except Exception:
        pass
    try:
      os.close(master_fd)
    except Exception:
      pass
    if old_tty is not None:
      try:
        termios.tcsetattr(stdin_fd, termios.TCSADRAIN, old_tty)
      except Exception:
        pass


if __name__ == "__main__":
  raise SystemExit(main())
