r"""SIS 개발용 서버 (표준 라이브러리 + 음성 인식).

    .venv/Scripts/python server.py   # 음성 인식 포함 (faster-whisper 가 설치된 가상환경)
    python server.py                  # 음성 인식 없이 화면만
    python server.py --port 9000

API
    GET  /api/health       서버·음성 인식 상태
    POST /api/transcribe   녹음 파일(본문 그대로) → {"text": ...}. 녹음은 변환 직후 삭제한다.
    POST /api/ai/polish    초안 문장 다듬기 (외부 AI, .env 에 키 필요)
    POST /api/ai/offense   정황으로 죄명 후보 찾기 (외부 AI)

스마트폰 접속(HTTPS, 권장):
    tailscale serve --bg 8080     # https://<PC이름>.<tailnet>.ts.net 으로 접속
기본값은 127.0.0.1 에만 열리므로 같은 와이파이의 다른 기기에서는 접속할 수 없다(의도된 동작).
"""
import argparse
import http.server
import json
import os
import pathlib
import tempfile
import threading

ROOT = pathlib.Path(__file__).resolve().parent
TMP = ROOT / ".tmp"
MAX_AUDIO = 25 * 1024 * 1024  # 25MB (약 20분 분량 opus)
_asr_lock = threading.Lock()   # 음성 인식은 한 번에 하나씩 (메모리 8GB PC)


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
        if self.path == "/api/health":
            return self._health()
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

    # ---------------- API
    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.startswith("/api/ai/"):
            return self._ai()
        if self.path != "/api/transcribe":
            self.send_error(404)
            return
        try:
            import sis_ai
        except Exception as e:  # noqa: BLE001
            return self._json(503, {"error": f"AI 모듈을 불러오지 못했습니다: {e}"})
        if not sis_ai.whisper_status()["ok"]:
            return self._json(503, {"error": "음성 인식(faster-whisper)이 설치되지 않았습니다. .venv 의 python 으로 서버를 실행하세요."})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_AUDIO:
            return self._json(413, {"error": "녹음 파일이 비었거나 너무 큽니다."})
        data = self.rfile.read(n)
        TMP.mkdir(exist_ok=True)
        fd, path = tempfile.mkstemp(prefix="rec_", suffix=".audio", dir=TMP)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            with _asr_lock:
                res = sis_ai.transcribe(path)
            return self._json(200, res)
        except Exception as e:  # noqa: BLE001
            return self._json(500, {"error": f"음성 인식 실패: {e}"})
        finally:
            try:
                os.remove(path)  # 녹음 원본은 남기지 않는다
            except OSError:
                pass

    def _ai(self):
        import sis_llm
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > 300_000:
            return self._json(413, {"error": "요청이 비었거나 너무 큽니다."})
        try:
            req = json.loads(self.rfile.read(n).decode("utf-8"))
        except ValueError:
            return self._json(400, {"error": "JSON 형식이 아닙니다."})
        if not sis_llm.status()["ok"]:
            return self._json(503, {"error": "AI 가 설정되지 않았습니다.", **sis_llm.status()})
        try:
            if self.path == "/api/ai/polish":
                res = sis_llm.polish(str(req.get("section", "")), str(req.get("draft", "")), [str(x) for x in req.get("facts", [])],
                                     [str(x) for x in req.get("transcripts", [])], [str(x) for x in req.get("offenses", [])], str(req.get("ref_date", "")))
            elif self.path == "/api/ai/facts":
                res = sis_llm.draft_facts(str(req.get("narrative", "")), [x for x in req.get("offenses", []) if isinstance(x, dict)][:6],
                                          [str(x) for x in req.get("facts", [])], str(req.get("ref_date", "")))
            elif self.path == "/api/ai/statement":
                res = sis_llm.tidy_statement(str(req.get("text", ""))[:4000], str(req.get("role", "")), str(req.get("ref_date", "")), str(req.get("style", "요지")))
            elif self.path == "/api/ai/offense":
                res = sis_llm.suggest_offense(str(req.get("narrative", "")), req.get("known", []), req.get("slots", []), [str(x) for x in req.get("hints", [])][:8])
            else:
                return self._json(404, {"error": "없는 주소"})
            return self._json(200, res)
        except Exception as e:  # noqa: BLE001
            return self._json(502, {"error": str(e)})

    def _health(self):
        try:
            import sis_ai
            w = sis_ai.whisper_status()
        except Exception as e:  # noqa: BLE001
            w = {"ok": False, "error": str(e)}
        try:
            import sis_llm
            a = sis_llm.status()
        except Exception as e:  # noqa: BLE001
            a = {"ok": False, "error": str(e)}
        return self._json(200, {"ok": True, "whisper": w, "ai": a})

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
    try:
        import sis_ai
        if sis_ai.whisper_status()["ok"]:
            print(f"음성 인식: Whisper {sis_ai.WHISPER_MODEL} ({sis_ai.WHISPER_DEVICE}) — 미리 불러오는 중...")
            threading.Thread(target=sis_ai._get_whisper, daemon=True).start()
        else:
            print("음성 인식: 사용 안 함 (faster-whisper 미설치 — .venv/Scripts/python server.py 로 실행)")
    except Exception as e:  # noqa: BLE001
        print(f"음성 인식: 사용 안 함 ({e})")
    srv.serve_forever()


if __name__ == "__main__":
    main()
