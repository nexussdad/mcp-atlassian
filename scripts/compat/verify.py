#!/usr/bin/env python3
"""Compare the public MCP contract of two checkouts with the same SDK.

Run with the upstream locked Python environment. Both source trees must
contain src/mcp_atlassian. Pass --candidate-command with its arguments last
to test a standalone executable or another launcher instead. Tool order is
ignored. Each tools/list entry, observed call result, and fixture request
is compared. Cloud discovery does not use a live tenant. Pass --http to run the
DC probes over stateful and stateless Streamable HTTP and legacy SSE instead.
HTTP candidate commands must run on the local host and accept the upstream CLI.
"""

from __future__ import annotations

import argparse
import asyncio
import difflib
import json
import os
import socket
import sys
import tempfile
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import Any
from urllib.parse import parse_qs, urlsplit

import anyio
from mcp import ClientSession, StdioServerParameters
from mcp.client.sse import sse_client
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client

JIRA_KEY = "OPS"
PAGE_ID = "42"
# Check fixture markers so matching empty fallbacks cannot pass.
PROBES = [
    ("jira_get_project_versions", {"project_key": JIRA_KEY}, False, "compat-fixture"),
    ("jira_get_project_issue_types", {"project_key": JIRA_KEY}, False, "Fixture bug"),
    (
        "jira_get_create_fields",
        {"project_key": JIRA_KEY, "issue_type_id": "8"},
        False,
        "Fixture title",
    ),
    ("jira_move_issues_to_backlog", {"issue_keys": "OPS-2,OPS-3"}, False, "OPS-3"),
    ("confluence_get_labels", {"page_id": PAGE_ID}, False, "existing"),
    (
        "confluence_add_label",
        {"page_id": PAGE_ID, "name": "reviewed"},
        False,
        "reviewed",
    ),
    ("confluence_get_comments", {"page_id": PAGE_ID}, False, "Fixture footer"),
    (
        "confluence_get_inline_comments",
        {"page_id": PAGE_ID},
        False,
        "Fixture selection",
    ),
    ("confluence_get_labels", {"page_id": "404"}, True, ""),
    ("jira_get_project_versions", {"project_key": "!"}, True, ""),
]


