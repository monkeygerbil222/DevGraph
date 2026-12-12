"""A registry change made in a terminal reaches the dashboard within about 2 s.

`devgraph config tools trust` (and every other registry mutation) touches the
registry's change marker. The MCP server reads it every 2 s, but the agent read
it only in its Neo4j health loop, every `health_check_interval_s` (30 s), and
only then published the `registry_changed` event the dashboard's Config page
reloads on: the page said "Trusted" for up to 30 s while MCP served nothing.
"""

import importlib
import subprocess
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from devgraph.registry.store import CHANGE_MARKER_POLL_S, RepoRegistry


def _agent(tmp_path, module, cls):
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    registry = RepoRegistry(tmp_path / "registry.sqlite3")
    try:
        registry.add_repo(repo, "app")
    finally:
        registry.close()
    settings = SimpleNamespace(
        registry_db_path=tmp_path / "registry.sqlite3", neo4j_uri="bolt://x", neo4j_user="u", neo4j_password="p",
        health_check_interval_s=60, dashboard_enabled=False,
    )
    with patch(f"{module}.get_settings", return_value=settings), \
         patch(f"{module}.GraphEngine"), patch(f"{module}.WatcherManager"):
        agent = getattr(importlib.import_module(module), cls)()
    published = []
    seen = threading.Event()

    def publish(event):
        published.append(event)
        if event["type"] == "registry_changed":
            seen.set()

    agent._events = SimpleNamespace(publish=publish)
    agent._start_watching = lambda: None
    agent._health_check_loop = lambda: None  # the 60 s loop is not what must see it
    return agent, settings, seen


def _trust_in_another_process(registry_path):
    """What `devgraph config tools trust` does: its own registry connection."""
    cli = RepoRegistry(registry_path)
    try:
        cli.set_project_tools_sha256("app", "ab" * 32)
    finally:
        cli.close()


def test_the_headless_agent_publishes_a_registry_change_within_the_poll(tmp_path):
    agent, settings, seen = _agent(tmp_path, "devgraph.agent.headless", "HeadlessAgent")
    runner = threading.Thread(target=agent.start, daemon=True)
    runner.start()
    try:
        started = time.monotonic()
        _trust_in_another_process(settings.registry_db_path)
        assert seen.wait(CHANGE_MARKER_POLL_S + 1.5)
        assert time.monotonic() - started < settings.health_check_interval_s
        agent._watcher.refresh.assert_called_once_with()
    finally:
        agent._stop_event.set()
        runner.join(5)
        agent._registry.close()


@pytest.mark.parametrize("paused", [False, True])
def test_the_tray_publishes_a_registry_change_within_the_poll(tmp_path, paused):
    from devgraph.agent import tray

    agent, settings, seen = _agent(tmp_path, "devgraph.agent.tray", "TrayApp")
    agent._paused = paused
    outcome = {}

    class Icon:
        def __init__(self, *args):
            pass

        def run(self, setup=None):
            _trust_in_another_process(settings.registry_db_path)
            outcome["seen"] = seen.wait(CHANGE_MARKER_POLL_S + 1.5)
            agent._stop_event.set()

    with patch.object(tray, "pystray", MagicMock(Icon=Icon)):
        agent.start()
    agent._registry.close()
    # The Config page reloads on it while watching is paused too.
    assert outcome == {"seen": True}
    assert agent._watcher.refresh.call_count == (0 if paused else 1)
