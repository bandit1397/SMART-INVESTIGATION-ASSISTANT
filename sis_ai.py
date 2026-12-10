"""SIS 2·3단계 AI 모듈 (로컬 전용).

- extract(): 경찰관이 말한 구어체 진술 → 사건 슬롯 후보 (Ollama, 외부 API 미사용)
- transcribe(): 녹음 → 텍스트 (Faster Whisper, 설치된 경우에만)

AI 결과는 '후보'일 뿐이다. 각 후보에 원문 근거 일치도(grounded)를 붙여 돌려주고,
경찰관이 화면에서 확인·선택한 것만 사건에 반영된다 (작성 원칙 1: 확인되지 않은 사실 생성 금지).
"""
from __future__ import annotations

import datetime as dt
import json
import os
import pathlib
import re
import threading
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
os.environ.setdefault("HF_HOME", str(ROOT / ".models"))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
OLLAMA_URL = os.environ.get("SIS_OLLAMA_URL", "http://127.0.0.1:11434")
OLLAMA_MODEL = os.environ.get("SIS_OLLAMA_MODEL", "qwen3:4b")
WHISPER_MODEL = os.environ.get("SIS_WHISPER_MODEL", "small")
WHISPER_DEVICE = os.environ.get("SIS_WHISPER_DEVICE", "cpu")
WHISPER_COMPUTE = os.environ.get("SIS_WHISPER_COMPUTE", "int8")

SOURCES = ["observed", "statement:victim", "statement:witness", "statement:suspect",
           "statement:reporter", "document", "unconfirmed"]
SOURCE_KO = {
    "observed": "경찰관이 직접 보거나 확인한 것",
    "statement:victim": "피해자가 말한 것",
    "statement:witness": "목격자가 말한 것",
    "statement:suspect": "피의자가 말한 것",
    "statement:reporter": "신고자가 말한 것(112 신고 내용)",
    "document": "신분증·조회·CCTV 등 자료로 확인한 것",
    "unconfirmed": "확실하지 않은 것",
}


def _load_slots() -> dict:
    cm = json.loads((ROOT / "schema" / "case_model.json").read_text(encoding="utf-8"))
    out = {}
    for g in cm["groups"]:
        for s in g["slots"]:
            out[s["id"]] = s
    return out


SLOTS = _load_slots()
# AI가 채우지 않는 슬롯 (선택은 화면에서)
EXCLUDE = {"offense.ids", "report.code"}


