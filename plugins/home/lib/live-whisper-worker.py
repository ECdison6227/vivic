#!/usr/bin/env python3
import json
import math
import sys
from contextlib import redirect_stdout

protocol_stdout = sys.stdout
with redirect_stdout(sys.stderr):
    import mlx_whisper


def emit(payload):
    protocol_stdout.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
    protocol_stdout.flush()


def finite_float(value):
    number = float(value)
    return number if math.isfinite(number) else 0.0


def main():
    if len(sys.argv) != 2 or not sys.argv[1]:
        raise SystemExit("usage: live-whisper-worker.py MODEL")
    model = sys.argv[1]
    emit({"ready": True})
    for line in sys.stdin:
        task_id = None
        try:
            task = json.loads(line)
            task_id = task["id"]
            language = task.get("language")
            if language == "auto":
                language = None
            with redirect_stdout(sys.stderr):
                result = mlx_whisper.transcribe(
                    task["path"],
                    path_or_hf_repo=model,
                    language=language,
                    initial_prompt=task.get("prompt") or None,
                    condition_on_previous_text=False,
                    compression_ratio_threshold=2.4,
                    logprob_threshold=-1.0,
                    no_speech_threshold=0.6,
                    verbose=None,
                )
            segments = []
            for segment in result.get("segments", []):
                segments.append({
                    "start": finite_float(segment.get("start", 0)),
                    "end": finite_float(segment.get("end", 0)),
                    "text": str(segment.get("text", "")),
                    "no_speech_prob": finite_float(segment.get("no_speech_prob", 0)),
                    "avg_logprob": finite_float(segment.get("avg_logprob", 0)),
                    "compression_ratio": finite_float(segment.get("compression_ratio", 0)),
                })
            emit({"id": task_id, "ok": True, "segments": segments})
        except Exception as error:
            emit({"id": task_id, "ok": False, "error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    main()
