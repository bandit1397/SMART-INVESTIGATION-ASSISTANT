# 스키마 명세 (SCHEMA) — v0.1

1단계 **규칙 엔진**은 이 문서의 규칙대로 `schema/` 의 JSON을 해석한다.
서류 항목이나 죄명을 추가할 때는 코드를 고치지 않고 JSON만 수정한다 (NFR-06).

```
schema/
├─ case_model.json          사건 슬롯 정의 (모든 서류가 공유)
├─ documents/               서류별 필수항목·역질문·출력 틀
│   ├─ crime_facts.json       범죄사실
│   ├─ arrest_report.json     현행범인체포서
│   └─ dispatch_report.json   수사보고(출동 및 현장 조치)
├─ offenses/                죄명별 구성요건·법정형·플래그·범죄사실 문장 틀
│   ├─ assault.json  injury.json  obstruction.json
│   └─ property_damage.json  trespass.json  minor_drunken_disorder.json
└─ rules/                   검증 규칙
    ├─ common.json            모든 서류 공통
    └─ arrest.json            현행범 체포 전용
scenarios/                  가상 사건 시나리오 (1단계 인수 테스트 데이터)
```

---

## 1. 슬롯 값 형식

```jsonc
// 단일 값
"offense.place": { "value": "가상로 20 가상편의점 내", "source": "observed" }

// 목록형(list:*) — 항목마다 근거 태그를 붙인다
"scene.observations": [
  { "value": "피의자에게서 술 냄새", "source": "observed" },
  { "value": "서랍이 열려 있었다고 말함", "source": "statement:victim" }
]

// 선택형 목록(list:enum) — 값 배열 + 근거 1개
"rights.items": { "value": ["범죄사실 요지", "체포 이유"], "source": "observed" }
```

**근거 태그(source)**: `observed` · `statement:victim` · `statement:witness` · `statement:suspect` · `statement:reporter` · `document` · `unconfirmed`

**"채워짐(filled)" 판정**: 값이 있고, 빈 문자열이나 빈 배열이 아니며, 근거가 `unconfirmed` 가 아니고, 빈칸 표시 `____` 가 남아 있지 않은 경우.

## 2. 서류 항목(item)

| 필드 | 의미 |
|---|---|
| `id` | 서류 내 고유 ID (시나리오 `expected.missing` 에서 참조) |
| `slots` | 이 항목을 이루는 슬롯 목록 |
| `match` | `"all"`(기본): 모든 슬롯이 채워져야 충족 / `"any"`: 하나만 채워져도 충족 |
| `required` | `true` / `false` / **조건식** (조건이 참일 때만 필수) |
| `priority` | 역질문 순서 (1이 가장 먼저). 같으면 스키마에 적힌 순서 |
| `question` | 누락 시 역질문 문장 |
| `quick_answers` | 빠른 답변 버튼 (선택 후 수정 가능) |
| `observed_only` | `true` 이면 근거가 `observed` 인 값만 허용 (규칙 C02) |

**섹션 특수 필드**
- `include_document: "crime_facts"`: 해당 서류의 항목을 모두 포함한다. 하나라도 누락되면 섹션 ID(예: `facts`)를 누락으로 보고한다.
- `include_offense_elements: true`: 선택한 죄명의 `elements` 를 필수항목(ID `el:<죄명>.<요소>`)으로 추가한다 (`required: false` 로 적힌 요소는 제외). 비어 있는 슬롯이 모두 이미 누락으로 보고된 기본 항목에 들어 있으면 중복 보고하지 않는다.

**빠른 답변(quick_answers) 형식**
- `"문자열"`: 선택형 슬롯이면 바로 저장, 글자형 슬롯이면 입력칸에 채워 넣고 경찰관이 고친 뒤 저장
- `{"label", "set": {슬롯: 값}}`: 바로 저장. 값 `"$now"` = 현재 시각, `"$slot:x"` = 다른 슬롯 값 복사
- `{"label", "fill": 슬롯, "text": "..."}`: 해당 슬롯 입력칸에 문장 틀을 채운다. `____` 빈칸을 채우기 전에는 미충족

## 2-1. 되묻기 순서와 종류

**순서 기준** `schema/flow.json`: 사건 진행 순서(1. 신고·출동 → 2. 현장 상황 → 3. 관계인 진술 → 4. 범죄사실 → 5. 체포 → 6. 체포 필요성 → 7. 권리 고지 → 8. 조치)대로 슬롯을 나열한다. 질문은 자기 슬롯 중 가장 앞선 슬롯의 위치로 정렬되고, 같으면 `priority`, 그다음 스키마 순서를 따른다.

**되묻기 대기열** (엔진 `evaluate().queue`)

