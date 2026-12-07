# Compile the modules and resources from the installed, locked runtime wheels.
import importlib.metadata as metadata
import platform
import sys
import sysconfig
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def runtime_distributions():
    # An optional extra can introduce dependencies after a project was first seen.
    pending = [("mcp-atlassian", "wpad")]
    seen = set()
    distributions = {}
    while pending:
        name, extra = pending.pop()
        key = (canonicalize_name(name), extra)
        if key in seen:
            continue
        seen.add(key)
        dist = metadata.distribution(name)
        distributions[key[0]] = dist
        for entry in dist.requires or []:
            req = Requirement(entry)
            if req.marker is None or req.marker.evaluate({"extra": extra}):
                pending.extend((req.name, child) for child in {"", *req.extras})
    return distributions.values()


modules = set()
sources = {}
datas = []
binaries = []
for dist in runtime_distributions():
    for wheel_path in dist.files or []:
        relative = Path(wheel_path)
        if relative.is_absolute() or ".." in relative.parts or "__pycache__" in relative.parts:
            continue
        absolute = Path(dist.locate_file(wheel_path))
        if not absolute.is_file() or relative.suffix in {".pyc", ".pyo"}:
            continue
        if relative.suffix == ".py" and ".dist-info" not in str(relative):
            parts = list(relative.with_suffix("").parts)
            if parts[-1] == "__init__":
                parts.pop()
            if parts and all(part.isidentifier() for part in parts):
                modules.add(".".join(parts))
                # Real source files also support inspect, FastMCP introspection,
                # and reloading the Markdown converter with exec_module().
                sources[parts[0]] = "py"
                continue
        target = (str(absolute), str(relative.parent))
        if relative.suffix in {".dll", ".pyd", ".so", ".dylib"} or ".so." in relative.name:
            binaries.append(target)
        else:
            datas.append(target)

stdlib = Path(sysconfig.get_path("stdlib"))
for candidate in [stdlib / "LICENSE.txt", Path(sys.base_prefix) / "LICENSE.txt"]:
    if candidate.is_file():
        datas.append((str(candidate), "licenses/python"))
        break
else:
    raise RuntimeError("The build interpreter must include its CPython license")

freezer = metadata.distribution("pyinstaller")
for entry in freezer.files:
    if entry.name == "COPYING.txt":
        datas.append((str(freezer.locate_file(entry)), "licenses/pyinstaller"))

analysis = Analysis(
    [str(Path(SPECPATH) / "entry.py")],
    binaries=binaries,
    datas=datas,
    hiddenimports=sorted(modules),
    module_collection_mode=sources,
)
architecture = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}[
    platform.machine().lower()
]
exe = EXE(
    PYZ(analysis.pure),
    analysis.scripts,
    analysis.binaries,
    analysis.datas,
    name=f"mcp-atlassian-{sys.platform}-{architecture}",
    console=True,
    upx=False,
)
