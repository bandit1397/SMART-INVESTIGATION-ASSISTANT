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
    s = re.sub(r"(?<=\d),(?=\d{3})", "", s)
    s = re.sub(r"(\d+)\s*만\s*(\d+)\s*천", lambda m: str(int(m.group(1)) * 10000 + int(m.group(2)) * 1000), s)
    s = re.sub(r"(\d+)\s*천", lambda m: str(int(m.group(1)) * 1000), s)
    s = re.sub(r"(\d+)\s*만", lambda m: str(int(m.group(1)) * 10000), s)
    out = {str(int(x)) for x in re.findall(r"\d+", s)}
    # '오후 2시' → 14:00, '밤 10시' → 22:00
    for m in re.finditer(r"(오후|저녁|밤)\s*(\d{1,2})\s*시", s):
        out.add(str(int(m.group(2)) % 12 + 12))
    if re.search(r"\d\s*시", s):
        out.add("0")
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


def check_grounding(output: str, sources: list[str], allow: set | None = None) -> list[dict]:
    """출력에서 입력에 없던 숫자·표현과 사라진 빈칸을 찾는다."""
    src = "\n".join(sources)
    warnings = []
    new_nums = sorted(_nums(output) - _nums(src), key=lambda x: (len(x), x))
    for n in new_nums:
        warnings.append({"kind": "number", "text": n, "message": f"입력에 없던 숫자 '{n}'"})
    seen = set()
    for w in _words(output):
        if w in seen or w in _BOILER or w[:2] in _BOILER or (allow and (w in allow or w[:2] in allow)):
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
10. 초안이 '가. 현장 상황', '나. 피해자 진술' 처럼 문단으로 나뉘어 있으면 문단 제목과 나눔을 그대로 두고 문단 안의 문장만 다듬습니다. 다른 문단의 내용을 옮겨 섞지 않습니다.
9. 문장이 자연스럽게 이어지도록 어순·연결어·표현을 자유롭게 다듬어도 됩니다. 사실을 더하거나 빼는 것만 안 됩니다.
출력(JSON): {"text": "다듬은 문장", "questions": ["경찰관에게 확인할 질문", ...], "changes": ["바꾼 점 요약", ...]}"""


def polish(section: str, draft: str, facts: list[str], transcripts: list[str], offenses: list[str], ref_date: str = "") -> dict:
    ref_line, ref_src = ref_dates(ref_date)
    sources = [draft, *facts, *transcripts, *ref_src]
    if _cfg()["provider"] == "mock":
        res = _mock_polish(draft, facts)
    else:
        user = (f"{ref_line}\n[서류 부분] {section}\n[죄명] {', '.join(offenses) or '미정'}\n\n[초안]\n{draft}\n\n[입력된 사실]\n" + "\n".join(f"- {f}" for f in facts)
                + ("\n\n[경찰관이 말한 원문]\n" + "\n".join(f"- {t}" for t in transcripts[-5:]) if transcripts else ""))
        res = chat_json(POLISH_SYSTEM + "\n" + WRITING_RULES, user)
    text = str(res.get("text", "")).strip()
    return {"text": text, "questions": [str(q) for q in res.get("questions", [])][:8], "changes": [str(q) for q in res.get("changes", [])][:8],
            "warnings": check_grounding(text, sources) if text else [], "model": _cfg()["model"]}


def _mock_polish(draft: str, facts: list[str]) -> dict:
    t = draft
    for a, b in [("두 대", "2회"), ("두대", "2회"), ("세 대", "3회"), ("주목으로", "주먹으로"), ("때리고 폭행", "때려 폭행")]:
        t = t.replace(a, b)
    t = re.sub(r"\s{2,}", " ", t)
    return {"text": t, "questions": ["(시험 모드) 실제 AI 가 아닌 시험용 응답입니다."], "changes": ["숫자 표기 정리"]}



LEGAL_GUIDE = """[현장에서 자주 쓰는 죄명과 조문 — 이 표에 있는 것은 이 표기를 그대로 쓰세요]
- 폭행 형법 제260조 제1항 / 상해 형법 제257조 제1항 / 특수폭행 형법 제261조 / 특수상해 형법 제258조의2 제1항
- 협박 형법 제283조 제1항 / 모욕 형법 제311조 / 명예훼손 형법 제307조 제1항
- 절도 형법 제329조 / 강도 형법 제333조 / 공갈 형법 제350조 제1항
- 사기 형법 제347조 제1항 / 컴퓨터등사용사기 형법 제347조의2 (사람이 아닌 정보처리장치에 입력해 이익을 얻을 때)
- 횡령 형법 제355조 제1항 / 점유이탈물횡령 형법 제360조 제1항 / 장물취득 형법 제362조 제1항
- 재물손괴 형법 제366조 / 주거침입 형법 제319조 제1항 / 퇴거불응 형법 제319조 제2항
- 업무방해 형법 제314조 제1항 / 공무집행방해 형법 제136조 제1항
- 여신전문금융업법위반 여신전문금융업법 제70조 제1항 제3호 (분실·도난된 신용카드·직불카드를 판매하거나 사용)
- 경범죄처벌법위반(음주소란) 경범죄처벌법 제3조 제1항 제20호 / 경범죄처벌법위반(무전취식) 경범죄처벌법 제3조 제1항 제39호
[판단 예]
- 분실된 카드를 주워 가게에서 물건을 사는 데 쓴 경우: ① 점유이탈물횡령(카드를 주워 가짐) ② 여신전문금융업법위반(분실 카드 사용) ③ 사기(가맹점 주인을 속여 물건을 받음). ②와 ③은 따로 성립합니다.
- 도난 카드면 ①은 절도·장물 등 경위에 따라 다릅니다. 습득 경위가 불명확하면 질문하세요.
- 술값을 낼 돈이 없으면서 주문한 경우: 사기(처음부터 낼 의사·능력이 없음) 또는 경범죄처벌법위반(무전취식) — 금액·고의에 따라 다르므로 질문하세요."""

# ---------------------------------------------------------------- 죄명 찾기
OFFENSE_SYSTEM = """당신은 한국 형사법에 밝은 경찰 수사 보조자입니다. 경찰관이 말한 범행 정황을 보고 해당할 수 있는 죄명 후보를 고릅니다.
규칙:
1. 정황에 있는 사실만 근거로 판단합니다. 없는 사실을 가정하지 않습니다.
2. 후보마다 구성요건을 나누고, 각 요건이 정황으로 충족되는지(met: true/false)와 근거 문장(evidence)을 적습니다. 충족되지 않거나 모르는 요건은 경찰관에게 물을 질문(question)을 적습니다.
3. [등록된 죄명]에 맞는 것이 있으면 known_id 에 그 id 를 넣습니다. 없으면 known_id 는 null 이고, 죄명·법률·조문을 적습니다. 조문은 확실한 것만 적고 불확실하면 article 에 '확인 필요'를 넣습니다.
4. 성립하는 죄가 여럿이면(경합) 모두 후보로 냅니다. 가능성 높은 순서로 최대 4개. 경합(예: 폭행과 상해, 절도와 강도)은 구분 기준을 reason 에 씁니다.
5. 등록되지 않은 죄명은 fact_template 을 씁니다. 범죄사실 문장 틀이며, 값 자리에는 [사용 가능한 칸] 의 {칸id} 만 씁니다. 칸에 없는 고정 사실은 쓰지 않습니다.
   예: "피의자는 {offense.occurred_at}경 {offense.place}에서 피해자 {victim.name} 소유의 {offense.target}{|을} {offense.method} 가져가 이를 절취하였다."
