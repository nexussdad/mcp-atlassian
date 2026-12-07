"""Run the original distribution entry point in a PyInstaller application."""

import os
import sys
from multiprocessing import freeze_support

if __name__ == "__main__":
    freeze_support()
    # The frozen interpreter ignores PYTHONPATH. Honor an explicit module
    # search path for user-supplied OAuth storage factories as CPython does.
    if search_path := os.environ.get("PYTHONPATH"):
        sys.path[:0] = [os.path.abspath(p) for p in search_path.split(os.pathsep)]
    from mcp_atlassian import main

    main(prog_name="mcp-atlassian")
