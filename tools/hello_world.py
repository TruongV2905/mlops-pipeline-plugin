import json
import sys

from common import SCHEMA_VERSION, run, utc_now


def hello_world(_request, data):
    if data.get("action") != "hello_world":
        raise ValueError("Unsupported action")
    return {"status": "SUCCESS", "plugin": "mlops-pipeline", "message": "MLOps Plugin is working", "source": "real-python-process"}


if __name__ == "__main__":
    if sys.stdin.isatty():
        request = {"workspaceId": "standalone-smoke", "runId": "standalone-smoke", "traceId": "standalone-smoke"}
        print(json.dumps({"schemaVersion": SCHEMA_VERSION, "type": "TOOL_RESULT", **request, "timestamp": utc_now(), "data": hello_world({}, {"action": "hello_world"})}))
    else:
        run(hello_world)
