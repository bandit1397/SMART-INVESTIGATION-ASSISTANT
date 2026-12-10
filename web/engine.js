// SIS 규칙 엔진 v0.1 — DOM 없음. 브라우저(PWA)와 Node(테스트)에서 공용으로 쓴다.
// 명세: docs/SCHEMA.md

export const RIGHTS_ALL = ['범죄사실 요지', '체포 이유', '변호인 선임권', '변명 기회', '진술거부권'];
export const PLACEHOLDER = '____';

export const SOURCE_LABELS = {
  'observed': '관찰',
  'statement:victim': '피해자 진술',
  'statement:witness': '목격자 진술',
  'statement:suspect': '피의자 진술',
  'statement:reporter': '신고자 진술',
  'document': '자료',
  'unconfirmed': '미확인',
};

// ---------- 스키마 로딩 ----------
export async function loadSchema(readJson) {
  const index = await readJson('index.json');
  const caseModel = await readJson(index.case_model);
  const documents = {}, offenses = {}, rules = {};
  for (const id of index.documents) documents[id] = await readJson(`documents/${id}.json`);
  for (const id of index.offenses) offenses[id] = await readJson(`offenses/${id}.json`);
  for (const id of index.rules) rules[id] = await readJson(`rules/${id}.json`);
  const slotDefs = {};
  for (const g of caseModel.groups) for (const s of g.slots) slotDefs[s.id] = { ...s, group: g.id, groupLabel: g.label };
  // 사건 진행 순서 (질문 정렬 기준)
  const flow = index.flow ? await readJson(index.flow) : { stages: [] };
  const slotOrder = {}, slotStage = {};
  let n = 0;
  for (const st of flow.stages) for (const sid of st.slots) { slotOrder[sid] = n++; slotStage[sid] = st.label; }
  return { index, caseModel, documents, offenses, rules, slotDefs, flow, slotOrder, slotStage };
}

// ---------- 슬롯 값 ----------
const isBlank = (v) => v == null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
const hasPlaceholder = (v) => typeof v === 'string' && v.includes(PLACEHOLDER);

/** 슬롯의 모든 항목(미확인 포함, 빈 값 제외) */
export function rawEntries(slotVal) {
  if (slotVal == null) return [];
  const list = Array.isArray(slotVal) ? slotVal : [slotVal];
  return list.filter((e) => e && typeof e === 'object' && !isBlank(e.value));
}

/** '채워진' 항목: 값 있음, 근거가 미확인 아님, 빈칸(____) 없음 */
export function entries(slotVal) {
  return rawEntries(slotVal).filter((e) => e.source !== 'unconfirmed' && !hasPlaceholder(e.value));
}

export const isFilled = (c, id) => entries(c.slots[id]).length > 0;

export function valueOf(c, id) {
  const v = c.slots[id];
  if (Array.isArray(v)) return entries(v).map((e) => e.value);
  const e = entries(v)[0];
  return e ? e.value : undefined;
}

const toTime = (s) => new Date(s).getTime();

// ---------- 컨텍스트 ----------
export function makeCtx(schema, c) {
  // 등록되지 않은 죄명(정황으로 찾은 죄명)은 사건 안의 customOffenses 에 저장된다
  return { schema, c, offenses: (c.offenses || []).map((id) => schema.offenses[id] || c.customOffenses?.[id]).filter(Boolean) };
}

