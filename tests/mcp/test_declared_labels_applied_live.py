"""MCP tools see the node types the graph's applied schema declares, not the
schema file's: an edited, deleted or invalid devgraph.schema.yaml is pending
until the next rescan, and the nodes it last applied are still in the graph."""

import textwrap
import uuid
from dataclasses import dataclass
from pathlib import Path

import anyio
import pytest
from mcp.client import Client

from devgraph.config.settings import Settings
from devgraph.graph.engine import GraphEngine, provision_repository_schema
from devgraph.indexer.dispatch import full_scan, schema_pending
from devgraph.mcp import server as mcp_server

# Unique per run: the generated constraints are database-wide.
_TOKEN = uuid.uuid4().hex[:8]
REPO = f"_smoketest_applied_labels_{_TOKEN}"
FILE, FOLDER, DIR = f"ZzAlFile{_TOKEN}", f"ZzAlFolder{_TOKEN}", f"ZzAlDir{_TOKEN}"

SCHEMA = """
    version: 1
    node_types:
      - label: {file}
        key: [path]
        metadata: [{{name: path}}]
        source: {{provider: filesystem, kind: file}}
      - label: {folder}
        key: [path]
        metadata: [{{name: path}}]
        source: {{provider: filesystem, kind: folder}}
    relationships:
      - type: IS_CHILD_OF
        provider: filesystem
        from: [{file}, {folder}]
        to: {folder}
"""
APPLIED = textwrap.dedent(SCHEMA.format(file=FILE, folder=FOLDER))
RENAMED = textwrap.dedent(SCHEMA.format(file=FILE, folder=DIR))


@dataclass
class _Repo:
    repo_id: str
    path: Path
    active: bool = True


class _Registry:
    def __init__(self, repos):
        self.repos = repos

    def list_repos(self, active_only=False):
        return list(self.repos)

    def get(self, repo_id):
        return next((r for r in self.repos if r.repo_id == repo_id), None)


@pytest.fixture(scope="module", autouse=True)
def _drop_generated_constraints():
    yield
    cleanup = GraphEngine(uri="bolt://127.0.0.1:7687", user="neo4j", password="devgraph-local-dev")
    try:
        for label in (FILE, FOLDER, DIR):
            cleanup.run_cypher(f"DROP CONSTRAINT {label.lower()}_repo_key IF EXISTS")
            cleanup.run_cypher(f"DROP INDEX {label.lower()}_repo_name IF EXISTS")
    except Exception:
        pass  # Neo4j unavailable: the tests were skipped
    finally:
        cleanup.close()


@pytest.fixture
def engine():
    test_engine = GraphEngine(uri="bolt://127.0.0.1:7687", user="neo4j", password="devgraph-local-dev")
    try:
        test_engine.verify_connectivity()
    except Exception as e:
        pytest.skip(f"Neo4j not available: {e}")
    test_engine.delete_repository(REPO)
    yield test_engine
    test_engine.delete_repository(REPO)
    test_engine.close()


@pytest.fixture
def repo(engine, tmp_path, monkeypatch):
    """A repository scanned with the File/Folder schema applied."""
    monkeypatch.setattr(mcp_server, "get_settings", lambda: Settings(registry_db_path=tmp_path / "r.sqlite3"))
    root = tmp_path / "repo"
    (root / "web").mkdir(parents=True)
    (root / "web" / "util.py").write_text("def helper():\n    return 2\n")
    (root / "devgraph.schema.yaml").write_text(APPLIED)
    rescan(engine, root)
    return root


def rescan(engine, root):
    provision_repository_schema(engine, root)
    engine.upsert_repository(REPO, REPO, str(root))
    full_scan(engine, REPO, root)


def call(engine, root, tool, arguments):
    record = _Repo(REPO, root)
    server = mcp_server.build_server(engine, _Registry([record]), session_repo=record, session_source="env")

    async def scenario():
        async with Client(server, mode="auto") as client:
            return await client.call_tool(tool, {"repo_id": REPO, **arguments})

    return anyio.run(scenario)


def assert_applied_nodes_found(engine, root, folder_label):
    described = call(engine, root, "describe_node", {"name": "web"})
    assert described.is_error is False, described.content
    print(described.structured_content)
    assert described.structured_content["node"]["label"] == folder_label
    found = call(engine, root, "search_component", {"query": "web"})
    assert found.is_error is False, found.content
    labels = {label for row in found.structured_content["results"] for label in row["labels"]}
    assert {FILE, folder_label} <= labels
    source = call(engine, root, "get_source", {"component_name": "helper"})
    assert source.is_error is False, source.content
    assert "return 2" in source.structured_content["source"]


@pytest.mark.parametrize(
    "change",
    [
        pytest.param(lambda path: path.unlink(), id="deleted"),
        pytest.param(lambda path: path.write_text("version: 1\nnode_types: [oops\n"), id="invalid"),
        pytest.param(lambda path: path.write_text(RENAMED), id="edited"),
    ],
)
def test_pending_schema_file_keeps_the_applied_node_types_findable(engine, repo, change):
    change(repo / "devgraph.schema.yaml")
    assert schema_pending(engine, REPO, repo)
    assert_applied_nodes_found(engine, repo, FOLDER)


def test_a_rescan_applying_the_new_schema_is_reflected(engine, repo):
    (repo / "devgraph.schema.yaml").write_text(RENAMED)
    rescan(engine, repo)
    assert not schema_pending(engine, REPO, repo)
    assert_applied_nodes_found(engine, repo, DIR)
    gone = call(engine, repo, "describe_node", {"name": "web", "label": FOLDER})
    assert gone.is_error is True
