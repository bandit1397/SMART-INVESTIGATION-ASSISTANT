// 1단계 인수 테스트: scenarios/*.json 의 expected 와 규칙 엔진 결과를 비교한다.
// 사용: node tools/run_scenarios.mjs [--render] [S02]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, evaluate, render, toPlainText, blanksOf } from '../web/engine.js';
import { classifyNarrative, classifyAnswer, guessOffenses } from '../web/classify.js';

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
  for (const [doc, r] of Object.entries(drafts)) {
    const raw = r.sections.map((x) => x.text).join(' ');
    const t = toPlainText(r);
    // 완성 문장 검사: 빈칸이 있어도 문장이 깨지지 않아야 한다
    const bad = [
      [/이\(가\)|을\(를\)|은\(는\)|와\(과\)/, '조사가 (가)·(를) 꼴로 남음'],
      [/[⟪⟫⟦⟧]/, '내부 표시가 남음'],
      [/\[미확인/, '[미확인] 표시가 남음'],
      [/\.\s*\./, '마침표 중복'],
      [/\S {2,}\S/, '공백 중복'],
      [/피해자 피해자|피의자 피의자/, '낱말 중복'],
      [/\(\s*\)/, '이름 없는 빈칸'],
      [/(?:으로|에서|에게|하여)\.(?:\s|$)/, '끝나지 않은 문장'],
    ];
    for (const [re, why] of bad) if (re.test(t)) errs.push(`render.${doc}: ${why} — …${(t.match(new RegExp(`.{0,25}${re.source}.{0,15}`)) || [''])[0]}…`);
    if (allMissingEmpty && blanksOf(raw).length) errs.push(`render.${doc}: 필수항목이 모두 채워졌는데 빈칸 ${blanksOf(raw).map((b) => b.label).join(', ')}`);
    for (const want of sc.expected.render_contains?.[doc] || []) if (!t.includes(want)) errs.push(`render.${doc}: 문장 없음 "${want}"`);
    const emptyStyle = toPlainText(r, 'empty');
    if (/[⟪⟫⟦⟧]|\( [^ 확]/.test(emptyStyle.replace(/\(\s*확인 필요[^)]*\)/g, ''))) errs.push(`render.${doc}: 빈 괄호 모양 변환 실패`);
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
// 추가 말하기 + 죄명 추정 (scenarios/narratives_extra.json)
{
  const X = JSON.parse(fs.readFileSync(path.join(root, 'scenarios', 'narratives_extra.json'), 'utf8'));
  let bad = 0;
  for (const t of X.cases) {
    const cands = classifyNarrative(t.text, { now: new Date(t.now) });
    const errs = [];
    for (const [sid, want] of Object.entries(t.has || {})) if (!cands.some((x) => x.id === sid && JSON.stringify(x.value) === JSON.stringify(want))) errs.push(`${sid}: 기대 ${JSON.stringify(want)} / 후보 ${JSON.stringify(cands.filter((x) => x.id === sid).map((x) => x.value))}`);
    for (const sid of t.absent || []) if (cands.some((x) => x.id === sid)) errs.push(`${sid} 가 나오면 안 됨`);
    const g = guessOffenses(t.text).map((o) => o.id || o.name);
    for (const o of t.offenses || []) if (!g.includes(o)) errs.push(`죄명 추정: 기대 ${o} / 결과 ${g.join(',')}`);
    if (errs.length) { bad++; console.log(`FAIL  말하기 "${t.text.slice(0, 30)}…"`); errs.forEach((e) => console.log(`      ✗ ${e}`)); }
  }
  console.log(`${bad ? 'FAIL' : 'PASS'}  추가 말하기·죄명 추정 ${X.cases.length - bad}/${X.cases.length}`);
  if (bad) failed++;
}
// 사건발생보고(미검거): 피의자·체포 항목을 묻지 않고, 성명불상자로 쓴다
{
  const errs = [];
  const c = { documents: ['incident_report'], offenses: ['assault'], slots: {
    'case.suspect_status': { value: '불상(미검거)', source: 'observed' },
    'offense.occurred_at': { value: '2026-12-09T23:10', source: 'statement:victim' },
    'offense.place': { value: '가상시 가상구 가상로 5 앞 인도', source: 'statement:victim' },
    'victim.name': { value: '홍가명(31세)', source: 'document' },
    'offense.method': { value: '주먹으로 피해자의 얼굴을 1회 때려', source: 'statement:victim' },
  } };
  const res = evaluate(schema, c);
  const asked = res.queue.flatMap((q) => q.slots);
  for (const bad of ['suspect.name', 'arrest.arrested_at', 'rights.items', 'statements.suspect', 'statements.suspect_favorable']) if (asked.includes(bad)) errs.push(`미검거인데 ${bad} 를 물음`);
  if (res.fired.block.some((r) => r.id === 'C03_FAVORABLE_MISSING')) errs.push('미검거인데 유리한 정황 누락 차단');
  if (!res.fired.warn.some((r) => r.id === 'I01_NO_SUSPECT_LEAD')) errs.push('피의자 단서 없음 경고가 없음');
  for (const need of ['victim.injury', 'post.other_actions']) if (!asked.includes(need)) errs.push(`${need} 를 묻지 않음`);
  const t = toPlainText(render(schema, c).incident_report);
  {
    const c2 = { documents: ['crime_facts'], offenses: ['injury'], slots: { ...c.slots, 'victim.injury': { value: '입술이 찢어졌다', source: 'observed' } } };
    const t2 = toPlainText(render(schema, c2).crime_facts);
    if (!t2.includes('입술이 찢어지는 상해를 가하였다')) errs.push(`상해 표현 다듬기 실패: ${t2.split('\n').pop()}`);
  }
  for (const want of ['피의자는 성명 불상의 사람이다.', '피의자는 2026. 12. 9. 23:10경 가상시 가상구 가상로 5 앞 인도에서', '[1. 사건 개요]', '( 피해 내용 )']) if (!t.includes(want)) errs.push(`보고서에 "${want}" 없음`);
  if (/[⟪⟫⟦⟧]|이\(가\)|\[미확인/.test(t)) errs.push('보고서 문장 깨짐');
  console.log(`${errs.length ? 'FAIL' : 'PASS'}  사건발생보고(미검거)`);
  errs.forEach((e) => console.log(`      ✗ ${e}`));
  if (errs.length) failed++;
  if (showRender) console.log(`\n----- 사건발생보고 -----\n${t}\n`);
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