class Fixture:
    """Local Jira and Confluence DC responses, reset for each subprocess."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, Any]] = []
        self.labels: list[str] = ["existing"]

    def respond(self, method: str, path: str, body: Any) -> tuple[int, Any]:
        self.requests.append((method, path, body))
        resource = urlsplit(path).path
        if method == "GET" and resource.endswith(f"/project/{JIRA_KEY}/versions"):
            return 200, [{"id": "7", "name": "compat-fixture", "released": False}]
        if resource.endswith("/createmeta/OPS/issuetypes"):
            second = parse_qs(urlsplit(path).query).get("startAt") == ["1"]
            entry = (
                {"id": "8", "name": "Fixture bug"}
                if second
                else {"id": "7", "name": "Task"}
            )
            return 200, {
                "values": [entry],
                "total": 2,
                "startAt": int(second),
                "maxResults": 1,
            }
        if resource.endswith("/createmeta/OPS/issuetypes/8"):
            return 200, {
                "values": [
                    {
                        "fieldId": "summary",
                        "name": "Fixture title",
                        "required": True,
                        "schema": {"type": "string"},
                    }
                ],
                "total": 1,
            }
        if resource.endswith(f"/content/{PAGE_ID}"):
            return 200, {"id": PAGE_ID, "space": {"key": "OPS"}}
        if resource.endswith(f"/content/{PAGE_ID}/child/comment"):
            return 200, {
                "results": [
                    {"id": "12", "body": {"view": {"value": "<p>Fixture footer</p>"}}},
                    {
                        "id": "13",
                        "body": {"view": {"value": "<p>Fixture inline</p>"}},
                        "extensions": {
                            "location": "inline",
                            "inlineProperties": {
                                "originalSelection": "Fixture selection"
                            },
                        },
                    },
                ]
            }
        if resource.endswith("/backlog/issue") and method == "POST":
            return (204, None) if body == {"issues": ["OPS-2", "OPS-3"]} else (400, {})
        if resource.endswith(f"/content/{PAGE_ID}/label"):
            if method == "POST":
                entries = body if isinstance(body, list) else [body]
                self.labels.extend(label["name"] for label in entries)
            return 200, {
                "results": [
                    {"id": str(i), "name": label, "prefix": "global"}
                    for i, label in enumerate(self.labels, 1)
                ]
            }
        return 404, {"message": "Fixture does not contain this resource"}


@contextmanager
def local_fixture() -> Iterator[tuple[str, Fixture]]:
    fixture = Fixture()

    class Handler(BaseHTTPRequestHandler):
        def dispatch(self) -> None:
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            status, reply = fixture.respond(
                self.command, self.path, json.loads(raw) if raw else None
            )
            data = b"" if status == 204 else json.dumps(reply).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = dispatch  # noqa: N815

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", fixture
        finally:
            server.shutdown()
            thread.join()


async def listed(
    method: Callable[..., Awaitable[Any]], field: str
) -> list[dict[str, Any]]:
    cursor = None
    entries: list[dict[str, Any]] = []
    while True:
        page = await method(cursor=cursor)
        entries.extend(
            item.model_dump(mode="json", by_alias=True, exclude_none=True)
            for item in getattr(page, field)
        )
        cursor = page.nextCursor
        if cursor is None:
            return entries


@asynccontextmanager
async def http_streams(
    command: list[str], env: dict[str, str], work: Path, mode: str
) -> AsyncIterator[tuple[Any, ...]]:
    """Yield SDK streams to a new stateful, stateless or SSE listener."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    host = "127.0.0.1"
    transport = "sse" if mode == "sse" else "streamable-http"
    args = [*command, "--transport", transport, "--host", host, "--port", str(port)]
    if mode == "stateless":
        args.append("--stateless")
    env = {
        **env,
        "ALLOW_GLOBAL_CRED_FALLBACK": "true",
        "MCP_ATLASSIAN_FILES_DIR": str(work / "files"),
    }
    with tempfile.TemporaryFile() as log:
        proc = await asyncio.create_subprocess_exec(
            *args, env=env, cwd=work, stdout=log, stderr=asyncio.subprocess.STDOUT
        )
        try:
            while proc.returncode is None:
                try:
                    _, stream = await asyncio.open_connection(host, port)
                except ConnectionRefusedError:
                    await asyncio.sleep(0.1)
                    continue
                stream.close()
                await stream.wait_closed()
                break
            else:
                log.seek(0)
                msg = f"MCP listener exited {proc.returncode}\n" + log.read().decode(
                    errors="replace"
                )
                raise RuntimeError(msg)
            base = f"http://{host}:{port}"
            if mode == "sse":
                async with sse_client(base + "/sse") as streams:
                    yield streams
            else:
                async with streamable_http_client(base + "/mcp") as http:
                    yield http
        finally:
            if proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=10)
                except asyncio.TimeoutError:
                    proc.kill()
                    await proc.wait()