| 순서 | 종류 | 내용 | 건너뛰기 |
|---|---|---|---|
| 1 | `block` 확정 차단 | 차단 규칙 중 `ask` 가 있는 것 | 이번 사용 중에만 (다시 열면 또 물음) |
| 2 | `required` 필수 | 빠진 필수 항목 (사건 진행 순서) | 이번 사용 중에만 |
| 3 | `warn` 검토 필요 | 경고 규칙 중 `ask` 가 있는 것 | "이대로 유지(검토 완료)" → 사건에 저장 |
| 4 | `optional` 보완 | `required: false` 항목 중 비어 있는 것 (동기, 관찰, 증거, 통지 등) | "없음·건너뛰기" → 사건에 저장 |

규칙 질문의 슬롯이 아직 답하지 않은 필수 질문과 겹치면, 필수 질문에 먼저 답한 뒤 다시 검사한다(중복 질문 방지).

**규칙의 `ask`**: `{"title", "question", "slots": [...] | "$unconfirmed", "quick_answers"}`. `$unconfirmed` 는 근거가 '미확인'인 슬롯을 모두 보여 준다.

## 3. 조건식 DSL

규칙의 `when` 과 항목의 `required` 에 쓴다. **비교 대상 슬롯 중 하나라도 비어 있으면 비교 연산은 거짓**이다.

| 연산 | 형식 | 참이 되는 경우 |
|---|---|---|
| `filled` | `{"filled": "slot"}` | 슬롯이 채워짐 |
| `empty` | `{"empty": "slot"}` | 슬롯이 비어 있음 (unconfirmed 포함) |
| `eq` | `{"eq": ["slot", 값]}` | 값이 같음 |
| `in` | `{"in": ["slot", [값...]]}` | 값이 목록에 있음 |
| `before` | `{"before": ["a", "b"]}` | 일시 a 가 b 보다 이름 |
| `minutes_between_gt` | `{"minutes_between_gt": ["a", "b", n]}` | b − a > n 분 |
| `list_missing` | `{"list_missing": ["slot", [필수값...]]}` | 필수값 중 빠진 것이 있음 (슬롯이 비어 있어도 참) |
| `only_boilerplate` | `{"only_boilerplate": ["slot", ...]}` | 슬롯들에 항목이 1개 이상 있고, **모두** `params.boilerplate_patterns` 정규식에 맞음 |
| `source_not` | `{"source_not": ["slot", "tag"]}` | 목록 중 근거가 tag 가 아닌 항목이 있음 |
| `any_source_in_document` | `{"any_source_in_document": "tag"}` | 해당 서류에 쓰인 슬롯 중 근거가 tag 인 것이 있음 |
| `offense_has` | `{"offense_has": "id"}` | 선택한 죄명에 id 가 있음 |
| `offense_flag` | `{"offense_flag": "flag"}` | 선택한 죄명 중 **하나라도** flag 가 true |
| `offense_all_flag` | `{"offense_all_flag": "flag"}` | 선택한 죄명이 **모두** flag 가 true (예: 경미사건만 있는 경우) |
| `all` / `any` / `not` | `{"all": [...]}` | 논리 결합 |
| `unless` | 규칙의 `when` 안에 함께 쓰는 예외 조건 | unless 가 참이면 발동하지 않음 |

## 4. 규칙 등급

| severity | 의미 | 확정 |
|---|---|---|
| `block` | 법적 요건 결여 또는 기재 원칙 위반 | **불가** |
| `warn` | 검토가 필요한 사정 | 경찰관 확인 후 가능 |
| `info` | 기한·절차 안내 | 가능 |

## 5. 출력 틀

- `{slot.id}` 는 슬롯 값으로 치환한다.
- **필수 슬롯이 비어 있으면** `[미확인: 라벨]` 로 표시한다 → 규칙 C01 때문에 확정되지 않는다.
- **선택 슬롯이 비어 있으면** 그 구(句)를 생략한다 (예: 동기 불명이면 동기 부분을 쓰지 않음).
- 목록형 슬롯은 `, ` 로 연결한다.
- 2단계 LLM 다듬기는 이 템플릿 결과를 입력으로 받고, **슬롯에 없는 사실을 추가하면 결과를 버린다**.

## 6. 시나리오 형식 (`scenarios/*.json`)

| 필드 | 의미 |
|---|---|
| `narrative` | 현장 경찰관의 구어체 진술 (2·3단계 분류 테스트용) |
| `slots` | 진술에서 추출되어야 할 정답 슬롯 |
| `expected.missing` | 서류별 누락 항목 ID |
| `expected.block / warn / info` | 발동해야 하는 규칙 ID (빠짐도 넘침도 없이 정확히 일치) |

