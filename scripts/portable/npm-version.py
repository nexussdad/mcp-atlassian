"""Represent the installed server wheel version as an npm semver."""

from importlib.metadata import version

from packaging.version import Version

if __name__ == "__main__":
    value = Version(version("mcp-atlassian"))
    result = value.base_version
    suffix = value.public.removeprefix(value.base_version).lstrip(".")
    if suffix:
        result += "-" + suffix
    if value.local:
        result += "+" + value.local
    print(result)