// ---------- 조건식 ----------
export function evalCond(cond, ctx, params = {}) {
  if (cond === true || cond === false) return cond;
  if (cond == null) return false;
  const { c } = ctx;
  if (Object.prototype.hasOwnProperty.call(cond, 'unless')) {
    const { unless, ...rest } = cond;
    return evalCond(rest, ctx, params) && !evalCond(unless, ctx, params);
  }
  const keys = Object.keys(cond);
  if (keys.length !== 1) throw new Error(`조건식은 연산자 1개여야 합니다: ${JSON.stringify(cond)}`);
  const op = keys[0];
  const a = cond[op];
  const filled = (id) => isFilled(c, id);
  switch (op) {
    case 'all': return a.every((x) => evalCond(x, ctx, params));
    case 'any': return a.some((x) => evalCond(x, ctx, params));
    case 'not': return !evalCond(a, ctx, params);
    case 'filled': return filled(a);
    case 'empty': return !filled(a);
    case 'eq': return filled(a[0]) && valueOf(c, a[0]) === a[1];
    case 'in': return filled(a[0]) && a[1].includes(valueOf(c, a[0]));
    case 'before': return filled(a[0]) && filled(a[1]) && toTime(valueOf(c, a[0])) < toTime(valueOf(c, a[1]));
    case 'minutes_between_gt':
      return filled(a[0]) && filled(a[1]) && (toTime(valueOf(c, a[1])) - toTime(valueOf(c, a[0]))) / 60000 > a[2];
    case 'list_missing': {
      const v = filled(a[0]) ? valueOf(c, a[0]) : [];
      const arr = Array.isArray(v) ? v : [v];
      return a[1].some((x) => !arr.includes(x));
    }
    case 'only_boilerplate': {
      const pats = (params.boilerplate_patterns || []).map((p) => new RegExp(p));
      const vals = a.flatMap((id) => entries(c.slots[id]).map((e) => String(e.value).trim()));
      return vals.length > 0 && vals.every((v) => pats.some((p) => p.test(v)));
    }
    case 'source_not': return entries(c.slots[a[0]]).some((e) => e.source !== a[1]);
    case 'any_source_in_document':
      return documentSlots(ctx).some((id) => rawEntries(c.slots[id]).some((e) => e.source === a));
    case 'offense_has': return (c.offenses || []).includes(a);
    case 'offense_flag': return ctx.offenses.some((o) => o.flags?.[a]);
    case 'offense_all_flag': return ctx.offenses.length > 0 && ctx.offenses.every((o) => o.flags?.[a]);
    default: throw new Error(`알 수 없는 조건 연산자: ${op}`);
  }
}

/** 선택된 서류들이 사용하는 모든 슬롯 */
export function documentSlots(ctx) {
  const set = new Set();
  const visit = (docId) => {
    const doc = ctx.schema.documents[docId];
    for (const sec of doc.sections) {
      if (sec.include_document) visit(sec.include_document);
      for (const it of sec.items || []) it.slots.forEach((s) => set.add(s));
    }
    if (doc.include_offense_elements) for (const o of ctx.offenses) for (const el of o.elements || []) el.slots.forEach((s) => set.add(s));
  };
  for (const d of ctx.c.documents || []) visit(d);
  return [...set];
}

// ---------- 서류 항목 판정 ----------
export function itemResults(docId, ctx) {
  const doc = ctx.schema.documents[docId];
  const out = [];
  for (const sec of doc.sections) {
    if (sec.include_document) {
      const sub = itemResults(sec.include_document, ctx);
      const missing = sub.some((r) => r.missing);
      out.push({ docId, id: sec.id, label: sec.title, section: sec.id, sectionTitle: sec.title, include: sec.include_document,
        slots: [], required: true, filled: !missing, missing, priority: 1, sub });
      continue;
    }
    for (const it of sec.items || []) {
      const required = it.required === true ? true : it.required ? evalCond(it.required, ctx) : false;
      const each = it.slots.map((s) => isFilled(ctx.c, s));
      const match = it.match || 'all';
      const filled = match === 'any' ? each.some(Boolean) : each.every(Boolean);
      out.push({ docId, id: it.id, label: it.label, section: sec.id, sectionTitle: sec.title, slots: it.slots, match,
        required, optional: (it.required === false || it.required == null) && (it.optional_when ? evalCond(it.optional_when, ctx) : true), filled, missing: required && !filled,
        priority: it.priority ?? 3, question: it.question, quick_answers: it.quick_answers || [], observed_only: !!it.observed_only });
    }
  }
  if (doc.include_offense_elements) {
    // 이미 누락으로 보고된 기본 항목이 다루는 슬롯은 구성요건에서 중복 보고하지 않는다
    const baseMissing = new Set(out.filter((r) => r.missing).flatMap((r) => r.slots));
    for (const o of ctx.offenses) {
      for (const el of o.elements || []) {
        if (el.required === false) {
          const filled = el.slots.every((s) => isFilled(ctx.c, s));
          out.push({ docId, id: `el:${o.id}.${el.id}`, label: `[${o.name}] ${el.label}`, section: 'elements', sectionTitle: '구성요건',
            slots: el.slots, match: 'all', required: false, optional: true, filled, missing: false, priority: 4,
            question: el.question, quick_answers: el.quick_answers || [], element: true });
          continue;
        }
        const unfilled = el.slots.filter((s) => !isFilled(ctx.c, s));
        const filled = unfilled.length === 0;
        const covered = !filled && unfilled.every((s) => baseMissing.has(s));
        out.push({ docId, id: `el:${o.id}.${el.id}`, label: `[${o.name}] ${el.label}`, section: 'elements', sectionTitle: '구성요건',
          slots: el.slots, match: 'all', required: true, filled, missing: !filled && !covered, covered, priority: 2,
          question: el.question, quick_answers: el.quick_answers || [], element: true });
      }
    }
  }
  return out;
}