출력(JSON): {"candidates":[{"known_id": "assault" | null, "name": "죄명", "law": "형법", "article": "제329조", "confidence": "high|mid|low",
 "reason": "판단 이유", "elements": [{"label": "구성요건", "met": true, "evidence": "정황 속 근거", "slot": "칸id 또는 null", "question": "부족하면 물을 질문"}],
 "fact_template": "등록되지 않은 죄명일 때만"}], "questions": ["전체적으로 확인할 질문"], "note": "주의사항"}"""


def suggest_offense(narrative: str, known: list[dict], slots: list[dict], hints: list[str] | None = None) -> dict:
    if _cfg()["provider"] == "mock":
        return {"candidates": [], "questions": ["(시험 모드) 실제 AI 가 아닌 시험용 응답입니다."], "note": "", "model": "mock"}
    user = ("[정황]\n" + narrative + "\n\n[등록된 죄명]\n" + "\n".join(f"- {k['id']}: {k['name']} ({k['law']} {k['article']}) 요건: {', '.join(k['elements'])}" for k in known)
            + "\n\n[사용 가능한 칸]\n" + "\n".join(f"- {s['id']}: {s['label']}" for s in slots)
            + ("\n\n[규칙으로 찾은 참고 후보 — 맞으면 포함, 틀리면 제외]\n" + "\n".join(f"- {h}" for h in hints) if hints else ""))
    res = chat_json(OFFENSE_SYSTEM + "\n\n" + LEGAL_GUIDE, user)
    allowed = {s["id"] for s in slots}
    known_ids = {k["id"] for k in known}
    out = []
    for c in res.get("candidates", [])[:4]:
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


# ---------------------------------------------------------------- 정황 → 범죄사실 바로 작성
FACTS_SYSTEM = """당신은 한국 경찰의 범죄사실 작성 보조자입니다. 경찰관이 말한 [정황]과 정해진 [죄명]으로 범죄사실을 작성합니다.
규칙:
1. [정황]에 있는 사실만 씁니다. 정황에 없는 사실(일시, 장소, 금액, 물건, 횟수, 사람, 방법)은 절대 지어내지 않습니다.
2. 죄명의 구성요건에 필요한데 정황에 없는 사실은 '( 항목 )' 빈칸으로 남겨 문장을 완성합니다. 빈칸 안에는 무엇을 적어야 하는지 짧게 씁니다.
   예: '( 습득 일시 )경 ( 습득 장소 )에서', '( 구입 물품 ) 시가 ( 금액 )원 상당'.