async def snapshot(
    command: list[str],
    source: Path | None,
    profile: str,
    url: str,
    fixture: Fixture,
    work: Path,
    transport: str = "stdio",
) -> dict[str, Any]:
    fixture.labels = ["existing"]
    fixture.requests.clear()
    # Cloud is discovery-only. Both dummy Cloud URLs use a local HTTP proxy.
    service = "http://compat-fixture.atlassian.net" if profile == "cloud" else url
    env = {
        "HOME": str(work),
        "PATH": os.environ["PATH"],
        "PYTHONHASHSEED": "0",
        "TOOLSETS": "all",
        "JIRA_URL": service + "/jira",
        "CONFLUENCE_URL": service + "/wiki",
        "HTTP_PROXY": url,
        "HTTPS_PROXY": url,
        "NO_PROXY": "127.0.0.1,localhost",
        "ATLASSIAN_RETRY_TOTAL": "0",
        "FASTMCP_CHECK_FOR_UPDATES": "off",
        "READ_ONLY_MODE": str(profile == "read-only").lower(),
    }
    if source is not None:
        src = source.resolve() / "src"
        if not (src / "mcp_atlassian/__init__.py").is_file():
            msg = f"Missing package in {src}"
            raise ValueError(msg)
        env["PYTHONPATH"] = str(src)
    for product in ["JIRA", "CONFLUENCE"]:
        if profile == "cloud":
            env.update(
                {product + "_USERNAME": "fixture", product + "_API_TOKEN": "fixture"}
            )
        else:
            env[product + "_PERSONAL_TOKEN"] = "fixture"
    parameters = StdioServerParameters(
        command=command[0], args=command[1:], env=env, cwd=work
    )
    with anyio.fail_after(120):
        connection = (
            stdio_client(parameters)
            if transport == "stdio"
            else http_streams(command, env, work, transport)
        )
        async with connection as streams:
            async with ClientSession(streams[0], streams[1]) as session:
                init = await session.initialize()
                caps = init.capabilities
                tools = await listed(session.list_tools, "tools")
                names = [tool["name"] for tool in tools]
                if len(set(names)) != len(names):
                    raise ValueError("Duplicate tool names")
                result: dict[str, Any] = {
                    "protocol": init.protocolVersion,
                    "capabilities": caps.model_dump(
                        mode="json", by_alias=True, exclude_none=True
                    ),
                    "tools": {tool["name"]: tool for tool in tools},
                }
                if transport != "stdio":
                    await session.send_ping()
                    result["initialize"] = init.model_dump(mode="json", by_alias=True)
                if transport in ("stateful", "stateless"):
                    has_session = bool(streams[2]())
                    if has_session != (transport == "stateful"):
                        raise ValueError("Unexpected Streamable HTTP session mode")
                    result["has_session_id"] = has_session
                if caps.resources:
                    result["resources"] = await listed(
                        session.list_resources, "resources"
                    )
                    result["templates"] = await listed(
                        session.list_resource_templates, "resourceTemplates"
                    )
                if caps.prompts:
                    result["prompts"] = await listed(session.list_prompts, "prompts")
                if profile == "dc":
                    calls = []
                    for name, args, expected_error, marker in PROBES:
                        outcome = await session.call_tool(name, args)
                        record = outcome.model_dump(
                            mode="json", by_alias=True, exclude_none=True
                        )
                        if (
                            outcome.isError != expected_error
                            or marker not in json.dumps(record)
                        ):
                            msg = f"{name} produced unexpected result {record}"
                            raise ValueError(msg)
                        calls.append(record)
                    result["calls"] = calls
                result["requests"] = fixture.requests.copy()
                return result


def check_equal(profile: str, expected: dict[str, Any], actual: dict[str, Any]) -> None:
    if expected == actual:
        return
    before, after = (
        json.dumps(obj, sort_keys=True, ensure_ascii=False, indent=2).splitlines()
        for obj in [expected, actual]
    )
    changes = difflib.unified_diff(
        before, after, fromfile="baseline", tofile="candidate"
    )
    raise SystemExit(f"{profile} MCP contract mismatch\n" + "\n".join(changes))


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument(
        "--http", action="store_true", help="Compare DC HTTP transports"
    )
    candidate = parser.add_mutually_exclusive_group(required=True)
    candidate.add_argument("--candidate", type=Path)
    candidate.add_argument("--candidate-command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.candidate_command == []:
        parser.error("--candidate-command requires an executable")
    launch = [sys.executable, "-c", "from mcp_atlassian import main; main()"]
    with tempfile.TemporaryDirectory() as temp, local_fixture() as (url, fixture):
        work = Path(temp)
        names: dict[str, set[str]] = {}
        cases = (
            ["stateful", "stateless", "sse"]
            if args.http
            else ["cloud", "dc", "read-only"]
        )
        for case in cases:
            profile = "dc" if args.http else case
            transport = case if args.http else "stdio"
            expected = await snapshot(
                launch, args.baseline, profile, url, fixture, work, transport
            )
            actual = await snapshot(
                args.candidate_command or launch,
                args.candidate,
                profile,
                url,
                fixture,
                work,
                transport,
            )
            check_equal(case, expected, actual)
            names[profile] = set(actual["tools"])
            print(
                f"{case}: {len(actual['tools'])} tools, "
                f"{len(actual.get('prompts', []))} prompts, "
                f"{len(actual.get('resources', []))} resources, "
                f"{len(actual.get('templates', []))} resource templates, "
                f"{len(actual.get('calls', []))} tool calls; exact match",
                flush=True,
            )

        if not args.http:
            print("Cloud-only tools:", ", ".join(sorted(names["cloud"] - names["dc"])))


if __name__ == "__main__":
    anyio.run(main)