const flatten = (rs) => rs.flatMap((r) => (r.include ? flatten(r.sub) : [r]));

// ---------- 전체 평가 ----------
export function evaluate(schema, c) {
  const ctx = makeCtx(schema, c);
  const docs = {}, missing = {}, progress = {};
  for (const d of c.documents || []) {
    const r = itemResults(d, ctx);
    docs[d] = r;
    missing[d] = r.filter((x) => x.missing).map((x) => x.id);
    const flat = flatten(r).filter((x) => x.required && !x.covered);
    progress[d] = { required: flat.length, filled: flat.filter((x) => x.filled).length };
  }

  // 역질문: 사건 진행 순서(flow) → 우선순위 → 서류·스키마 순서. 같은 슬롯 묶음은 한 번만 묻는다.
  const slotKey = (r) => r.slots.slice().sort().join('|') || `${r.docId}.${r.id}`;
  const collect = (pred) => {
    const qs = [], seen = new Set();
    for (const d of c.documents || []) {
      for (const r of flatten(docs[d])) {
        if (!pred(r)) continue;
        const key = slotKey(r);
        if (seen.has(key)) continue;
        seen.add(key);
        qs.push(r);
      }
    }
    return sortByFlow(schema, qs);
  };
  const questions = collect((r) => r.missing).map((q) => ({ ...q, kind: 'required', key: `${q.docId}.${q.id}`, stage: stageOf(schema, q.slots) }));
  const requiredSlots = new Set(questions.flatMap((q) => q.slots));
  const optional = collect((r) => r.optional && !r.filled && !r.slots.every((s) => requiredSlots.has(s)))
    .map((q) => ({ ...q, kind: 'optional', key: `opt:${q.docId}.${q.id}`, stage: stageOf(schema, q.slots) }));

  // 규칙
  const sets = new Set();
  for (const d of c.documents || []) (schema.documents[d].rule_sets || ['common']).forEach((s) => sets.add(s));
  const fired = { block: [], warn: [], info: [] };
  for (const sid of schema.index.rules) {
    if (!sets.has(sid)) continue;
    for (const rule of schema.rules[sid].rules) {
      if (evalCond(rule.when, ctx, rule.params || {})) {
        fired[rule.severity].push({ id: rule.id, severity: rule.severity, message: fillMessage(rule.message, c, schema), ref: rule.ref, ask: rule.ask });
      }
    }
  }

  // 검증 규칙 → 되묻기 질문 (필수 질문이 이미 같은 슬롯을 묻고 있으면 생략)
  const ruleQ = (sev) => fired[sev].filter((r) => r.ask).map((r) => {
    const slots = r.ask.slots === '$unconfirmed'
      ? documentSlots(ctx).filter((id) => rawEntries(c.slots[id]).some((e) => e.source === 'unconfirmed'))
      : r.ask.slots;
    return { kind: sev === 'block' ? 'block' : 'warn', key: `rule:${r.id}`, ruleId: r.id, label: r.ask.title, question: r.ask.question,
      message: r.message, ref: r.ref, slots, match: 'any', quick_answers: r.ask.quick_answers || [], stage: stageOf(schema, slots),
      observed_only: slots.includes('scene.observations') };
  }).filter((q) => q.slots.length && !q.slots.some((s) => requiredSlots.has(s)));
  const blockQs = ruleQ('block'), warnQs = ruleQ('warn');

  // 되묻기 대기열: 확정 차단 → 필수 누락(진행 순서) → 검토 필요 → 보완(선택)
  const queue = [...blockQs, ...questions, ...warnQs, ...optional];

  const anyMissing = Object.values(missing).some((l) => l.length > 0);
  return { docs, missing, progress, questions, optional, queue, fired, canFinalize: !anyMissing && fired.block.length === 0 };
}