3. 첫 문장은 피의자 인적사항입니다. 정황에서 피의자를 알 수 없으면 '피의자는 ( 피의자 성명·생년월일·주거 )이다.'로 씁니다.
4. 죄명이 둘 이상이면 '가. 죄명', '나. 죄명' 순서로 나누고, 앞에 쓴 사실은 '위와 같이', '위 가.항과 같이 습득한 카드를' 처럼 이어받습니다.
5. 각 죄명은 구성요건이 모두 드러나게 육하원칙 한 문단으로 쓰고, 구성요건에 맞는 법률 문체로 끝맺습니다.
   예: 점유이탈물횡령 → '…피해자에게 돌려주거나 경찰관서에 신고하는 등 필요한 절차를 밟지 아니하고 가져가 이를 횡령하였다.'
       사기 → '…마치 정당한 카드 사용 권한이 있는 것처럼 행세하여 이에 속은 ( 가맹점 ) 업주(종업원)로부터 ( 물품 )을 교부받았다.'
       절도 → '…피해자 소유의 ( 물건 )을 가지고 가 이를 절취하였다.'
6. 날짜·시각은 '2026. 12. 9. 11:03경' 형식, 숫자는 '2회', '20세', '5,000원' 형식입니다.
7. 정황에 일부만 있는 정보는 아는 부분을 쓰고 모르는 부분만 빈칸으로 합니다. 같은 내용을 두 번 쓰지 않습니다.
   예: 장소가 '편의점'뿐이면 '( 상호·주소 ) 편의점에서' (O), '( 사용 장소 )에서 편의점에서' (X)
