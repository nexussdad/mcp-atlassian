"""Check CLI precedence using the same Click entry point as installed clients."""

import os

from click.testing import CliRunner

from mcp_atlassian import main


def test_service_settings_preserve_env_until_explicitly_overridden(
    tmp_path, monkeypatch
):
    from mcp_atlassian.utils import io

    settings = tmp_path / "service.env"
    settings.write_text(
        "JIRA_URL=https://jira.example/old\n"
        "CONFLUENCE_URL=https://wiki.example/confluence\n"
        "JIRA_SSL_VERIFY=true\n"
        "TOOLSETS=jira_issues\n",
        encoding="utf-8",
    )
    seen = {}

    def capture_settings(transport):
        for name in (
            "JIRA_URL",
            "CONFLUENCE_URL",
            "JIRA_SSL_VERIFY",
            "READ_ONLY_MODE",
            "TOOLSETS",
        ):
            seen[name] = os.getenv(name)
        raise StopIteration

    monkeypatch.setattr(io, "configure_file_root_for_transport", capture_settings)
    for key in (
        "JIRA_URL",
        "CONFLUENCE_URL",
        "JIRA_SSL_VERIFY",
        "READ_ONLY_MODE",
        "TOOLSETS",
    ):
        monkeypatch.setenv(key, "")
    runner = CliRunner()
    result = runner.invoke(
        main,
        [
            "--env-file",
            str(settings),
            "--jira-url",
            "https://jira.example/new",
            "--no-jira-ssl-verify",
            "--read-only",
        ],
        default_map={"toolsets": "default"},
    )
    assert isinstance(result.exception, StopIteration)
    assert seen == {
        "JIRA_URL": "https://jira.example/new",
        "CONFLUENCE_URL": "https://wiki.example/confluence",
        "JIRA_SSL_VERIFY": "false",
        "READ_ONLY_MODE": "true",
        "TOOLSETS": "jira_issues",
    }
