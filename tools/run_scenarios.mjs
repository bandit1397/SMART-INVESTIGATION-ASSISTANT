// 1단계 인수 테스트: scenarios/*.json 의 expected 와 규칙 엔진 결과를 비교한다.
// 사용: node tools/run_scenarios.mjs [--render] [S02]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, evaluate, render, toPlainText } from '../web/engine.js';
import { classifyNarrative, classifyAnswer } from '../web/classify.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (p) => JSON.parse(fs.readFileSync(path.join(root, 'schema', p), 'utf8'));
const schema = await loadSchema(readJson);
const args = process.argv.slice(2);
const showRender = args.includes('--render');
const only = args.find((a) => !a.startsWith('--'));

const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
let failed = 0;
let classified = 0;

for (const name of schema.index.scenarios) {
  const sc = JSON.parse(fs.readFileSync(path.join(root, 'scenarios', `${name}.json`), 'utf8'));
  if (only && sc.id !== only) continue;
  const c = { documents: sc.documents, offenses: sc.offenses, slots: sc.slots };
  const res = evaluate(schema, c);
  const errs = [];
  for (const [doc, exp] of Object.entries(sc.expected.missing)) {
    const got = res.missing[doc] || [];
    if (!sameSet(got, exp)) errs.push(`missing.${doc}: 기대 [${exp}] / 결과 [${got}]`);
  }
  for (const sev of ['block', 'warn', 'info']) {
    const got = res.fired[sev].map((r) => r.id);
    const exp = sc.expected[sev] || [];
    if (!sameSet(got, exp)) errs.push(`${sev}: 기대 [${exp}] / 결과 [${got}]`);
  }
  if (sc.expected.first_questions) {
    const got = res.questions.slice(0, sc.expected.first_questions.length).map((q) => q.question);
    if (got.join('\n') !== sc.expected.first_questions.join('\n')) errs.push(`first_questions:\n  기대 ${JSON.stringify(sc.expected.first_questions)}\n  결과 ${JSON.stringify(got)}`);
  }
  if (sc.expected.rule_questions) {
    const got = res.queue.filter((q) => q.kind === 'block' || q.kind === 'warn').map((q) => q.key);
    if (!sameSet(got, sc.expected.rule_questions)) errs.push(`rule_questions: 기대 [${sc.expected.rule_questions}] / 결과 [${got}]`);
  }
  if (sc.expected.queue_first && res.queue[0]?.key !== sc.expected.queue_first) errs.push(`queue_first: 기대 ${sc.expected.queue_first} / 결과 ${res.queue[0]?.key}`);
  // 규칙 분류기: 말한 내용(narrative)·음성 인식 결과(narrative_asr) → 필수 후보 포함, 금지 후보 없음
  if (sc.expected.classify) {
    const ex = sc.expected.classify;
    for (const [label, text] of [['narrative', sc.narrative], ['narrative_asr', sc.narrative_asr]]) {
      if (!text) continue;
      const cands = classifyNarrative(text, { now: new Date(ex.now) });
      for (const [sid, want] of Object.entries(ex.has)) {
        const ok = cands.some((x) => x.id === sid && (typeof want === 'string' && want.startsWith('~') ? String(x.value).includes(want.slice(1)) : JSON.stringify(x.value) === JSON.stringify(want)));
        if (!ok) errs.push(`classify(${label}).${sid}: 기대 ${JSON.stringify(want)} / 후보 ${JSON.stringify(cands.filter((x) => x.id === sid).map((x) => x.value))}`);
      }
      for (const sid of ex.absent || []) if (cands.some((x) => x.id === sid)) errs.push(`classify(${label}).${sid}: 나오면 안 되는 후보 ${JSON.stringify(cands.filter((x) => x.id === sid).map((x) => x.value))}`);
      classified += cands.filter((x) => x.id !== '_note').length;
    }
  }
  const drafts = render(schema, c);
  const allMissingEmpty = Object.values(sc.expected.missing).every((l) => l.length === 0);
  if (allMissingEmpty) {
    for (const [doc, r] of Object.entries(drafts)) {
      const t = toPlainText(r);
      if (t.includes('[미확인')) errs.push(`render.${doc}: 필수항목이 모두 채워졌는데 [미확인] 표시가 있음`);
    }
  }
  const ok = errs.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${sc.id}  ${sc.title}`);
  console.log(`      필수 ${res.questions.length} · 검토 ${res.queue.filter((q) => q.kind === 'block' || q.kind === 'warn').length} · 보완 ${res.optional.length} · 차단 ${res.fired.block.length} · 경고 ${res.fired.warn.length} · 안내 ${res.fired.info.length} · 확정가능 ${res.canFinalize ? '예' : '아니오'}`);
  errs.forEach((e) => console.log(`      ✗ ${e}`));
  if (showRender) {
    for (const [doc, r] of Object.entries(drafts)) console.log(`\n----- ${r.title} -----\n${toPlainText(r)}\n`);
  }
}
// 질문별 답변 분류 (scenarios/answers.json)
{
  const A = JSON.parse(fs.readFileSync(path.join(root, 'scenarios', 'answers.json'), 'utf8'));
  const match = (v, want) => (typeof want === 'string' && want.startsWith('~') ? String(v).includes(want.slice(1)) : JSON.stringify(v) === JSON.stringify(want));
  let bad = 0;
  for (const t of A.cases) {
    const r = classifyAnswer(t.text, t.slots, { now: new Date(A.now), anchor: new Date(A.anchor), slotDefs: schema.slotDefs, known: A.known });
    const errs = [];
    for (const [sid, want] of Object.entries(t.primary || {})) if (!r.primary.some((p) => p.id === sid && match(p.value, want))) errs.push(`${sid}: 기대 ${JSON.stringify(want)} / 결과 ${JSON.stringify(r.primary.filter((p) => p.id === sid).map((p) => p.value))}`);
    for (const [sid, want] of Object.entries(t.others || {})) if (!r.others.some((p) => p.id === sid && match(p.value, want))) errs.push(`다른 항목 ${sid}: 기대 ${JSON.stringify(want)}`);
    for (const sid of t.no_others || []) if (r.others.some((p) => p.id === sid)) errs.push(`다른 항목 ${sid} 가 나오면 안 됨`);
    if (errs.length) { bad++; console.log(`FAIL  답변 "${t.text}"`); errs.forEach((e) => console.log(`      ✗ ${e}`)); }
  }
  console.log(`${bad ? 'FAIL' : 'PASS'}  질문별 답변 분류 ${A.cases.length - bad}/${A.cases.length}`);
  if (bad) failed++;
}
console.log(`\n규칙 분류 후보 ${classified}개 검사`);
console.log(failed ? `${failed}건 실패` : '모든 시나리오 통과');
process.exit(failed ? 1 : 0);