function flowPos(schema, slots) {
  const ps = slots.map((s) => schema.slotOrder?.[s]).filter((x) => x != null);
  return ps.length ? Math.min(...ps) : 1e6;
}
function stageOf(schema, slots) {
  const ps = slots.filter((s) => schema.slotOrder?.[s] != null).sort((a, b) => schema.slotOrder[a] - schema.slotOrder[b]);
  return ps.length ? schema.slotStage[ps[0]] : '';
}
export function sortByFlow(schema, qs) {
  return qs.map((q, i) => ({ q, i, p: flowPos(schema, q.slots) }))
    .sort((x, y) => x.p - y.p || (x.q.priority ?? 3) - (y.q.priority ?? 3) || x.i - y.i)
    .map((x) => x.q);
}

function fillMessage(msg, c, schema) {
  return msg.replace(/\{([\w.]+)\+(\d+)h\}/g, (m, id, h) => {
    const v = valueOf(c, id);
    if (!v) return m;
    const d = new Date(toTime(v) + Number(h) * 3600000);
    return formatDateTime(d);
  }).replace(/\{([\w.]+)\}/g, (m, id) => (schema.slotDefs[id] && valueOf(c, id) ? formatValue(schema, c, id) : m));
}

// ---------- 서식 ----------
const pad = (n) => String(n).padStart(2, '0');
export function formatDateTime(d) {
  if (!(d instanceof Date)) d = new Date(d);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}. ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function formatDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  return m ? `${m[1]}. ${Number(m[2])}. ${Number(m[3])}.` : s;
}

