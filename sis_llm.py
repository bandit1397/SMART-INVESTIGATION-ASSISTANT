"""외부 AI(ChatGPT·Claude) 연결: 문장 다듬기, 정황으로 죄명 찾기.

- 표준 라이브러리만 사용 (urllib). 키는 프로젝트 폴더의 .env 에 둔다 (Git 제외).
- AI 결과는 '후보'다. 서버는 결과에서 입력에 없던 숫자·시각·표현을 찾아 경고로 돌려주고,
  화면에서 경찰관이 확인해 [적용]해야 반영된다.
- SIS_AI_PROVIDER=mock 이면 키 없이 동작하는 시험용 응답을 돌려준다.

.env 예)
    SIS_AI_PROVIDER=openai          # openai | anthropic | mock | off
    OPENAI_API_KEY=sk-...
    SIS_OPENAI_MODEL=gpt-4.1-mini
    ANTHROPIC_API_KEY=...
    SIS_ANTHROPIC_MODEL=claude-sonnet-5-5
"""
from __future__ import annotations

import json
import os
import pathlib
import re
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent


def _load_env() -> None:
    p = ROOT / ".env"
    if not p.exists():
        return
    for line in p.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.split(" #", 1)[0].strip().strip('"').strip("'")
        os.environ.setdefault(k.strip(), v)


_load_env()


def _cfg() -> dict:
    prov = os.environ.get("SIS_AI_PROVIDER", "").strip().lower()
    if not prov:
        prov = "openai" if os.environ.get("OPENAI_API_KEY") else "anthropic" if os.environ.get("ANTHROPIC_API_KEY") else "off"
    if prov == "openai":
        return {"provider": "openai", "model": os.environ.get("SIS_OPENAI_MODEL", "gpt-4.1-mini"), "key": os.environ.get("OPENAI_API_KEY", "")}
    if prov == "anthropic":
        return {"provider": "anthropic", "model": os.environ.get("SIS_ANTHROPIC_MODEL", "claude-sonnet-5-5"), "key": os.environ.get("ANTHROPIC_API_KEY", "")}
    if prov == "mock":
        return {"provider": "mock", "model": "mock", "key": "mock"}
    return {"provider": "off", "model": "", "key": ""}


def status() -> dict:
    c = _cfg()
    ok = c["provider"] != "off" and bool(c["key"])
    out = {"ok": ok, "provider": c["provider"], "model": c["model"]}
    if not ok:
        out["hint"] = "PC의 .env 파일에 OPENAI_API_KEY(또는 ANTHROPIC_API_KEY)를 넣고 서버를 다시 시작하세요."
    return out


