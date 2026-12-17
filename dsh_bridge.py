"""One contract-1 request per DSH process. Author confirmation stays in Web."""
import json
import os
import sqlite3
import sys
from pathlib import Path

from application import encode
from backend import Harness, engine

OPS = {"hello", "list", "create", "open", "search", "propose", "draft",
       "start", "checkpoint", "submit", "pause", "resume", "cancel"}
LIMIT = 2 * 1024 * 1024


def error(code, reason, retryable=False):
    return dict(contract=1, status="error", code=code, reason=reason, retryable=retryable,
                version=None, warnings=[], sources=[], next=[])


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate field")
    return fields


def dispatch(raw):
    if len(raw) > LIMIT:
        return error("TOO_LARGE", "Request exceeds 2 MiB")
    q = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
    encode(q).encode("utf-8")  # Reject non-finite numbers and lone surrogates before writing.
    if not isinstance(q, dict) or type(q.get("contract")) is not int or q["contract"] != 1:
        return error("CONTRACT", "CONTRACT")
    if not isinstance(q.get("op"), str) or not isinstance(q.get("params", {}), dict):
        return error("INVALID", "Invalid request")
    if q["op"] not in OPS or q.keys() - {"contract", "op", "book", "base", "key", "params"}:
        return error("DENIED", "DENIED")

    location = os.environ.get("NOVEL_DB")
    path = Path(location) if location is not None else Path.home() / ".novel-engine" / "novel.sqlite"
    if not path.is_absolute():
        return error("INVALID", "NOVEL_DB must be an absolute path")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    principal = (str(os.getuid()), "*", "author")
    return Harness(engine(str(path)), principal, confirm=False, resume=True, model=True).call(q)


def main():
    os.umask(0o077)
    try:
        result = dispatch(sys.stdin.buffer.read(LIMIT + 1))
    except (ValueError, RecursionError):
        result = error("INVALID", "Invalid JSON request")
    except (OSError, sqlite3.Error):
        result = error("STORE", "Storage unavailable", retryable=True)
    sys.stdout.buffer.write(encode(result).encode("utf-8") + b"\n")


if __name__ == "__main__":
    main()