function fmtOne(def, v) {
  if (def?.type === 'datetime') return formatDateTime(v);
  if (def?.type === 'date') return formatDate(v);
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

/** 슬롯 값을 문장용 문자열로. showSources=true 면 근거 태그를 붙인다 */
export function formatValue(schema, c, id, showSources = false) {
  const def = schema.slotDefs[id];
  const tag = (e) => (showSources ? ` 〔${SOURCE_LABELS[e.source] || e.source}〕` : '');
  return rawEntries(c.slots[id])
    .map((e) => {
      const text = fmtOne(def, e.value);
      if (e.source === 'unconfirmed' || hasPlaceholder(e.value)) return `[미확인: ${text}]`;
      return text + tag(e);
    })
    .join(', ');
}

// ---------- 초안 생성 ----------
// 문장은 입력된 사실로만 만든다. 빈 곳은 ⟦slot¦이름⟧ 표시로 남겼다가 finalize() 에서 '( 이름 )' 또는 '(        )' 로 바꾼다.
// 조사는 ⟪을⟫ 처럼 표시해 두고 finalize() 에서 앞 글자 받침에 맞춘다.
const BL = '⟦', BR = '⟧', JL = '⟪', JR = '⟫';
const blankMark = (slot, label) => `${BL}${slot}¦${label}${BR}`;
const josaMark = (j) => `${JL}${j}${JR}`;

/** 빈칸 이름: 괄호·설명을 뺀 짧은 라벨 */
export function shortLabel(schema, id) {
  const l = schema.slotDefs[id]?.label || id;
  return l.replace(/\(.*?\)/g, '').replace(/\s*—.*$/, '').trim();
}

const FLAGRANT = {
  '현행범(범죄 실행 중)': '범죄를 실행하고 있는 현행범인(형사소송법 제211조 제1항)',
  '현행범(실행 직후)': '범죄를 실행하고 난 직후의 현행범인(형사소송법 제211조 제1항)',
  '준현행범 1호(범인으로 불리며 추적)': '범인으로 불리며 추적되고 있는 준현행범인(형사소송법 제211조 제2항 제1호)',
  '준현행범 2호(장물·흉기 등 소지)': '장물이나 범죄에 사용되었다고 인정하기에 충분한 흉기 등을 소지하고 있는 준현행범인(형사소송법 제211조 제2항 제2호)',
  '준현행범 3호(신체·의복의 뚜렷한 흔적)': '신체나 의복류에 증거가 될 만한 뚜렷한 흔적이 있는 준현행범인(형사소송법 제211조 제2항 제3호)',
  '준현행범 4호(누구냐고 묻자 도망)': '누구냐고 묻자 도망하려고 한 준현행범인(형사소송법 제211조 제2항 제4호)',
};

/** 말끝을 문서체 완결 문장으로 ('~함' → '~하였다', '있음' → '있었다', '목격' → '목격하였다') */
export function asSentence(v) {
  let t = String(v).trim().replace(/[.。]+$/, '').trim();
  if (!t) return t;
  if (/다$/.test(t)) return `${t}.`;
  if (/있음$/.test(t)) return `${t.slice(0, -2)}있었다.`;
  if (/없음$/.test(t)) return `${t.slice(0, -2)}없었다.`;
  if (/함$/.test(t)) return `${t.slice(0, -1)}하였다.`;
  if (/됨$/.test(t)) return `${t.slice(0, -1)}되었다.`;
  if (/(목격|확인|지목|발견|진술|거부|도주|도망|저항|요구|주장|인정|부인|시인|체포|제지|추적|신고|고지|이탈|위협|폭행|욕설)$/.test(t)) return `${t}하였다.`;
  return `${t}.`;
}

/** 한 칸의 값을 문장용 글자로. 비었으면 null */
function slotText(schema, c, id, { fmt, showSources }) {
  const def = schema.slotDefs[id];
  const ents = rawEntries(c.slots[id]);
  if (!ents.length) return null;
  const parts = ents.map((e) => {
    const unconf = e.source === 'unconfirmed' || hasPlaceholder(e.value);
    let t;
    if (id === 'rights.items' && Array.isArray(e.value)) {
      t = RIGHTS_ALL.every((x) => e.value.includes(x))
        ? '범죄사실의 요지, 체포의 이유와 변호인을 선임할 수 있음을 말하고 변명할 기회를 준 후 진술거부권'
        : e.value.join(', ');
    } else if (id === 'arrest.flagrant_type' && FLAGRANT[e.value]) t = FLAGRANT[e.value];
    else t = fmtOne(def, e.value);
    if (fmt === 'sent') t = asSentence(t);
    if (unconf) return blankMark(id, `확인 필요: ${String(t).replace(/[.]$/, '')}`) + (fmt === 'sent' ? '.' : '');
    return t + (showSources ? ` 〔${SOURCE_LABELS[e.source] || e.source}〕` : '');
  });
  return parts.join(fmt === 'sent' ? ' ' : ', ');
}

/**
 * 템플릿 채우기. {id} {id:빈칸이름} {id|을} {id!sent}
 * 반환 { text, filled: 채워진 칸 수, slots: 칸 수, missingReq, missingOpt }
 */
function fill(tpl, schema, c, req, showSources) {
  let filled = 0, total = 0, missingReq = 0, missingOpt = 0;
  const text = tpl.replace(/\{([\w.]*)(?::([^}|!]+))?(?:\|([^}!]+))?(?:!(\w+))?\}/g, (m, id, label, josa, fmt) => {
    if (!id && josa) return josaMark(josa); // {|을}: 바로 앞 글자에 맞춘 조사
    if (!schema.slotDefs[id]) return m;
    total++;
    const v = slotText(schema, c, id, { fmt, showSources });
    const j = josa ? josaMark(josa) : '';
    if (v != null) { filled++; return v + j; }
    if (req.has(id)) missingReq++; else missingOpt++;
    return blankMark(id, label || shortLabel(schema, id)) + j + (fmt === 'sent' ? '.' : '');
  });
  return { text, filled, total, missingReq, missingOpt };
}

/**
 * 문장 조각 하나. seg 는 문자열 또는 { text, empty, cases:[{slot, re, text}], need:[slot] }
 * - 모든 칸이 비었고 필수가 아니면 생략, 필수면 empty 문장(없으면 빈칸 문장)
 * - 선택 칸만 비면 그 조각 생략 (need 에 적힌 칸은 비면 조각 생략)
 */