8. 빈칸 뒤 조사는 붙여 씁니다: '( 물품 )을' (O), '( 물품 ) 을' (X)
9. [이미 입력된 사실]은 경찰관이 확인한 값이므로 [정황]보다 우선합니다. 둘이 다르면 입력된 사실을 쓰고 questions 에 차이를 알립니다.
10. '피의자 검거 여부'가 불상(미검거)이면 인적사항 문장은 '피의자는 성명 불상의 사람이다.'로 쓰고, 인상착의가 있으면 '(인상착의: …)'로 덧붙입니다.
11. 피해자가 여럿이면(예: 카드 주인과 가게 주인) 구성요건마다 맞는 피해자를 씁니다. 모르면 빈칸입니다.
출력(JSON): {"intro": "피의자 인적사항 문장", "items": [{"label": "가", "offense": "죄명", "law": "법률 조문", "text": "범죄사실 문단",
 "missing": ["빈칸으로 남긴 구성요건"]}], "notes": ["범죄사실에 넣지 않은 정황 사실"], "questions": ["경찰관에게 확인할 질문"]}"""
WRITING_RULES = '''
[문장 작성 원칙 — 진술을 그대로 옮기지 않습니다]
A. 정황·진술은 사실을 뽑아내는 재료입니다. 말투·순서·감탄·추측 표현('~했어', '~인 것 같은데', '그런데', '가지고')을 옮기지 말고,
   뽑아낸 사실을 범죄사실 문체로 다시 짜서 문맥이 자연스럽게 이어지게 씁니다. 사실을 더하거나 빼지 않는 한 어순·연결어·표현은 자유롭게 다듬어도 됩니다.
B. 상대 날짜('오늘', '어제', '그제', '지난주 월요일')는 [기준일]로 계산해 '2026. 12. 8. 14:00경' 처럼 씁니다. '이 시간', '아까'처럼 기준 시각을 알 수 없으면 날짜만 쓰고 시각은 빈칸입니다.
C. 진술자가 '모른다'고 한 사실은 빈칸 안에 불상이라고 적습니다. 예: '( 일시 불상 )경 ( 장소 불상 )에서', '( 상호·위치 불상 ) 편의점에서'.
   일부라도 아는 사실은 반드시 씁니다: '식당 앞'만 알면 '( 상호·위치 불상 ) 식당 앞에서' (O), '( 장소 불상 )에서' (X).
D. 피해자가 범행을 알게 된 경위(예: 카드 사용 문자를 받고 알았다), 진술자의 심정 등 구성요건이 아닌 사실은 범죄사실 문장에 넣지 않고 notes 에 적습니다.
E. 진술에 나온 말보다 구체적으로 바꾸지 않습니다. 말하지 않은 수량('1장', '1대')도 붙이지 않습니다. '카드'를 '신용카드'·'직불카드'로 바꾸지 말고 '피해자 명의의 카드'로 씁니다. 법률상 종류가 필요하면 '( 신용·직불카드 여부 )' 빈칸입니다.
F. 금액은 '2,000원', 횟수는 '2회'로 씁니다. '2천원'은 '2,000원', '50만원'은 '500,000원'입니다. 금액의 뜻은 유지합니다: 산 값이면 '구입가 500,000원 상당', 시가를 말했으면 '시가 …원 상당'.
G. 카드 부정사용 사기에서 속은 사람은 가맹점 업주·종업원입니다. '피해자로부터'가 아니라 '( 편의점 ) 업주(종업원)를 속여 … 교부받았다'처럼 씁니다.
예) 정황: 피해자가 "어제 어디서 잃어버렸는지 모르는데 카드를 분실했어. 누가 주워서 편의점에서 어제 오후 2시경에 2천원 물건을 샀어. 편의점은 어딘지 몰라. 카드 사용 문자가 와서 알았어"라고 진술 (기준일 2026. 12. 9.)
   가. 피의자는 ( 일시 불상 )경 ( 장소 불상 )에서 피해자가 분실한 피해자 명의의 카드를 습득하였으면 피해자에게 돌려주거나 경찰관서에 신고하는 등 필요한 절차를 밟지 아니하고 가져가 이를 횡령하였다.
   나. 피의자는 2026. 12. 8. 14:00경 ( 상호·위치 불상 ) 편의점에서 위 가.항과 같이 습득한 카드를 이용하여 ( 물품 ) 대금 2,000원을 결제하여 분실된 ( 신용·직불카드 여부 )를 사용하였다.
   notes: 피해자는 카드 사용 문자를 받고 분실 사실을 알게 되었다고 진술함
'''



def ref_dates(ref: str) -> tuple[str, list[str]]:
    """기준일(YYYY-MM-DD…) → 프롬프트 문구와, 근거 검사용 날짜 문자열(오늘·어제·그제)"""
    import datetime as _dt
    try:
        d = _dt.date.fromisoformat(str(ref)[:10])
    except ValueError:
        d = _dt.date.today()
    days = [d - _dt.timedelta(days=i) for i in range(3)]
    fmt = lambda x: f"{x.year}. {x.month}. {x.day}."  # noqa: E731
    line = f"[기준일] 오늘 {fmt(days[0])} / 어제 {fmt(days[1])} / 그제 {fmt(days[2])}"
    return line, [line]


def draft_facts(narrative: str, offenses: list[dict], facts: list[str], ref_date: str = "") -> dict:
    ref_line, ref_src = ref_dates(ref_date)
    sources = [narrative, *facts, *ref_src]
    if _cfg()["provider"] == "mock":
        res = {"intro": "피의자는 ( 피의자 성명·생년월일·주거 )이다.",
               "items": [{"label": "가나다라마바"[i], "offense": o.get("name", ""), "law": f"{o.get('law', '')} {o.get('article', '')}",
                          "text": f"피의자는 ( 범행 일시 )경 ( 범행 장소 )에서 {narrative.strip()} ( {o.get('name', '')}의 구성요건 )하였다.", "missing": ["범행 일시", "범행 장소"]}
                         for i, o in enumerate(offenses)],
               "questions": ["(시험 모드) 실제 AI 가 아닌 시험용 응답입니다."]}
    else:
        user = (ref_line + "\n\n[정황]\n" + narrative + "\n\n[죄명]\n" + "\n".join(f"- {o.get('name')} ({o.get('law', '')} {o.get('article', '')})" for o in offenses)
                + ("\n\n[이미 입력된 사실]\n" + "\n".join(f"- {f}" for f in facts) if facts else ""))
        res = chat_json(FACTS_SYSTEM + "\n" + WRITING_RULES + "\n" + LEGAL_GUIDE, user, timeout=90)
    items = []
    for it in res.get("items", [])[:6]:
        text = _fix_blanks(str(it.get("text", "")).strip(), it.get("missing", []))
        if not text:
            continue
        items.append({"label": str(it.get("label", "")).strip(" .") or "가", "offense": str(it.get("offense", "")), "law": str(it.get("law", "")),
                      "text": text, "missing": [str(m) for m in it.get("missing", [])][:10],
                      "warnings": [w for w in check_grounding(text, sources, _legal_words()) if w["kind"] in ("number", "word")]})
    intro = _fix_blanks(str(res.get("intro", "")).strip(), ["피의자 성명·생년월일·주거"])
    return {"intro": intro, "items": items, "notes": [str(q) for q in res.get("notes", [])][:6],
            "questions": [str(q) for q in res.get("questions", [])][:8], "model": _cfg()["model"]}


_BLANK_WORDS = re.compile(r"일시|시각|장소|성명|생년월일|주거|금액|물품|물건|가맹점|상호|횟수|방법|경위|불상|확인|내용|품명|수량")


def _fix_blanks(text: str, missing) -> str:
    """'(일시)' 처럼 붙여 쓴 빈칸을 앱 형식 '( 일시 )' 로. '(20세, 직업)' 같은 설명 괄호는 그대로 둔다."""
    miss = {str(m).strip() for m in (missing or [])}

    def fix(m):
        inner = m.group(1).strip()
        if not inner:
            return "(          )"
        if inner in miss or (_BLANK_WORDS.search(inner) and not re.search(r"\d", inner) and len(inner) <= 25):
            return f"( {inner} )"
        return m.group(0)
    text = re.sub(r"\(([^()]*)\)", fix, text)
    return re.sub(r"(\( [^()]* \)) (을|를|이|가|은|는|의|에게|에서|에|으로|로|과|와)(?![가-힣])", r"\1\2", text)


_LEGAL_WORDS: set | None = None


def _legal_words() -> set:
    """지시문·죄명표에 나오는 법률 문체 낱말 (구성요건 표현은 '지어낸 사실'로 보지 않는다)"""
    global _LEGAL_WORDS
    if _LEGAL_WORDS is None:
        _LEGAL_WORDS = set(_words(FACTS_SYSTEM + WRITING_RULES + LEGAL_GUIDE)) | {"불상", "명의", "가맹점", "업주", "종업원", "대금", "결제", "결제하여", "이용하여", "분실된", "습득하였으면", "항과", "같이", "가항", "나항", "가져가", "가지고", "아니하고", "교부", "교부받았", "행세", "속은", "속여", "기망", "로부터", "으로부터", "위와", "항과"}
    return _LEGAL_WORDS


# ---------------------------------------------------------------- 진술 다듬기
STATEMENT_SYSTEM = """당신은 한국 경찰 수사서류의 '진술 요지'를 다듬는 보조자입니다. 진술자가 말한 [원문]을 서류에 넣을 자연스러운 진술 문장으로 정리합니다.
규칙:
1. 진술자가 말한 내용과 관점을 그대로 전달합니다. 진술자는 1인칭으로 두되 '나', '내'는 '저', '제'로 씁니다. 다른 사람의 말로 바꾸거나 경찰관의 판단을 넣지 않습니다.
2. 말한 사실을 더하거나 빼지 않습니다. 추측은 추측으로('~인 것 같다'), 모른다고 한 것은 '모른다'로 남깁니다.
3. 구어(했어, 가지고, 그런데, 막, 좀)와 반복을 정리하고, 문장이 자연스럽게 이어지도록 어순과 연결어를 다듬어도 됩니다.
   예) '어제 이 시간에 어디서 분실했는지 모르겠는데 카드를 분실했어 그런데 그 카드를 누군가 습득해 가지고 편의점에서 어제 오후 2시경에 2천원 물건을 샀어'
    → '어제 어디에서 잃어버렸는지는 모르지만 카드를 분실하였는데, 누군가 그 카드를 습득하여 어제 14:00경 편의점에서 2,000원짜리 물건을 샀습니다.'
