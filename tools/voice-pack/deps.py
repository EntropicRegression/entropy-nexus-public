"""列出目前 Python 環境裡每個套件的版本與(這台電腦會用到的)相依套件,輸出 JSON。

給 make-lock.mjs 用:在一個實際能用的語音環境裡執行
    <環境的 python.exe> -I tools/voice-pack/deps.py > graph.json
"""
import json
import re
import sys
from importlib.metadata import distributions

from packaging.requirements import Requirement


def norm(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


graph = {}
for d in distributions():
    reqs = []
    for r in d.requires or []:
        try:
            q = Requirement(r)
        except Exception:
            continue
        if q.marker and not q.marker.evaluate({"extra": ""}):
            continue
        reqs.append(norm(q.name))
    graph[norm(d.metadata["Name"])] = {"version": d.version, "requires": reqs}
json.dump(graph, sys.stdout, indent=1, sort_keys=True)