function segment(seg, schema, c, req, showSources) {
  const o = typeof seg === 'string' ? { text: seg } : seg;
  const emptyOpt = (id) => !rawEntries(c.slots[id]).length && !req.has(id);
  if (o.need && o.need.some(emptyOpt)) return null;
  let tpl = o.text;
  for (const cs of o.cases || []) {
    if (cs.empty) { if (cs.empty.every(emptyOpt)) { tpl = cs.text; break; } continue; }
    const v = rawEntries(c.slots[cs.slot]).map((e) => (Array.isArray(e.value) ? e.value.join(', ') : String(e.value))).join(', ');
    const m = v && new RegExp(cs.re).exec(v);
    if (m) { tpl = cs.text.replace(/\$(\d)/g, (_, n) => m[n] || ''); break; }
  }
  const r = fill(tpl, schema, c, req, showSources);
  if (r.total && !r.filled) {
    if (!r.missingReq) return null;
    if (o.empty) return fill(o.empty, schema, c, req, showSources).text;
    return r.text;
  }
  if (r.missingOpt && !r.missingReq && o.drop_if_optional_missing) return null;
  if (r.missingOpt && !o.keep_optional_blank) {
    // 선택 칸 빈칸은 지운다 (조사 포함)
    return r.text.replace(new RegExp(`${BL}([\\w.]+)¦[^${BR}]*${BR}(?:${JL}[^${JR}]*${JR})?`, 'g'), (m, id) => (req.has(id) ? m : '')).replace(/\s{2,}/g, ' ');
  }
  return r.text;
}

function requiredSlotSet(results) {
  const set = new Set();
  for (const r of flatten(results)) {
    if (!r.required) continue;
    if (r.match === 'any' && r.filled) continue;
    r.slots.forEach((s) => set.add(s));
  }
  return set;
}

const tidy = (s) => s.replace(/[ \t]{2,}/g, ' ').replace(/ ([,.])/g, '$1').replace(/\.\./g, '.').trim();
const joinSegs = (segs, schema, c, req, showSources) => tidy(segs.map((t) => segment(t, schema, c, req, showSources)).filter(Boolean).join(' '));
const HANGUL_NO = '가나다라마바사아자차카타파하';
/** 문단 나누기: [{heading, segs}] → '가. 제목 / 본문' 문단들. 빈 문단은 빼고 번호를 다시 매긴다 */
function joinGroups(groups, schema, c, req, showSources) {
  if (!groups.length || !groups[0].segs) return joinSegs(groups, schema, c, req, showSources);
  const paras = groups.map((g) => ({ heading: g.heading, text: joinSegs(g.segs, schema, c, req, showSources) })).filter((g) => g.text.trim());
  return paras.map((g, i) => `${HANGUL_NO[i]}. ${g.heading}\n${g.text}`).join('\n\n');
}

/** '입술이 찢어졌다의 상해' → '입술이 찢어지는 상해' (말한 그대로의 상처 표현을 '…의 상해' 앞에 맞춘다) */
const INJ_VERB = [[/졌다$/, '지는'], [/쳤다$/, '치는'], [/났다$/, '나는'], [/들었다$/, '드는'], [/부었다$/, '붓는'], [/었다$/, '은'], [/았다$/, '은'], [/였다$/, '인']];
function injuryNoun(text) {
  return text.replace(/([가-힣]+다)((?:\s*〔[^〕]*〕)?)의 상해/g, (all, w, tag) => {
    for (const [re, rep] of INJ_VERB) if (re.test(w)) return `${w.replace(re, rep)}${tag} 상해`;
    return all;
  });
}
function renderCrimeFacts(schema, c, ctx, results, showSources) {
  const req = requiredSlotSet(results);
  const out = schema.documents.crime_facts.output;
  const intro = joinSegs([...(out.header || []), ...(out.relation || [])], schema, c, req, showSources);
  const facts = ctx.offenses.map((o, i) => {
    const body = injuryNoun(joinSegs([{ text: o.fact_template, keep_optional_blank: false }], schema, c, req, showSources));
    return ctx.offenses.length > 1 ? `${i + 1}. ${o.name}\n${body}` : body;
  });
  if (!facts.length) facts.push(blankMark('offense.ids', '죄명을 선택하세요'));
  return { intro, body: facts.join('\n\n') };
}

