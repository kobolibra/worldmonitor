"""Local rolling HLS fixture. The publisher keeps moving while delivery is paused."""
import datetime
import http.server
import pathlib
import re
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit

root = pathlib.Path(sys.argv[1])
port_file = pathlib.Path(sys.argv[2])
segment_seconds = int(sys.argv[3])
segment_count = len(list(root.glob("video-*.ts")))
window = 5
started = time.monotonic()
program_start = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(
    seconds=window * segment_seconds + 2
)
outage_lock = threading.Lock()
outage_until = 0.0


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send_bytes(self, data, kind):
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        global outage_until
        request = urlsplit(self.path)
        if request.path == "/index.m3u8":
            end = min(segment_count, window + int((time.monotonic() - started) / segment_seconds))
            first = end - window
            program = program_start + datetime.timedelta(seconds=first * segment_seconds)
            lines = [
                "#EXTM3U",
                "#EXT-X-VERSION:3",
                f"#EXT-X-TARGETDURATION:{3 if segment_seconds == 2 else 15}",
                f"#EXT-X-MEDIA-SEQUENCE:{first}",
                f"#EXT-X-PROGRAM-DATE-TIME:{program.isoformat(timespec='milliseconds')}",
            ]
            for index in range(first, end):
                lines.extend((f"#EXTINF:{segment_seconds:.3f},", f"video-{index:03d}.ts"))
            self.send_bytes(("\n".join(lines) + "\n").encode(), "application/vnd.apple.mpegurl")
        elif re.fullmatch(r"/video-[0-9]{3}\.ts", request.path):
            path = root / request.path[1:]
            if not path.is_file():
                self.send_error(404)
                return
            with outage_lock:
                wait = max(0.0, outage_until - time.monotonic())
            time.sleep(wait)
            self.send_bytes(path.read_bytes(), "video/mp2t")
        elif request.path == "/outage":
            seconds = float(parse_qs(request.query)["seconds"][0])
            with outage_lock:
                outage_until = time.monotonic() + seconds
            self.send_bytes(b"ok", "text/plain")
        else:
            self.send_error(404)


with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
    port_file.write_text(str(server.server_port))
    server.serve_forever()