# ---------------------------------------------------------------- Ollama
def _post(path: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(OLLAMA_URL + path, data=json.dumps(payload).encode("utf-8"),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def ollama_status() -> dict:
    try:
        with urllib.request.urlopen(OLLAMA_URL + "/api/tags", timeout=3) as r:
            tags = json.loads(r.read().decode("utf-8"))
        names = [m["name"] for m in tags.get("models", [])]
        return {"ok": OLLAMA_MODEL in names, "model": OLLAMA_MODEL, "installed": names}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "model": OLLAMA_MODEL, "error": str(e)}


def _slot_line(sid: str) -> str:
    s = SLOTS[sid]
    t = s["type"]
    if t == "datetime":
        fmt = "일시 YYYY-MM-DDTHH:MM"
    elif t == "date":
        fmt = "날짜 YYYY-MM-DD"
    elif t in ("enum", "list:enum"):
        fmt = "다음 중 선택: " + " / ".join(s["options"])
        if t == "list:enum":
            fmt += " (여러 개면 쉼표로)"
    elif t == "list:text":
        fmt = "여러 개면 항목마다 따로 출력"
    else:
        fmt = "문장"
    hint = f" — {s['hint']}" if s.get("hint") else ""
    return f"- {sid}: {s['label']} [{fmt}]{hint}"


def _prompt(slot_ids: list[str], now: dt.datetime) -> str:
    lines = "\n".join(_slot_line(s) for s in slot_ids)
    src = "\n".join(f"- {k}: {v}" for k, v in SOURCE_KO.items())
    wd = "월화수목금토일"[now.weekday()]
    return f"""너는 경찰 수사서류 작성 보조 프로그램의 '정보 추출기'다.
현장 경찰관이 말로 설명한 사건 내용에서 아래 항목에 해당하는 사실을 찾아 JSON으로만 출력한다.

[반드시 지킬 규칙]
1. 말한 내용에 없는 사실은 절대 만들지 않는다. 추측·보충·일반론 금지. 모르면 그 항목은 출력하지 않는다.
2. value 는 경찰관이 말한 표현을 최대한 그대로 옮기되, 수사서류에 맞게 '~하였다' 형태로 간결히 다듬는다. 새로운 정보를 덧붙이지 않는다.
3. 기준 시각은 {now:%Y-%m-%d} ({wd}) {now:%H:%M} 이다. '오늘'은 기준일, '어제·어젯밤'은 하루 전이다.
   '새벽 1시'=01:00, '오전 5시 20분'=05:20, '밤 10시'=22:00, '오후 3시'=15:00. 일시는 YYYY-MM-DDTHH:MM 로 쓴다.
   시각만 말하고 날짜를 말하지 않았으면 기준일로 하되, 기준 시각보다 늦은 시각이면 하루 전으로 한다.
4. source 는 그 사실을 누가 확인했는지다:
{src}
   경찰관이 '봤다·확인했다·있었다'고 한 현장 모습은 observed, '피해자가 ~라고 했다'는 statement:victim 이다.
5. 진술 항목(statements.*)에는 그 사람이 한 말의 요지를 넣는다. 피의자가 변명하거나 상대방 잘못을 주장한 내용은 statements.suspect_favorable 에도 넣는다.
6. 체포 필요성(arrest.flight_risk_facts 등)은 실제로 있었던 행동만 넣는다. '도주 우려가 있다' 같은 판단 문구는 넣지 않는다.
7. 같은 항목에 해당하는 사실이 여러 개면 items 에 각각 넣는다.

[항목 목록]
{lines}
"""


def _schema(slot_ids: list[str]) -> dict:
    return {
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "enum": slot_ids},
                        "value": {"type": "string"},
                        "source": {"type": "string", "enum": SOURCES},
                    },
                    "required": ["id", "value", "source"],
                },
            }
        },
        "required": ["items"],
    }


# ---------------------------------------------------------------- 근거 확인
_NUM = re.compile(r"\d+")
_KNUM = {"한": 1, "두": 2, "세": 3, "네": 4, "다섯": 5, "여섯": 6, "일곱": 7, "여덟": 8, "아홉": 9, "열": 10, "열한": 11, "열두": 12}


def _bigrams(s: str) -> set[str]:
    s = re.sub(r"[\s\W_]+", "", s)
    return {s[i:i + 2] for i in range(len(s) - 1)}


def _grounding(value: str, kind: str, text: str) -> float:
    """후보 값이 원문에 얼마나 근거하는지 0~1. 날짜·선택형은 숫자·핵심어 기준."""
    if kind in ("datetime", "date"):
        m = re.search(r"T(\d{2}):(\d{2})", value)
        if not m:
            return 0.5
        h, mi = int(m.group(1)), int(m.group(2))
        nums = {int(x) for x in _NUM.findall(text)} | set(_KNUM.values() if any(k + "시" in text for k in _KNUM) else [])
        hours_ok = h in nums or (h - 12) in nums or (h == 0 and 12 in nums)
        min_ok = mi == 0 or mi in nums
        return 1.0 if hours_ok and min_ok else (0.5 if hours_ok else 0.0)
    if kind in ("enum", "list:enum"):
        return 1.0  # 선택지 중 하나로 제한되므로 원문 대조 대신 경찰관 확인에 맡김
    vb = _bigrams(value)
    if not vb:
        return 0.0
    return len(vb & _bigrams(text)) / len(vb)


def _normalize(sid: str, value: str):
    s = SLOTS[sid]
    t = s["type"]
    v = value.strip()
    if not v:
        return None
    if t == "datetime":
        m = re.match(r"(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})", v)
        return f"{int(m[1]):04d}-{int(m[2]):02d}-{int(m[3]):02d}T{int(m[4]):02d}:{m[5]}" if m else None
    if t == "date":
        m = re.match(r"(\d{4})-(\d{1,2})-(\d{1,2})", v)
        return f"{int(m[1]):04d}-{int(m[2]):02d}-{int(m[3]):02d}" if m else None
    if t == "enum":
        return v if v in s["options"] else None
    if t == "list:enum":
        vals = [o for o in s["options"] if o in v]
        return vals or None
    return v