4. 문체는 [문체] 지시를 반드시 따릅니다. '요지'이면 모든 문장을 '~하였다', '~이다', '~모른다'로 끝내고, '존대'이면 '~하였습니다'로 끝냅니다.
5. 상대 날짜('어제', '그제')는 그대로 두되 [기준일]로 계산한 날짜를 괄호로 붙입니다: '어제(2026. 12. 8.)'. '이 시간', '아까'처럼 기준을 알 수 없는 시각은 원문 그대로 둡니다.
6. 숫자는 '2,000원', '14:00경', '2회'로 씁니다. 음성 인식 오타가 분명하면 고치고(예: 마드 사용 문자 → 카드 사용 문자) changes 에 적습니다.
7. 진술 내용 중 확인이 필요한 점은 questions 에 씁니다.
출력(JSON): {"text": "다듬은 진술", "changes": ["바꾼 점"], "questions": ["확인할 점"]}"""

_ROLE_KO = {"statement:victim": "피해자", "statement:witness": "목격자", "statement:suspect": "피의자", "statement:reporter": "신고자"}


def tidy_statement(text: str, role: str = "", ref_date: str = "", style: str = "요지") -> dict:
    ref_line, ref_src = ref_dates(ref_date)
    if _cfg()["provider"] == "mock":
        res = {"text": text.replace("했어", "하였다").replace("가지고", ""), "changes": ["(시험 모드) 말끝만 정리"], "questions": []}
    else:
        who = _ROLE_KO.get(role, role or "진술자")
        user = (f"{ref_line}\n[진술자] {who}\n[문체] {'~하였다 (진술 요지)' if style == '요지' else '~하였습니다 (진술 존대)'}\n\n[원문]\n{text}")
        res = chat_json(STATEMENT_SYSTEM, user)
    out = str(res.get("text", "")).strip().strip("'\"‘’“”")
    return {"text": out, "changes": [str(x) for x in res.get("changes", [])][:8], "questions": [str(x) for x in res.get("questions", [])][:6],
            "warnings": _stmt_warnings(out, text, ref_src) if out else [],
            "model": _cfg()["model"]}


_STMT_FUNC = ("저는", "제가", "저도", "것", "짜리", "조금", "모두", "어디", "습니", "입니", "납니", "하였", "되었", "였습", "그것", "때문", "상태", "그리고", "그러나", "하지만")


def _stmt_warnings(out: str, src: str, ref_src: list[str]) -> list[dict]:
    """진술 다듬기는 말을 바꾸는 일이므로, 새 숫자와 원문에 없는 새 낱말(첫 두 글자 기준)만 알린다."""
    whole = src + " " + " ".join(ref_src)
    ws = []
    for w in check_grounding(out, [src, *ref_src], _legal_words()):
        if w["kind"] == "number":
            ws.append(w)
        elif w["kind"] == "word":
            t = w["text"]
            if t[:2] in whole or any(t.startswith(f) or t.endswith(f) for f in _STMT_FUNC):
                continue
            ws.append(w)
    return ws
