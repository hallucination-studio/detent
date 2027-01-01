"""Protected GitLab job. Record a negative observation even if deployment succeeded."""
import hashlib
import json
import os
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

env = os.environ

def get(url):
    with urllib.request.urlopen(url, timeout=5) as response:
        return json.load(response)

def metric(query, version=None):
    data = get(env["PROMETHEUS_URL"] + "/api/v1/query?" + urllib.parse.urlencode({"query": query}))
    if data["status"] != "success" or data["data"]["resultType"] != "vector":
        raise ValueError()
    row, = data["data"]["result"]
    labels = row["metric"]
    if labels["job"] != "order-api" or labels["instance"] != "k3s:30081":
        raise ValueError()
    if version and labels["version"] != version:
        raise ValueError()
    return float(row["value"][1])

def verify():
    values = dict(line.strip().split(": ", 1) for line in open("values-prod.yaml") if ": " in line)
    version, timeout = values["version"], int(values["request_timeout_seconds"])
    origin = env["ORDER_ORIGIN"]
    health = get(origin + "/healthz")
    if health["version"] != version or health["request_timeout_seconds"] != timeout:
        return "fail"
    for size, name in [(3, "small"), (137, "large")]:
        result = get(origin + "/orders/" + name + "/export")
        rows = ["item-" + str(n) for n in range(size)]
        checksum = hashlib.sha256(("\n".join(rows) + "\n").encode()).hexdigest()
        if result["version"] != version or result["count"] != size or result["rows"] != rows or result["checksum"] != checksum:
            return "fail"
    for name, expected in [("info", 1), ("healthy", 1), ("request_timeout_seconds", timeout)]:
        query = 'order_api_' + name + '{job="order-api",instance="k3s:30081"}'
        tag = version if name == "info" else None
        if not 0 <= time.time() - metric("timestamp(" + query + ")", tag) <= 30:
            return "unknown"
        if metric(query, tag) != expected:
            return "fail"
    return "pass"

try:
    status = verify()
except urllib.error.HTTPError:
    status = "fail"
except (ValueError, KeyError, OSError, TypeError):
    status = "unknown"
print(json.dumps(dict(projectId=env["CI_PROJECT_ID"], pipelineId=env["CI_PIPELINE_ID"], jobId=env["CI_JOB_ID"],
                      ref=env["CI_COMMIT_REF_NAME"], sha=env["CI_COMMIT_SHA"], status=status,
                      observedAt=datetime.now(timezone.utc).isoformat())))