def extract(text: str, slot_ids: list[str] | None = None, now: dt.datetime | None = None, timeout: float = 600) -> dict:
    now = now or dt.datetime.now()
    ids = [s for s in (slot_ids or list(SLOTS)) if s in SLOTS and s not in EXCLUDE]
    t0 = time.time()
    res = _post("/api/chat", {
        "model": OLLAMA_MODEL,
        "think": False,
        "stream": False,
        "format": _schema(ids),
        "options": {"temperature": 0, "num_ctx": 8192, "num_gpu": int(os.environ.get("SIS_OLLAMA_NUM_GPU", "0")), "num_predict": 1200},
        "keep_alive": "30m",
        "messages": [
            {"role": "system", "content": _prompt(ids, now)},
            {"role": "user", "content": f"[경찰관 설명]\n{text.strip()}"},
        ],
    }, timeout=timeout)
    raw = res.get("message", {}).get("content", "")
    try:
        items = json.loads(raw).get("items", [])
    except json.JSONDecodeError:
        items = []
    cands, seen = [], set()
    for it in items:
        sid, val, src = it.get("id"), it.get("value", ""), it.get("source", "observed")
        if sid not in SLOTS or sid in EXCLUDE:
            continue
        norm = _normalize(sid, val)
        if norm is None:
            continue
        key = (sid, json.dumps(norm, ensure_ascii=False))
        if key in seen:
            continue
        seen.add(key)
        kind = SLOTS[sid]["type"]
        g = _grounding(val if isinstance(norm, str) else ",".join(norm), kind, text)
        cands.append({
            "id": sid, "label": SLOTS[sid]["label"], "type": kind, "value": norm,
            "source": src if src in SOURCES else "unconfirmed",
            "grounded": round(g, 2),
            "check": g < 0.5,  # 원문과 겹치는 표현이 적으면 '확인 필요'로 표시, 기본 미선택
        })
    return {
        "model": OLLAMA_MODEL,
        "seconds": round(time.time() - t0, 1),
        "eval_count": res.get("eval_count"),
        "candidates": cands,
    }


# ---------------------------------------------------------------- Whisper
_whisper = None
_whisper_lock = threading.Lock()
WHISPER_PROMPT = "112 신고 출동 현장 도착 피해자 피의자 목격자 현행범인 체포 미란다 원칙 고지 폭행 상해 지구대 순경 경장 경사"


def whisper_status() -> dict:
    try:
        import faster_whisper  # noqa: F401
    except ImportError:
        return {"ok": False, "installed": False, "model": WHISPER_MODEL}
    return {"ok": True, "installed": True, "model": WHISPER_MODEL, "loaded": _whisper is not None, "device": WHISPER_DEVICE}


def _get_whisper():
    global _whisper
    with _whisper_lock:
        if _whisper is None:
            from faster_whisper import WhisperModel
            _whisper = WhisperModel(WHISPER_MODEL, device=WHISPER_DEVICE, compute_type=WHISPER_COMPUTE)
        return _whisper


def _decode(path: str):
    """ffmpeg 로 16kHz 모노 float32 로 변환 (휴대폰 녹음 webm/opus, m4a, wav 모두)."""
    import subprocess
    import numpy as np
    proc = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
                          capture_output=True, check=True)
    return np.frombuffer(proc.stdout, dtype=np.float32)


def transcribe(path: str) -> dict:
    t0 = time.time()
    model = _get_whisper()
    audio = _decode(path)
    segments, info = model.transcribe(audio, language="ko", vad_filter=True, beam_size=5, initial_prompt=WHISPER_PROMPT)
    text = " ".join(s.text.strip() for s in segments).strip()
    return {"text": text, "seconds": round(time.time() - t0, 1), "audio_seconds": round(info.duration, 1), "model": WHISPER_MODEL}