# ---------------------------------------------------------------- 호출
def _http(url: str, headers: dict, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers={"Content-Type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"AI 서버 오류 {e.code}: {detail}") from None
    except urllib.error.URLError as e:
        raise RuntimeError(f"AI 서버에 연결하지 못했습니다: {e.reason}") from None


def _parse_json(text: str) -> dict:
    t = text.strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t)
    m = re.search(r"\{.*\}", t, re.S)
    return json.loads(m.group(0) if m else t)


def chat_json(system: str, user: str, timeout: float = 60) -> dict:
    c = _cfg()
    if c["provider"] == "openai":
        r = _http("https://api.openai.com/v1/chat/completions", {"Authorization": f"Bearer {c['key']}"}, {
            "model": c["model"], "temperature": 0.1, "response_format": {"type": "json_object"},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        }, timeout)
        return _parse_json(r["choices"][0]["message"]["content"])
    if c["provider"] == "anthropic":
        r = _http("https://api.anthropic.com/v1/messages", {"x-api-key": c["key"], "anthropic-version": "2023-06-01"}, {
            "model": c["model"], "max_tokens": 2000, "temperature": 0.1, "system": system,
            "messages": [{"role": "user", "content": user + "\n\nJSON 객체 하나만 출력하세요."}],
        }, timeout)
        return _parse_json("".join(b.get("text", "") for b in r.get("content", [])))
    raise RuntimeError("AI 가 설정되지 않았습니다. " + status().get("hint", ""))


# ---------------------------------------------------------------- 근거 검사
_KNUM = {"한": 1, "두": 2, "세": 3, "네": 4, "다섯": 5, "여섯": 6, "일곱": 7, "여덟": 8, "아홉": 9, "열": 10}
_JOSA = re.compile(r"(으로써|으로|에서|에게|께서|부터|까지|이라고|라고|이라는|라는|이며|하며|하고|하여|하였다|하였고|였다|이었다|이다|은|는|이|가|을|를|의|에|와|과|로|도|만|고|며|여|다)$")
# 서류 문체에 늘 쓰는 말 (새 표현으로 치지 않음)
_BOILER = set("""피의자 피해자 목격자 경찰관 현장 도착 출동 신고 접수 체포 현행범인 준현행범인 고지 진술 진술거부권 변호인 선임 변명 기회 요지 이유
범죄사실 범죄 사실 해당 따라서 이에 대하여 당시 근거 특정 다음 같다 사항 직접 확인 경위 폭행 상해 위력 방해 손괴 침입 주거 업무 소유 가하였다
형사소송법 형법 제211조 제1항 제2항 체포하였다 인도받았다 도착하였다 접수하고 출동하여 저항 여부 사정 도망 증거인멸 염려 있어 가하여 때려 때리는
등 및 또는 그 이 위 같은 일시 장소 방법 동기 상세 인정 판단 구체적 내용 범행 하여 하였다 하였으며 하는 한 후 주어 주었으며 준 말하고 말하여 경 약""".split())


def _nums(s: str) -> set[str]:
    out = {str(int(x)) for x in re.findall(r"\d+", s)}
    for k, v in _KNUM.items():
        if re.search(rf"(?<![가-힣]){k}\s*(?:대|번|회|차례|명|개|군데)", s):
            out.add(str(v))
    return out


def _words(s: str) -> list[str]:
    s = re.sub(r"\(\s*[^)]*\)", " ", s)  # 빈칸 ( … ) 은 제외
    ws = []
    for w in re.findall(r"[가-힣]{2,}", s):
        base = w
        for _ in range(2):
            nb = _JOSA.sub("", base)
            if len(nb) >= 2:
                base = nb
        ws.append(base)
    return ws


def check_grounding(output: str, sources: list[str]) -> list[dict]:
    """출력에서 입력에 없던 숫자·표현과 사라진 빈칸을 찾는다."""
    src = "\n".join(sources)
    warnings = []
    new_nums = sorted(_nums(output) - _nums(src), key=lambda x: (len(x), x))
    for n in new_nums:
        warnings.append({"kind": "number", "text": n, "message": f"입력에 없던 숫자 '{n}'"})
    seen = set()
    for w in _words(output):
        if w in seen or w in _BOILER or w[:2] in _BOILER:
            continue
        seen.add(w)
        if w in src or w[:-1] in src and len(w) > 2:
            continue
        warnings.append({"kind": "word", "text": w, "message": f"입력에 없던 표현 '{w}'"})
    # 초안에 있던 사실이 빠졌는지 (초안 = sources[0])
    out_words = set(_words(output))
    dropped, seen_d = [], set()
    for w in _words(sources[0] if sources else ""):
        if w in seen_d or w in _BOILER or w[:2] in _BOILER or len(w) < 2:
            continue
        # 말투만 바뀐 것은 빠진 사실로 보지 않는다: 이름은/나이/20살에게/두대/때리고
        if w in ("이름", "나이", "성명", "그리고", "그래서") or re.search(r"(대|살|세|번|회|차례)(에게|은|는|이|가|로)?$", w) or re.fullmatch(r"[가-힣](리|려|고|어|서|며)", w):
            continue
        seen_d.add(w)
        if w not in output and not any(w in o or o in w for o in out_words if len(o) >= 2):
            dropped.append(w)
    for w in dropped[:8]:
        warnings.append({"kind": "dropped", "text": "", "message": f"초안에 있던 '{w}'이(가) 빠졌습니다"})
    blanks_in = len(re.findall(r"\(\s[^)]+\s\)", sources[0] if sources else ""))
    blanks_out = len(re.findall(r"\(\s[^)]+\s\)|\(\s{2,}\)", output))
    if blanks_out < blanks_in:
        warnings.insert(0, {"kind": "blank", "text": "", "message": f"빈칸 ( ) 이 {blanks_in}개에서 {blanks_out}개로 줄었습니다. AI 가 빈칸을 임의로 채웠는지 확인하세요."})
    return warnings


# ---------------------------------------------------------------- 문장 다듬기
POLISH_SYSTEM = """당신은 한국 경찰 수사서류(범죄사실, 현행범인체포서, 수사보고서)의 문장을 다듬는 보조자입니다.
규칙:
1. [초안]과 [입력된 사실]에 있는 사실만 사용합니다. 없는 사실(행위, 횟수, 도구, 부위, 동기, 시각, 장소, 사람, 직업, 나이, 결과)을 절대 추가하지 않습니다.
2. 초안의 빈칸 '( 항목 )' 은 그대로 둡니다. 빈칸을 추측으로 채우지 않습니다. 사실이 [입력된 사실]에 분명히 있으면 그 값으로 채울 수 있습니다.
3. 범죄사실은 '피의자는 (일시)경 (장소)에서 (동기) 피해자 (성명)(나이, 직업)의 (부위)를 (도구)로 (횟수)회 (행위)하여 (죄명 구성요건)하였다.' 처럼 육하원칙에 맞춘 한 문장 문어체로 씁니다.
4. 구어체·중복·말 더듬음을 정리합니다. 숫자는 '2회', '20세'처럼 씁니다. 음성 인식 오타가 분명하면 고치고(예: 주목→주먹) questions 에 '확인' 항목으로 알립니다.
5. 진술은 누가 말한 것인지 유지하고, 경찰관이 직접 본 것과 진술을 섞지 않습니다. 피의자에게 유리한 내용도 빼지 않습니다.
6. 날짜·시각은 초안의 형식(예: 2026. 12. 9. 11:03경)을 그대로 씁니다.
7. 초안에 있는 사실(이름, 나이, 직업, 부위, 도구, 횟수 등)은 빼지 않습니다. 빼야 한다고 판단하면 questions 에 이유를 씁니다.
8. 누구의 것인지 애매한 정보(예: 직업이 피의자 것인지 피해자 것인지)는 문장에 넣지 말고 questions 에 묻습니다.
출력(JSON): {"text": "다듬은 문장", "questions": ["경찰관에게 확인할 질문", ...], "changes": ["바꾼 점 요약", ...]}"""


def polish(section: str, draft: str, facts: list[str], transcripts: list[str], offenses: list[str]) -> dict:
    sources = [draft, *facts, *transcripts]
    if _cfg()["provider"] == "mock":
        res = _mock_polish(draft, facts)
    else:
        user = (f"[서류 부분] {section}\n[죄명] {', '.join(offenses) or '미정'}\n\n[초안]\n{draft}\n\n[입력된 사실]\n" + "\n".join(f"- {f}" for f in facts)
                + ("\n\n[경찰관이 말한 원문]\n" + "\n".join(f"- {t}" for t in transcripts[-5:]) if transcripts else ""))
        res = chat_json(POLISH_SYSTEM, user)
    text = str(res.get("text", "")).strip()
    return {"text": text, "questions": [str(q) for q in res.get("questions", [])][:8], "changes": [str(q) for q in res.get("changes", [])][:8],
            "warnings": check_grounding(text, sources) if text else [], "model": _cfg()["model"]}


def _mock_polish(draft: str, facts: list[str]) -> dict:
    t = draft
    for a, b in [("두 대", "2회"), ("두대", "2회"), ("세 대", "3회"), ("주목으로", "주먹으로"), ("때리고 폭행", "때려 폭행")]:
        t = t.replace(a, b)
    t = re.sub(r"\s{2,}", " ", t)
    return {"text": t, "questions": ["(시험 모드) 실제 AI 가 아닌 시험용 응답입니다."], "changes": ["숫자 표기 정리"]}


# ---------------------------------------------------------------- 죄명 찾기
OFFENSE_SYSTEM = """당신은 한국 형사법에 밝은 경찰 수사 보조자입니다. 경찰관이 말한 범행 정황을 보고 해당할 수 있는 죄명 후보를 고릅니다.
규칙:
1. 정황에 있는 사실만 근거로 판단합니다. 없는 사실을 가정하지 않습니다.
2. 후보마다 구성요건을 나누고, 각 요건이 정황으로 충족되는지(met: true/false)와 근거 문장(evidence)을 적습니다. 충족되지 않거나 모르는 요건은 경찰관에게 물을 질문(question)을 적습니다.
3. [등록된 죄명]에 맞는 것이 있으면 known_id 에 그 id 를 넣습니다. 없으면 known_id 는 null 이고, 죄명·법률·조문을 적습니다. 조문은 확실한 것만 적고 불확실하면 article 에 '확인 필요'를 넣습니다.
4. 가장 가능성 높은 순서로 최대 3개. 경합(예: 폭행과 상해, 절도와 강도)은 구분 기준을 reason 에 씁니다.
5. 등록되지 않은 죄명은 fact_template 을 씁니다. 범죄사실 문장 틀이며, 값 자리에는 [사용 가능한 칸] 의 {칸id} 만 씁니다. 칸에 없는 고정 사실은 쓰지 않습니다.
   예: "피의자는 {offense.occurred_at}경 {offense.place}에서 피해자 {victim.name} 소유의 {offense.target}{|을} {offense.method} 가져가 이를 절취하였다."
출력(JSON): {"candidates":[{"known_id": "assault" | null, "name": "죄명", "law": "형법", "article": "제329조", "confidence": "high|mid|low",
 "reason": "판단 이유", "elements": [{"label": "구성요건", "met": true, "evidence": "정황 속 근거", "slot": "칸id 또는 null", "question": "부족하면 물을 질문"}],
 "fact_template": "등록되지 않은 죄명일 때만"}], "questions": ["전체적으로 확인할 질문"], "note": "주의사항"}"""


def suggest_offense(narrative: str, known: list[dict], slots: list[dict]) -> dict:
    if _cfg()["provider"] == "mock":
        return {"candidates": [], "questions": ["(시험 모드) 실제 AI 가 아닌 시험용 응답입니다."], "note": "", "model": "mock"}
    user = ("[정황]\n" + narrative + "\n\n[등록된 죄명]\n" + "\n".join(f"- {k['id']}: {k['name']} ({k['law']} {k['article']}) 요건: {', '.join(k['elements'])}" for k in known)
            + "\n\n[사용 가능한 칸]\n" + "\n".join(f"- {s['id']}: {s['label']}" for s in slots))
    res = chat_json(OFFENSE_SYSTEM, user)
    allowed = {s["id"] for s in slots}
    known_ids = {k["id"] for k in known}
    out = []
    for c in res.get("candidates", [])[:3]:
        kid = c.get("known_id") if c.get("known_id") in known_ids else None
        tpl = str(c.get("fact_template") or "")
        bad = [m for m in re.findall(r"\{([\w.]+)", tpl) if m not in allowed]
        els = []
        for e in c.get("elements", [])[:8]:
            slot = e.get("slot") if e.get("slot") in allowed else None
            els.append({"label": str(e.get("label", "")), "met": bool(e.get("met")), "evidence": str(e.get("evidence") or ""), "slot": slot, "question": str(e.get("question") or "")})
        out.append({"known_id": kid, "name": str(c.get("name", "")), "law": str(c.get("law", "형법")), "article": str(c.get("article", "확인 필요")),
                    "confidence": c.get("confidence") if c.get("confidence") in ("high", "mid", "low") else "low", "reason": str(c.get("reason", "")),
                    "elements": els, "fact_template": "" if (kid or bad) else tpl})
    return {"candidates": out, "questions": [str(q) for q in res.get("questions", [])][:6], "note": str(res.get("note", "")), "model": _cfg()["model"]}
