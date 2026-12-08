"""SIS 1단계 개발용 정적 서버 (표준 라이브러리만 사용).

    python server.py              # http://127.0.0.1:8080  (PC에서 확인)
    python server.py --port 9000

스마트폰 접속(HTTPS, 권장):
    tailscale serve --bg 8080     # https://<PC이름>.<tailnet>.ts.net 으로 접속
기본값은 127.0.0.1 에만 열리므로 같은 와이파이의 다른 기기에서는 접속할 수 없다(의도된 동작).
"""
import argparse
import http.server
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".webmanifest": "application/manifest+json; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".svg": "image/svg+xml",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            self.send_response(302)
            self.send_header("Location", "/web/")
            self.end_headers()
            return
        # 저장소의 문서·도구·설정은 내보내지 않는다
        top = self.path.lstrip("/").split("/", 1)[0].split("?", 1)[0]
        if top not in ("web", "schema", "scenarios", "favicon.ico"):
            self.send_error(404)
            return
        super().do_GET()

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8080)
    a = ap.parse_args()
    srv = http.server.ThreadingHTTPServer((a.host, a.port), Handler)
    print(f"SIS 서버: http://{a.host}:{a.port}/web/  (종료: Ctrl+C)")
    srv.serve_forever()


if __name__ == "__main__":
    main()
