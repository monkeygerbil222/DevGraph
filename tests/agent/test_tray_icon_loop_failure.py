"""A tray whose icon loop fails at start stops cleanly instead of leaving an orphan.

pystray's `dummy` backend raises `NotImplementedError` from `Icon.run()` at
once, as any backend does whose loop fails before it starts. The agent's crash
shutdown ran, and `main` dropped `tray.pid`, but the dashboard thread came up
100 ms later (after the shutdown that should have stopped it) and the process
never exited: pystray's setup thread, which is not a daemon, waited forever for
a loop that never started. The result was an agent with no PID file, serving
500s from a closed registry on the dashboard port, that `tray stop` could not
reach.
"""

import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[2]


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _port_is_free(port: int) -> bool:
    with socket.socket() as sock:
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            return False
        return True


def test_a_failing_icon_backend_exits_non_zero_with_no_listener_and_no_pid_file(tmp_path):
    home = tmp_path / "home"
    state = home / ".devgraph"
    state.mkdir(parents=True)
    port = _free_port()
    env = {k: v for k, v in os.environ.items() if k not in ("DISPLAY", "WAYLAND_DISPLAY")}
    env.update(
        HOME=str(home),
        USERPROFILE=str(home),
        DEVGRAPH_REGISTRY_DB_PATH=str(state / "registry.sqlite3"),
        DEVGRAPH_DASHBOARD_PORT=str(port),
        # Nothing listens here: the test needs no Neo4j.
        DEVGRAPH_NEO4J_URI="bolt://127.0.0.1:9",
        PYSTRAY_BACKEND="dummy",
    )
    env.pop("DEVGRAPH_ALLOW_REAL_HOME", None)
    process = subprocess.Popen(
        [sys.executable, "-P", "-m", "devgraph.agent.tray"],
        cwd=REPO_ROOT, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    (state / "tray.pid").write_text(f"{process.pid}\n\n", encoding="utf-8")
    try:
        returncode = process.wait(timeout=30)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        raise AssertionError("the agent kept running after its icon loop failed")
    assert returncode != 0
    assert _port_is_free(port)
    assert not (state / "tray.pid").exists()
    log = (state / "devgraph.log").read_text(encoding="utf-8")
    assert "pystray event loop crashed" in log
    assert "dashboard on" not in log


def _tray_app(port: int):
    from devgraph.agent import tray

    settings = MagicMock(
        health_check_interval_s=60, dashboard_enabled=True, dashboard_host="127.0.0.1", dashboard_port=port
    )
    with patch.object(tray, "get_settings", return_value=settings), \
         patch.object(tray, "RepoRegistry"), patch.object(tray, "GraphEngine"), \
         patch.object(tray, "WatcherManager"), patch.object(tray, "build_app"):
        return tray.TrayApp()


def test_a_dashboard_thread_starting_after_the_stop_does_not_serve():
    """The setup callback can start the dashboard just before a later loop
    failure's shutdown runs, which then finds no server to stop."""
    port = _free_port()
    app = _tray_app(port)
    app._stop_event.set()
    thread = threading.Thread(target=app._run_dashboard, daemon=True)
    with patch("devgraph.agent.tray.build_app"):
        thread.start()
        thread.join(5)
    assert not thread.is_alive()
    assert _port_is_free(port)


def test_the_dashboard_starts_only_once_the_icon_loop_runs():
    from devgraph.agent import tray

    app = _tray_app(_free_port())
    started = []
    app._start_watching = lambda: None
    app._health_check_loop = lambda: None
    app._run_dashboard = lambda: started.append("dashboard")

    class FailingIcon:
        def __init__(self, *args):
            pass

        def run(self, setup=None):
            raise NotImplementedError()

    fake = MagicMock(Icon=FailingIcon)
    with patch.object(tray, "pystray", fake), patch.object(tray, "shutdown"):
        try:
            app.start()
        except NotImplementedError:
            pass
        else:
            raise AssertionError("a failed icon loop must fail the start")
    time.sleep(0.2)
    assert started == [] and app._dashboard_thread is None

    class RunningIcon(FailingIcon):
        visible = False

        def run(self, setup=None):
            setup(self)

    app = _tray_app(_free_port())
    app._start_watching = lambda: None
    app._health_check_loop = lambda: None
    app._run_dashboard = lambda: started.append("dashboard")
    fake = MagicMock(Icon=RunningIcon)
    with patch.object(tray, "pystray", fake):
        app.start()
    app._dashboard_thread.join(5)
    assert started == ["dashboard"]
    assert app._icon.visible is True
