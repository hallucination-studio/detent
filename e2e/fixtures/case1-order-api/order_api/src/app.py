import hashlib
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def export(count):
    rows = [f"item-{i}\n" for i in range(count)]
    buffer = []
    for row in rows:
        if len(buffer) == 100:
            buffer.clear()
        buffer.append(row)
    return "".join(buffer).encode()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        version = os.environ["VERSION"]
        timeout = int(os.environ["REQUEST_TIMEOUT_SECONDS"])
        size = {"/orders/large/export": 137, "/orders/small/export": 3}.get(self.path)
        probe = {"/probes/export?fixture=137": 137, "/probes/export?fixture=3": 3}.get(self.path)
        size = size or probe
        status = 200
        if size == 137 and os.getenv("ORDER_SIMULATE_EXPORT_500") == "1":
            result = dict(error="export failed")
            status = 500
        elif probe:
            result = dict(revision=version, rows=[
                int(row.removeprefix(b"item-")) + 1 for row in export(size).splitlines()
            ])
        elif size:
            data = export(size)
            result = dict(version=version, rows=data.decode().splitlines(), count=data.count(b"\n"), checksum=hashlib.sha256(data).hexdigest())
        elif self.path == "/healthz":
            result = dict(version=version, request_timeout_seconds=timeout, build=os.environ["BUILD_SHA"], image=os.environ["IMAGE_DIGEST"])
        elif self.path == "/metrics":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4")
            self.end_headers()
            self.wfile.write((f'detent_build_info{{version="{version}"}} 1\n'
                              f'detent_ready_replicas 1\n'
                              f'order_api_info{{version="{version}"}} 1\n'
                              f'order_api_request_timeout_seconds {timeout}\n'
                              'order_api_healthy 1\n').encode())
            return
        else:
            return self.send_error(404)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(result).encode())


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8081), Handler).serve_forever()