| ID | 사례 | 확인 대상 |
|---|---|---|
| S01 | 주점 폭행, 첫 진술만 입력 | 역질문 목록, 반의사불벌 경고 |
| S02 | 편의점 업무방해, 모든 항목 입력 | 정상 생성 (기준 사례) |
| S03 | 식당 음주소란(경범), 주거 일정 | 제214조 체포 차단 |
| S04 | 노상 상해, 쌍방폭행 주장 | 유리한 진술 누락 차단, 상투 문구, 시간 경과 |
| S05 | 주거침입, 이웃 주민이 체포 | 인도 일시 누락, 관찰란 진술 혼입, 신원확인 |

> 모든 시나리오는 가상이다. 인명은 '○가명', 주소는 '가상시 가상구'를 쓴다.

## 7. 규칙 기반 분류기 (`web/classify.js`)

AI 없이 휴대폰에서 동작한다. 출력은 **후보**이며 저장은 경찰관이 확인한 뒤에만 한다.

| 함수 | 용도 |
|---|---|
| `classifyNarrative(text, {now, anchor})` | 한 번에 말하기 → 후보 목록 `{id, value, source, sentence, confidence: 'high'|'check', why, conflict}` |
| `classifyAnswer(text, slotIds, {now, anchor, slotDefs, known})` | 질문 답변 → `{primary: 질문한 칸 후보, others: 다른 칸 후보}`. 지금 묻는 칸이 우선 |

- **시각 해석**: '오전·새벽·밤·어젯밤' 등을 반영합니다. 앞 사건 시각(anchor) 뒤로 가장 가까운 시각을 고르고, 애매하면 `check` 로 둡니다. 'N분'만 말하면 앞 시각과 같은 시(時)로 보고, 'N분 뒤'는 앞 시각에 더합니다.
- **시각의 항목 배정**: 시각 뒤에 가장 먼저 나오는 핵심어(지령·도착·체포·고지·신고)로 정합니다. 범행 행위어는 다른 핵심어가 없을 때만 씁니다.
- **문장 분할**: 음성 인식 결과에는 마침표가 없으므로 '~했어', '~었고' 같은 어미에서도 자릅니다.
- **시험**: `scenarios/*.json` 의 `expected.classify`(말한 내용, 실제 음성 인식 결과 `narrative_asr`)와 `scenarios/answers.json`(질문별 답변 10건)으로 검증합니다.

## 8. 초안 문장 만들기 (빈칸이 있어도 완성된 문장)

- 문장은 **입력된 사실로만** 만든다. 빈 곳은 `( 항목 )` 빈칸으로 남기고 앞뒤 조사·어미를 맞춘다.
- 템플릿 표기
  - `{칸}`, `{칸:빈칸 이름}`: 값, 또는 빈칸
  - `{칸|을}`, `{|이라고}`: 앞 글자 받침에 맞춘 조사 (을/를, 이/가, 은/는, 와/과, 으로/로, 이다/다, 이었다/였다, 이라고/라고, 이라는/라는)
  - `{칸!sent}`: 완결 문장으로 맞춤 ('~함' → '~하였다', '있음' → '있었다', '목격' → '목격하였다')
- 문장 조각 객체 `{ text, empty, cases, need }`
  - `empty`: 칸이 모두 비었을 때 쓰는 문장. **확인되지 않은 행위(권리 고지 등)는 '~하였다'로 쓰지 않고** 통째로 빈칸으로 둔다.
  - `cases`: 값에 따라 문장을 바꾼다 (`{slot, re}` 또는 `{empty:[칸…]}`). 예: '저항 없음' → '저항하지 않았다', 사인 체포 → 인도 문장.
  - `need`: 선택 칸이 비면 조각을 뺀다.
- 내부 표시 `⟦칸¦이름⟧`(빈칸), `⟪조사⟫`는 `finalize(text, 'label' | 'empty')`에서 `( 이름 )` 또는 `(          )`로 바뀐다.
- 시험: 모든 시나리오 초안에서 `이(가)`·`[미확인`·마침표 중복·낱말 중복·끝나지 않은 문장이 없는지, S01·S05는 기대 문장이 있는지 확인한다.

## 9. 사건발생보고(미검거)와 조건부 필수

- `documents/incident_report.json`, `rules/incident.json`(I01 피의자 단서 없음, I02 검거된 사건 안내, I03 수사 계획).
- 항목의 `required`는 조건식이 될 수 있다. 예: 범죄사실 `who`는 `{"not": {"in": ["case.suspect_status", ["불상(미검거)"]]}}`.
- 선택 항목의 `optional_when`이 거짓이면 보완 질문에서도 빠진다 (미검거 사건에서 피의자 성명을 묻지 않음).
- 문서 `output.include_crime_facts: true`이면 보고서 맨 앞에 범죄사실 요지를 넣는다.
- 슬롯 값의 `auto: true`는 정황에서 자동 입력한 값이다. 정황을 다시 분석하면 이것만 지우고 다시 채운다.