export function render(schema, c, { showSources = false } = {}) {
  const ctx = makeCtx(schema, c);
  const result = {};
  for (const d of c.documents || []) {
    const doc = schema.documents[d];
    const results = itemResults(d, ctx);
    const sections = [];
    if (d === 'crime_facts') {
      const cf = renderCrimeFacts(schema, c, ctx, results, showSources);
      if (cf.intro) sections.push({ id: 'intro', title: '피의자', text: cf.intro });
      sections.push({ id: 'facts', title: '범죄사실', text: cf.body });
    } else if (d === 'arrest_report') {
      const cf = renderCrimeFacts(schema, c, ctx, itemResults('crime_facts', ctx), showSources);
      const req = requiredSlotSet(results);
      sections.push({ id: 'offense', title: '죄명', text: ctx.offenses.map((o) => `${o.name} (${o.law.name} ${o.law.article})`).join(', ') || blankMark('offense.ids', '죄명') });
      sections.push({ id: 'facts', title: '① 범죄사실', text: cf.body });
      sections.push({ id: 'circumstances', title: '② 체포의 경위', text: joinGroups(doc.output.circumstances_template, schema, c, req, showSources) });
      const nec = doc.output.necessity;
      const facts = nec.list_slots.flatMap((id) => rawEntries(c.slots[id]).map((e) => {
        const tag = showSources ? ` 〔${SOURCE_LABELS[e.source] || e.source}〕` : '';
        return (e.source === 'unconfirmed' || hasPlaceholder(e.value)) ? blankMark(id, `확인 필요: ${e.value}`) : asSentence(e.value) + tag;
      }));
      const letters = '가나다라마바사아자차카타파하';
      const list = facts.length ? facts : [blankMark(nec.list_slots[0], '도망 또는 증거인멸 염려의 구체적 사실 — 피의자가 실제로 한 행동')];
      sections.push({ id: 'necessity', title: '③ 체포의 필요성(체포한 이유)', text: `${nec.intro}\n${list.map((f, i) => `  ${letters[i] || i + 1}. ${f}`).join('\n')}` });
    } else {
      // 일반 보고서: 섹션별 ○ 라벨: 값 (사건발생보고는 맨 앞에 범죄사실 요지)
      const req = requiredSlotSet(results);
      if (doc.output.include_crime_facts) {
        const cf = renderCrimeFacts(schema, c, ctx, itemResults('crime_facts', ctx), showSources);
        sections.push({ id: 'facts', title: '범죄사실(요지)', text: [cf.intro, cf.body].filter(Boolean).join('\n') });
      }
      for (const sid of doc.output.sections) {
        const sec = doc.sections.find((x) => x.id === sid);
        const lines = [];
        for (const it of sec.items || []) {
          for (const slot of it.slots) {
            const def = schema.slotDefs[slot];
            const ents = rawEntries(c.slots[slot]);
            if (ents.length) {
              if (Array.isArray(c.slots[slot])) {
                lines.push(`○ ${def.label}`);
                for (const e of ents) {
                  const tag = showSources ? ` 〔${SOURCE_LABELS[e.source] || e.source}〕` : '';
                  lines.push(`  - ${(e.source === 'unconfirmed' || hasPlaceholder(e.value)) ? blankMark(slot, `확인 필요: ${e.value}`) : fmtOne(def, e.value) + tag}`);
                }
              } else {
                lines.push(`○ ${def.label}: ${slotText(schema, c, slot, { showSources })}`);
              }
            } else if (req.has(slot)) {
              lines.push(`○ ${def.label}: ${blankMark(slot, shortLabel(schema, slot))}`);
            }
          }
        }
        sections.push({ id: sid, title: sec.title, text: lines.join('\n') || '(해당 없음)' });
      }
    }
    result[d] = { title: doc.output.title || doc.name, sections };
  }
  return result;
}

