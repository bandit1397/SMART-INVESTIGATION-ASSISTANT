// 1단계 인수 테스트: scenarios/*.json 의 expected 와 규칙 엔진 결과를 비교한다.
// 사용: node tools/run_scenarios.mjs [--render] [S02]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, evaluate, render, toPlainText } from '../web/engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (p) => JSON.parse(fs.readFileSync(path.join(root, 'schema', p), 'utf8'));
const schema = await loadSchema(readJson);
const args = process.argv.slice(2);
const showRender = args.includes('--render');
const only = args.find((a) => !a.startsWith('--'));

const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
let failed = 0;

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
console.log(failed ? `\n${failed}건 실패` : '\n모든 시나리오 통과');
process.exit(failed ? 1 : 0);
