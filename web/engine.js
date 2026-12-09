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
  return { schema, c, offenses: (c.offenses || []).map((id) => schema.offenses[id]).filter(Boolean) };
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
        required, optional: it.required === false || it.required == null, filled, missing: required && !filled,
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
function requiredSlotSet(results) {
  const set = new Set();
  for (const r of flatten(results)) {
    if (!r.required) continue;
    if (r.match === 'any' && r.filled) continue;
    r.slots.forEach((s) => set.add(s));
  }
  return set;
}

/**
 * mode 'segment': 선택 슬롯이 비면 구(segment) 전체를 생략
 * mode 'inline' : 선택 슬롯이 비면 그 자리만 비움
 * 필수 슬롯이 비면 [미확인: 라벨]
 */
function fillTemplate(tpl, schema, c, req, mode, showSources) {
  let drop = false;
  const out = tpl.replace(/\{([\w.]+)\}/g, (m, id) => {
    const def = schema.slotDefs[id];
    if (!def) return m;
    if (rawEntries(c.slots[id]).length) return formatValue(schema, c, id, showSources);
    if (req.has(id)) return `[미확인: ${def.label}]`;
    if (mode === 'segment') drop = true;
    return '';
  });
  return drop ? null : tidy(out);
}
const tidy = (s) => s.replace(/[ \t]{2,}/g, ' ').replace(/ ([,.)])/g, '$1').trim();

function renderCrimeFacts(schema, c, ctx, results, showSources) {
  const req = requiredSlotSet(results);
  const out = schema.documents.crime_facts.output;
  const intro = [...(out.header || []), ...(out.relation || [])]
    .map((t) => fillTemplate(t, schema, c, req, 'segment', showSources)).filter(Boolean).join(' ');
  const facts = ctx.offenses.map((o, i) => {
    const body = fillTemplate(o.fact_template, schema, c, req, 'inline', showSources);
    return ctx.offenses.length > 1 ? `${i + 1}. ${o.name}\n${body}` : body;
  });
  if (!facts.length) facts.push('[미확인: 죄명을 선택하세요]');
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
      const cfResults = itemResults('crime_facts', ctx);
      const cf = renderCrimeFacts(schema, c, ctx, cfResults, showSources);
      const req = requiredSlotSet(results);
      sections.push({ id: 'offense', title: '죄명', text: ctx.offenses.map((o) => `${o.name} (${o.law.name} ${o.law.article})`).join(', ') || '[미확인: 죄명]' });
      sections.push({ id: 'facts', title: '① 범죄사실', text: cf.body });
      const circ = doc.output.circumstances_template.map((t) => fillTemplate(t, schema, c, req, 'segment', showSources)).filter(Boolean).join(' ');
      sections.push({ id: 'circumstances', title: '② 체포의 경위', text: circ });
      const nec = doc.output.necessity;
      const facts = nec.list_slots.flatMap((id) => rawEntries(c.slots[id]).map((e) => {
        const tag = showSources ? ` 〔${SOURCE_LABELS[e.source] || e.source}〕` : '';
        return (e.source === 'unconfirmed' || hasPlaceholder(e.value)) ? `[미확인: ${e.value}]` : e.value + tag;
      }));
      const letters = '가나다라마바사아자차카타파하';
      const necText = facts.length
        ? `${nec.intro}\n${facts.map((f, i) => `  ${letters[i] || i + 1}. ${f}`).join('\n')}`
        : `${nec.intro}\n  [미확인: 도망 또는 증거인멸 염려의 구체적 사실]`;
      sections.push({ id: 'necessity', title: '③ 체포의 필요성(체포한 이유)', text: necText });
    } else {
      // 일반 보고서: 섹션별 ○ 라벨: 값
      const req = requiredSlotSet(results);
      for (const sid of doc.output.sections) {
        const sec = doc.sections.find((s) => s.id === sid);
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
                  lines.push(`  - ${(e.source === 'unconfirmed' || hasPlaceholder(e.value)) ? `[미확인: ${e.value}]` : fmtOne(def, e.value) + tag}`);
                }
              } else {
                lines.push(`○ ${def.label}: ${formatValue(schema, c, slot, showSources)}`);
              }
            } else if (req.has(slot)) {
              lines.push(`○ ${def.label}: [미확인]`);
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

/** 복사용 전체 텍스트 */
export function toPlainText(rendered) {
  return rendered.sections.map((s) => `[${s.title}]\n${s.text}`).join('\n\n');
}