// ---------- 빈칸·조사 마무리 ----------
const JOSA = { 을: ['을', '를'], 이: ['이', '가'], 은: ['은', '는'], 와: ['과', '와'], 과: ['과', '와'], 으로: ['으로', '로'], 이었다: ['이었다', '였다'], 이라고: ['이라고', '라고'], 이라는: ['이라는', '라는'], 이다: ['이다', '다'] };
/** 받침: true / 없음: false / ㄹ받침: 'l' / 판단 불가: null */
function batchim(text) {
  // 끝의 따옴표·공백·〔근거〕 표시는 건너뛴다
  let t = text;
  for (let k = 0; k < 4; k++) t = t.replace(/[\s'"‘’“”]+$/, '').replace(/〔[^〕]*〕$/, '');
  // 끝 괄호는 건너뛰고 앞말로 판단: 현행범인(…제1항) → 현행범인
  for (let k = 0; k < 3 && /\)$/.test(t); k++) {
    let depth = 0, i = t.length - 1;
    for (; i >= 0; i--) { if (t[i] === ')') depth++; else if (t[i] === '(' && --depth === 0) break; }
    if (i <= 0) break;
    t = t.slice(0, i).replace(/[\s'"‘’“”]+$/, '');
  }
  const ch = t.slice(-1);
  const code = ch.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) { const f = (code - 0xac00) % 28; return f === 0 ? false : f === 8 ? 'l' : true; }
  if (/[0-9]/.test(ch)) return /[013678]$/.test(ch) ? (ch === '1' || ch === '7' || ch === '8' ? 'l' : true) : false;
  return null;
}
function pickJosa(j, prev) {
  const pair = JOSA[j];
  if (!pair) return j;
  const b = batchim(prev);
  if (b === null) return `${pair[0]}(${pair[1]})`.replace(/^이\(가\)$/, '이(가)');
  if (j === '으로') return b === true ? '으로' : '로';
  return b ? pair[0] : pair[1];
}

/**
 * 표시용 조각 목록. style: 'label' → '( 이름 )', 'empty' → '(        )'
 * 반환: [{ text } | { blank: true, slot, label, text }]
 */
export function finalizeParts(text, style = 'label') {
  const parts = [];
  const re = new RegExp(`${BL}([^¦]*)¦([^${BR}]*)${BR}|${JL}([^${JR}]*)${JR}`, 'g');
  let last = 0, m, prevText = '', prevBlankLabel = null;
  const push = (t) => { if (!t) return; parts.push({ text: t }); prevText += t; prevBlankLabel = null; };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      const isCheck = m[2].startsWith('확인 필요');
      const shown = style === 'empty' && !isCheck ? '(          )' : `( ${m[2]} )`;
      parts.push({ blank: true, slot: m[1], label: m[2], text: shown });
      prevText += shown; prevBlankLabel = style === 'empty' && !isCheck ? '' : m[2];
    } else {
      const j = prevBlankLabel != null && /^이(다|었다|라고|라는)$/.test(m[3]) ? m[3] // 빈칸 뒤: ( … )이다
        : prevBlankLabel === '' ? pickJosa(m[3], '?') : pickJosa(m[3], prevBlankLabel != null ? prevBlankLabel : prevText);
      parts.push({ text: j }); prevText += j; prevBlankLabel = null;
    }
    last = re.lastIndex;
  }
  push(text.slice(last));
  // 이웃한 글자 조각 합치기
  const out = [];
  for (const p of parts) { if (!p.blank && out.length && !out[out.length - 1].blank) out[out.length - 1].text += p.text; else out.push({ ...p }); }
  return out;
}
export const finalize = (text, style = 'label') => finalizeParts(text, style).map((p) => p.text).join('');
/** 빈칸 목록 (중복 칸은 한 번) */
export function blanksOf(text) {
  const re = new RegExp(`${BL}([^¦]*)¦([^${BR}]*)${BR}`, 'g');
  const seen = new Map(); let m;
  while ((m = re.exec(text))) if (!seen.has(m[1] + m[2])) seen.set(m[1] + m[2], { slot: m[1], label: m[2] });
  return [...seen.values()];
}

/** 복사용 전체 텍스트 */
export function toPlainText(rendered, style = 'label') {
  return rendered.sections.map((sec) => `[${sec.title}]\n${finalize(sec.text, style)}`).join('\n\n');
}
