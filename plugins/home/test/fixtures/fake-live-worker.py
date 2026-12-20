import json
import sys

print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    task = json.loads(line)
    if "crash" in task["path"]:
        raise SystemExit(2)
    text = task["path"].rsplit("/", 1)[-1].removesuffix(".wav")
    print(json.dumps({"id": task["id"], "ok": True, "segments": [{"start": 0, "end": 1, "text": text}]}), flush=True)
