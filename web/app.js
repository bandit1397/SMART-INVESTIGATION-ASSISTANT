// SIS 현장 수사서류 — 1단계 PWA (AI 없이 오프라인 동작)
import { loadSchema, evaluate, render, toPlainText, rawEntries, isFilled, valueOf, SOURCE_LABELS, PLACEHOLDER } from './engine.js';
import { classifyNarrative, classifyAnswer } from './classify.js';

const SCHEMA_BASE = '../schema/';
const SCENARIO_BASE = '../scenarios/';
const STORE_KEY = 'sis.v1.cases';
const CUR_KEY = 'sis.v1.current';
const TTL_HOURS = 72; // NFR-04: 자동 삭제

const DOC_NAMES = { crime_facts: '범죄사실', arrest_report: '현행범인체포서', dispatch_report: '출동 수사보고' };
const SCENARIO_LABELS = {
  S01_bar_assault_incomplete: 'S01 주점 폭행 (첫 진술만)',
  S02_store_obstruction_complete: 'S02 편의점 업무방해 (완성)',
  S03_minor_offense_214: 'S03 식당 음주소란 (경범·주거 일정)',
  S04_mutual_fight_injury: 'S04 노상 상해 (쌍방 주장)',
  S05_trespass_citizen_arrest: 'S05 주거침입 (일반인 체포)',
};

let schema;
let cases = {};
let currentId = null;
let view = 'home';
let skipped = new Set();
let showSources = true;
let relatedOnly = true;
let newDocs = new Set(['crime_facts', 'arrest_report', 'dispatch_report']);
let newOffenses = new Set();
let asr = { ok: false, checked: false };   // 음성 인식 서버 상태
let speakOpen = false;                     // 한 번에 말하기 패널
let speakText = '';
let speakCands = null;                     // 분류 후보 (확인 대기)
let answerOthers = null;                   // 질문 답변 속 다른 항목 후보

// ---------- DOM 도우미 ----------
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const ch of children.flat(Infinity)) if (ch != null && ch !== false) el.append(ch instanceof Node ? ch : String(ch));
  return el;
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 1600);
}

// ---------- 저장소 ----------
function loadStore() {
  try { cases = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch { cases = {}; }
  const limit = Date.now() - TTL_HOURS * 3600000;
  let purged = 0;
  for (const [id, c] of Object.entries(cases)) if ((c.updatedAt || 0) < limit) { delete cases[id]; purged++; }
  currentId = localStorage.getItem(CUR_KEY);
  if (!cases[currentId]) currentId = Object.keys(cases)[0] || null;
  if (purged) { saveStore(); setTimeout(() => toast(`${TTL_HOURS}시간 지난 사건 ${purged}건 자동 삭제`), 300); }
}
function saveStore() {
  localStorage.setItem(STORE_KEY, JSON.stringify(cases));
  if (currentId) localStorage.setItem(CUR_KEY, currentId); else localStorage.removeItem(CUR_KEY);
}
const cur = () => (currentId ? cases[currentId] : null);
function touch() { const c = cur(); if (c) c.updatedAt = Date.now(); saveStore(); }

function createCase(documents, offenses, slots = {}, title) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const names = offenses.map((o) => schema.offenses[o]?.name).filter(Boolean).join('·') || '죄명 미선택';
  const now = new Date();
  cases[id] = {
    id, documents, offenses, slots: structuredClone(slots),
    title: title || `${names} · ${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  currentId = id;
  skipped = new Set();
  saveStore();
}

// ---------- 슬롯 쓰기 ----------
function defaultSource(id) {
  if (id === 'statements.victim') return 'statement:victim';
  if (id === 'statements.witness') return 'statement:witness';
  if (id === 'statements.suspect' || id === 'statements.suspect_favorable') return 'statement:suspect';
  if (id === 'report.content') return 'statement:reporter';
  if (id === 'report.received_at' || id === 'report.dispatch_ordered_at') return 'document';
  return 'observed';
}
function nowLocal() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function setSingle(id, value, source) {
  const c = cur();
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) delete c.slots[id];
  else c.slots[id] = { value, source };
  touch();
}
function appendList(id, value, source) {
  const c = cur();
  const list = Array.isArray(c.slots[id]) ? c.slots[id] : [];
  list.push({ value, source });
  c.slots[id] = list;
  touch();
}
function sourceSelect(selected, onChange, observedOnly) {
  const sel = h('select', { 'aria-label': '근거', onchange: (e) => onChange(e.target.value) },
    Object.entries(SOURCE_LABELS).map(([k, label]) => h('option', { value: k, selected: k === selected ? true : null }, label)));
  if (observedOnly) sel.title = '경찰관이 직접 확인한 사실만 기재';
  return h('div', { class: 'src' }, '근거', sel);
}

/** 슬롯 편집기. 변경 시 자기 자신과 상단 상태만 다시 그린다 */
function slotEditor(id, { missing = false, observedOnly = false } = {}) {
  const def = schema.slotDefs[id];
  const wrap = h('div', { class: 'slot', 'data-slot': id });
  const refresh = () => { wrap.replaceChildren(...build()); updateChrome(); };
  wrap.refresh = refresh;

  function build() {
    const c = cur();
    const v = c.slots[id];
    const filled = isFilled(c, id);
    const out = [h('div', { class: 'slot-head' }, def.label,
      filled ? h('span', { class: 'ok' }, '✓') : missing ? h('span', { class: 'need' }, '필수') : null)];
    if (def.hint) out.push(h('div', { class: 'hint' }, def.hint));
    const single = v && !Array.isArray(v) ? v : null;
    let src = single?.source || wrap.dataset.src || (observedOnly ? 'observed' : defaultSource(id));
    const srcCtl = () => sourceSelect(src, (s) => { src = s; wrap.dataset.src = s; if (single) { single.source = s; touch(); refresh(); } }, observedOnly);

    switch (def.type) {
      case 'datetime':
      case 'date': {
        const input = h('input', { type: def.type === 'date' ? 'date' : 'datetime-local', value: single?.value || '',
          onchange: (e) => { setSingle(id, e.target.value, src); refresh(); } });
        out.push(def.type === 'datetime'
          ? h('div', { class: 'inline' }, input, h('button', { class: 'btn small', type: 'button', onclick: () => { setSingle(id, nowLocal(), src); refresh(); } }, '지금'))
          : input);
        out.push(srcCtl());
        break;
      }
      case 'enum':
        out.push(h('div', { class: 'chips' }, def.options.map((o) => h('button', {
          type: 'button', class: 'chip' + (single?.value === o ? ' on' : ''),
          onclick: () => { setSingle(id, single?.value === o ? null : o, src); refresh(); },
        }, o))));
        out.push(srcCtl());
        break;
      case 'list:enum': {
        const sel = new Set(single?.value || []);
        out.push(h('div', { class: 'chips' },
          def.options.map((o) => h('button', { type: 'button', class: 'chip' + (sel.has(o) ? ' on' : ''),
            onclick: () => { sel.has(o) ? sel.delete(o) : sel.add(o); setSingle(id, def.options.filter((x) => sel.has(x)), src); refresh(); } }, o)),
          h('button', { type: 'button', class: 'chip quick', onclick: () => { setSingle(id, [...def.options], src); refresh(); } }, '모두')));
        out.push(srcCtl());
        break;
      }
      case 'list:text': {
        const list = Array.isArray(v) ? v : [];
        list.forEach((e, i) => {
          const unconf = e.source === 'unconfirmed' || String(e.value).includes(PLACEHOLDER);
          out.push(h('div', { class: 'list-item' },
            h('div', { class: 'txt' }, e.value, e.quote ? h('div', { class: 'quote' }, `🗣 “${e.quote}”`) : null,
              h('div', { class: 'tag' + (unconf ? ' tag-unconf' : '') },
                `〔${SOURCE_LABELS[e.source] || e.source}〕`, String(e.value).includes(PLACEHOLDER) ? ' 빈칸(____)을 채우세요' : '')),
            h('button', { class: 'x', type: 'button', 'aria-label': '삭제', onclick: () => {
              list.splice(i, 1); if (!list.length) delete cur().slots[id]; touch(); refresh(); } }, '×')));
        });
        const ta = h('textarea', { rows: 2, placeholder: '내용 입력 후 [추가] 또는 다른 곳을 누르면 저장',
          oninput: (e) => { e.target.dataset.dirty = '1'; },
          onchange: (e) => { const t = e.target.value.trim(); e.target.dataset.dirty = ''; e.target.value = ''; if (t) { appendList(id, t, src); refresh(); } } });
        out.push(ta, h('div', { class: 'row', style: 'margin-top:6px' },
          sourceSelect(src, (s) => { src = s; wrap.dataset.src = s; }, observedOnly),
          h('button', { class: 'btn small', type: 'button', onclick: () => ta.dispatchEvent(new Event('change')) }, '추가')));
        break;
      }
      default: { // text
        const ta = h('textarea', { rows: 3, value: single?.value || '',
          oninput: (e) => { e.target.dataset.dirty = '1'; },
          onchange: (e) => { e.target.dataset.dirty = ''; setSingle(id, e.target.value.trim(), src); refresh(); } });
        out.push(ta, srcCtl());
      }
    }
    if (single?.quote) out.push(h('div', { class: 'quote' }, `🗣 원문: “${single.quote}”`));
    return out;
  }
  wrap.replaceChildren(...build());
  return wrap;
}

/** 프로그램으로 채운 입력칸(빠른 답변)도 저장되도록 change 를 발생시킨다 */
function commitPending(root) {
  root.querySelectorAll('[data-dirty="1"]').forEach((el) => el.dispatchEvent(new Event('change')));
}

// ---------- 공통 상태 표시 ----------
function updateChrome() {
  const c = cur();
  $('#caseTitle').textContent = c ? c.title : '사건 없음';
  const status = $('#status');
  status.replaceChildren();
  if (!c) { $('#progressBar').style.width = '0'; setBadge('#badgeAsk', 0); setBadge('#badgeCheck', 0); return; }
  const res = evaluate(schema, c);
  let req = 0, fil = 0;
  for (const p of Object.values(res.progress)) { req += p.required; fil += p.filled; }
  $('#progressBar').style.width = req ? `${Math.round((fil / req) * 100)}%` : '0';
  status.append(h('span', { class: 'pill' }, `${fil}/${req}`));
  if (res.fired.block.length) status.append(h('span', { class: 'pill block' }, `차단 ${res.fired.block.length}`));
  else if (res.canFinalize) status.append(h('span', { class: 'pill ok' }, '확정 가능'));
  setBadge('#badgeAsk', pendingQueue(res, c).filter((q) => q.kind !== 'optional').length);
  setBadge('#badgeCheck', res.fired.block.length);
}
function setBadge(sel, n) { const b = $(sel); b.textContent = n > 99 ? '99+' : n; b.classList.toggle('show', n > 0); }

function go(v) {
  view = v;
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  renderView();
  window.scrollTo(0, 0);
}
function renderView() {
  const main = $('#view');
  const c = cur();
  const needCase = view !== 'home' && !c;
  main.replaceChildren(needCase ? noCase() : ({ home: viewHome, ask: viewAsk, input: viewInput, check: viewCheck, draft: viewDraft }[view])());
  updateChrome();
}
const noCase = () => h('div', { class: 'card done' }, h('div', { class: 'big' }, '📋'), h('p', {}, '먼저 사건을 만드세요.'),
  h('button', { class: 'btn primary', onclick: () => go('home') }, '사건 만들기'));

// ---------- 화면: 사건 ----------
function viewHome() {
  const c = cur();
  const frag = h('div');
  if (c) {
    const res = evaluate(schema, c);
    frag.append(h('div', { class: 'card hl' },
      h('h3', {}, '현재 사건'),
      h('div', { style: 'font-weight:700;font-size:17px' }, c.title),
      h('div', { class: 'muted', style: 'margin:6px 0 10px' },
        c.documents.map((d) => `${DOC_NAMES[d]} ${res.progress[d].filled}/${res.progress[d].required}`).join(' · ')),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => go('ask') }, res.questions.length ? `필수 질문 ${res.questions.length}개 답하기` : '질문·초안 보기'),
        h('button', { class: 'btn', onclick: () => go('input') }, '전체 입력'))));
  }

  // 새 사건
  frag.append(h('div', { class: 'card' },
    h('h3', {}, '새 사건'),
    h('div', { class: 'muted', style: 'margin-bottom:6px' }, '작성할 서류'),
    h('div', { class: 'chips' }, Object.keys(DOC_NAMES).map((d) => h('button', { type: 'button', class: 'chip' + (newDocs.has(d) ? ' on' : ''),
      onclick: (e) => { newDocs.has(d) ? newDocs.delete(d) : newDocs.add(d); e.target.classList.toggle('on'); } }, DOC_NAMES[d]))),
    h('div', { class: 'muted', style: 'margin:12px 0 6px' }, '죄명 (복수 선택 가능)'),
    h('div', { class: 'chips' }, schema.index.offenses.map((o) => h('button', { type: 'button', class: 'chip' + (newOffenses.has(o) ? ' on' : ''),
      onclick: (e) => { newOffenses.has(o) ? newOffenses.delete(o) : newOffenses.add(o); e.target.classList.toggle('on'); } }, schema.offenses[o].name))),
    h('button', { class: 'btn primary block-w', style: 'margin-top:14px', onclick: () => {
      if (!newDocs.size) return toast('서류를 하나 이상 선택하세요');
      if (!newOffenses.size) return toast('죄명을 선택하세요');
      createCase(Object.keys(DOC_NAMES).filter((d) => newDocs.has(d)), schema.index.offenses.filter((o) => newOffenses.has(o)));
      newOffenses = new Set();
      go('ask');
    } }, '사건 만들고 질문 시작')));

  // 가상 시나리오
  frag.append(h('div', { class: 'card' },
    h('h3', {}, '가상 시나리오 불러오기 (연습·시험용)'),
    h('div', { class: 'chips' }, schema.index.scenarios.map((name) => h('button', { type: 'button', class: 'chip', onclick: async () => {
      try {
        const sc = await fetch(`${SCENARIO_BASE}${name}.json`).then((r) => r.json());
        createCase(sc.documents, sc.offenses, sc.slots, `[가상] ${sc.id} ${sc.title.split(' — ')[0]}`);
        toast('불러왔습니다');
        go('check');
      } catch { toast('시나리오를 불러오지 못했습니다'); }
    } }, SCENARIO_LABELS[name] || name)))));

  // 저장된 사건
  const ids = Object.keys(cases).sort((a, b) => cases[b].updatedAt - cases[a].updatedAt);
  if (ids.length) {
    frag.append(h('div', { class: 'card' },
      h('h3', {}, `저장된 사건 (${ids.length}) · ${TTL_HOURS}시간 후 자동 삭제`),
      ids.map((id) => h('div', { class: 'row', style: 'padding:6px 0;border-top:1px solid var(--line)' },
        h('div', { style: 'flex:1;min-width:0' }, h('div', { style: 'font-weight:600' }, cases[id].title),
          h('div', { class: 'muted' }, `수정 ${new Date(cases[id].updatedAt).toLocaleString('ko-KR')}`)),
        id === currentId ? h('span', { class: 'pill ok' }, '선택됨')
          : h('button', { class: 'btn small', onclick: () => { currentId = id; skipped = new Set(); saveStore(); renderView(); } }, '열기'),
        confirmButton('삭제', () => { delete cases[id]; if (currentId === id) currentId = Object.keys(cases)[0] || null; saveStore(); renderView(); }))),
      h('div', { style: 'margin-top:10px' }, confirmButton('모든 사건 즉시 삭제', () => { cases = {}; currentId = null; saveStore(); renderView(); toast('삭제했습니다'); }))));
  }
  return frag;
}

/** 두 번 눌러야 실행되는 버튼(확인 대화상자 대신) */
function confirmButton(label, action) {
  const b = h('button', { class: 'btn small danger', type: 'button', onclick: () => {
    if (b.dataset.armed) { action(); return; }
    b.dataset.armed = '1'; b.textContent = '한 번 더 누르면 실행';
    setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = label; } }, 3000);
  } }, label);
  return b;
}

// ---------- 화면: 질문 ----------
// 되묻기 대기열(엔진 queue): 확정 차단 → 필수 누락(사건 진행 순서) → 검토 필요 → 보완(선택)
const KIND = {
  block: { tag: '확정 차단', cls: 'block', skip: '나중에', next: '저장하고 다시 검사' },
  required: { tag: '필수', cls: 'req', skip: '건너뛰기', next: '저장하고 다음 →' },
  warn: { tag: '검토 필요', cls: 'warn', skip: '이대로 유지(검토 완료)', next: '저장하고 다시 검사' },
  optional: { tag: '보완(선택)', cls: 'opt', skip: '없음·건너뛰기', next: '저장하고 다음 →' },
};
let focusKey = null; // 검증 화면에서 특정 질문으로 이동할 때
const acked = (c) => new Set(c.skipped || []); // 사건에 저장되는 '검토 완료·없음' 처리
function ack(key) { const c = cur(); c.skipped = [...new Set([...(c.skipped || []), key])]; touch(); }
function pendingQueue(res, c) {
  const done = acked(c);
  return res.queue.filter((q) => !skipped.has(q.key) && !(q.kind === 'warn' || q.kind === 'optional' ? done.has(q.key) : false));
}

function viewAsk() {
  const c = cur();
  const res = evaluate(schema, c);
  let pending = pendingQueue(res, c);
  if (focusKey) {
    const f = res.queue.find((q) => q.key === focusKey);
    if (f) pending = [f, ...pending.filter((q) => q.key !== focusKey)];
    focusKey = null;
  }
  const frag = h('div');
  frag.append(speakCard());
  if (speakOpen) return frag;
  if (answerOthers) frag.append(othersCard());
  const counts = (list) => ({
    must: list.filter((q) => q.kind === 'required' || q.kind === 'block').length,
    review: list.filter((q) => q.kind === 'warn').length,
    opt: list.filter((q) => q.kind === 'optional').length,
  });

  if (!pending.length) {
    const left = res.queue.length;
    frag.append(h('div', { class: 'card done' },
      h('div', { class: 'big' }, left ? '⏭' : '✅'),
      h('p', { style: 'font-weight:700' }, left ? `건너뛰거나 검토 완료한 질문 ${left}개` : '더 물어볼 내용이 없습니다'),
      h('div', { class: 'row', style: 'justify-content:center' },
        left ? h('button', { class: 'btn', onclick: () => { skipped = new Set(); c.skipped = []; touch(); renderView(); } }, '모두 다시 보기') : null,
        h('button', { class: 'btn primary', onclick: () => go(res.canFinalize ? 'draft' : 'check') },
          res.canFinalize ? '초안 보기' : `검증 결과 보기 (차단 ${res.fired.block.length})`))));
    return frag;
  }

  const q = pending[0];
  const k = KIND[q.kind];
  const n = counts(pending);
  frag.append(h('div', { class: 'qsum' },
    h('span', { class: 'pill block' }, `필수 ${n.must}`), h('span', { class: 'pill warnp' }, `검토 ${n.review}`), h('span', { class: 'pill' }, `보완 ${n.opt}`)));

  const card = h('div', { class: `card hl q-${k.cls}` });
  card.append(
    h('div', { class: 'q-meta' }, h('span', { class: `ktag ${k.cls}` }, k.tag), ` ${q.stage || ''}${q.docId ? ` · ${DOC_NAMES[q.docId]}` : ''}`),
    h('div', { class: 'q-label' }, q.label));
  if (q.message) card.append(h('div', { class: `rule ${q.kind === 'block' ? 'block' : 'warn'}`, style: 'margin:6px 0 10px' }, q.message, q.ref ? h('div', { class: 'ref' }, `근거: ${q.ref}`) : null));
  card.append(h('div', { class: 'q-text' }, q.question || `${q.label}을(를) 입력하세요.`));
  if (q.quick_answers?.length) {
    card.append(h('div', { class: 'chips', style: 'margin-bottom:8px' },
      q.quick_answers.map((qa) => h('button', { type: 'button', class: 'chip quick', onclick: () => applyQuick(q, qa, card) },
        typeof qa === 'string' ? qa : qa.label))));
  }
  if (q.match === 'any' && q.slots.length > 1 && q.kind === 'required') card.append(h('div', { class: 'muted' }, '아래 중 하나 이상 입력'));
  const body = h('div');
  for (const s of q.slots) body.append(slotEditor(s, { missing: q.kind === 'required' && !isFilled(c, s), observedOnly: s === 'scene.observations' }));
  card.append(body);
  card.append(asr.ok
    ? h('div', { class: 'row', style: 'margin-top:10px' }, micButton((text) => onAnswer(q, text), '🎤 말로 답하기'))
    : h('div', { class: 'muted', style: 'margin-top:8px' }, asr.checked ? '음성 인식 서버에 연결되지 않아 🎤를 쓸 수 없습니다. 직접 입력하세요.' : ''));

  const stillOpen = (r) => r.queue.some((x) => x.key === q.key);
  card.append(h('div', { class: 'q-actions' },
    h('button', { class: 'btn', onclick: () => {
      commitPending(card);
      if (q.kind === 'warn' || q.kind === 'optional') ack(q.key); else skipped.add(q.key);
      renderView(); window.scrollTo(0, 0);
    } }, k.skip),
    h('button', { class: 'btn primary', onclick: () => {
      commitPending(card);
      const after = evaluate(schema, cur());
      if (stillOpen(after)) {
        if (q.kind === 'optional') { ack(q.key); }
        else if (q.kind === 'required') toast('아직 충족되지 않았습니다');
        else if (q.kind === 'block') toast('아직 차단 사유가 남아 있습니다');
        else toast('경고가 남아 있습니다. 문제없으면 [이대로 유지]');
      } else toast(q.kind === 'block' || q.kind === 'warn' ? '해결되었습니다' : '저장했습니다');
      renderView(); window.scrollTo(0, 0);
    } }, k.next)));
  frag.append(card);

  // 다음에 물을 내용 미리보기
  const nextUp = pending.slice(1, 4);
  if (nextUp.length) {
    frag.append(h('div', { class: 'card' }, h('h3', {}, '다음 질문'),
      nextUp.map((x) => h('div', { class: 'row', style: 'padding:4px 0' },
        h('span', { class: `ktag ${KIND[x.kind].cls}` }, KIND[x.kind].tag), h('span', {}, x.label),
        h('span', { class: 'spacer' }), h('span', { class: 'muted' }, (x.stage || '').replace(/^\d+\.\s*/, ''))))));
  }
  return frag;
}

function applyQuick(q, qa, card) {
  const c = cur();
  if (typeof qa === 'object' && qa.set) {
    for (const [sid, raw] of Object.entries(qa.set)) {
      let v = raw;
      if (v === '$now') v = nowLocal();
      else if (typeof v === 'string' && v.startsWith('$slot:')) {
        v = valueOf(c, v.slice(6));
        if (v == null) { toast(`'${schema.slotDefs[raw.slice(6)].label}'이(가) 비어 있어 복사하지 못했습니다`); continue; }
      }
      if (schema.slotDefs[sid].type === 'list:text') appendList(sid, v, defaultSource(sid));
      else setSingle(sid, v, defaultSource(sid));
    }
    renderView();
    return;
  }
  const text = typeof qa === 'string' ? qa : qa.text;
  const target = typeof qa === 'object' && qa.fill ? qa.fill
    : q.slots.find((s) => !schema.slotDefs[s].type.includes('date') && !isFilled(c, s)) || q.slots.find((s) => !schema.slotDefs[s].type.includes('date'));
  if (!target) return;
  const def = schema.slotDefs[target];
  if ((def.type === 'enum' || def.type === 'list:enum') && def.options.includes(text)) {
    setSingle(target, def.type === 'enum' ? text : [text], defaultSource(target));
    renderView();
    return;
  }
  let ed = card.querySelector(`[data-slot="${target}"] textarea`);
  if (!ed) { // 질문 카드에 없는 슬롯이면 편집기를 덧붙인다
    const extra = slotEditor(target);
    card.querySelector('.q-actions').before(extra);
    ed = extra.querySelector('textarea');
  }
  ed.value = text;
  ed.dataset.dirty = '1';
  ed.focus();
  const i = text.indexOf(PLACEHOLDER);
  if (i >= 0) ed.setSelectionRange(i, i + PLACEHOLDER.length);
}

// ---------- 화면: 전체 입력 ----------
function viewInput() {
  const c = cur();
  const res = evaluate(schema, c);
  const used = new Set(Object.values(res.docs).flat().flatMap(function walk(r) { return r.include ? r.sub.flatMap(walk) : r.slots; }));
  const missingSlots = new Set(res.questions.flatMap((q) => q.slots.filter((s) => !isFilled(c, s))));
  const frag = h('div');
  frag.append(h('div', { class: 'row', style: 'margin-bottom:10px' },
    h('h2', { style: 'margin:0' }, '전체 입력'), h('span', { class: 'spacer' }),
    h('button', { class: 'chip' + (relatedOnly ? ' on' : ''), onclick: () => { relatedOnly = !relatedOnly; renderView(); } }, '선택 서류 관련만')));
  for (const g of schema.caseModel.groups) {
    const slots = g.slots.filter((s) => !relatedOnly || used.has(s.id));
    if (!slots.length) continue;
    const miss = slots.filter((s) => missingSlots.has(s.id)).length;
    const filled = slots.filter((s) => isFilled(c, s.id)).length;
    const body = h('div', { class: 'body' }, slots.map((s) => slotEditor(s.id, { missing: missingSlots.has(s.id), observedOnly: s.id === 'scene.observations' })));
    frag.append(h('details', { class: 'group', open: miss ? true : null },
      h('summary', {}, g.label, h('span', { class: 'cnt', style: `color:${miss ? 'var(--block)' : 'var(--muted)'}` },
        miss ? `필수 누락 ${miss}` : `${filled}/${slots.length}`)), body));
  }
  return frag;
}

// ---------- 화면: 검증 ----------
function viewCheck() {
  const c = cur();
  const res = evaluate(schema, c);
  const frag = h('div', {}, h('h2', {}, '검증 결과'));
  const labels = { block: '차단 — 해결해야 확정 가능', warn: '경고 — 검토 필요', info: '안내' };
  for (const sev of ['block', 'warn', 'info']) {
    if (!res.fired[sev].length) continue;
    frag.append(h('h3', {}, `${labels[sev]} (${res.fired[sev].length})`));
    for (const r of res.fired[sev]) {
      const askable = res.queue.find((x) => x.key === `rule:${r.id}`);
      frag.append(h('div', { class: `rule ${sev}` }, h('div', { class: 'rid' }, r.id), r.message, r.ref ? h('div', { class: 'ref' }, `근거: ${r.ref}`) : null,
        askable ? h('div', { style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => { focusKey = askable.key; go('ask'); } }, '답하기')) : null));
    }
  }
  const missingDocs = c.documents.filter((d) => res.missing[d].length);
  if (missingDocs.length) {
    frag.append(h('h3', { style: 'margin-top:14px' }, '필수 항목 누락'));
    for (const d of missingDocs) {
      const items = res.docs[d].filter((r) => r.missing).map((r) => r.label);
      frag.append(h('div', { class: 'rule block' }, h('div', { style: 'font-weight:700' }, DOC_NAMES[d]), items.join(', ')));
    }
    frag.append(h('button', { class: 'btn primary block-w', onclick: () => { skipped = new Set(); go('ask'); } }, `필수 질문 ${res.questions.length}개 답하기`));
  }
  if (!res.fired.block.length && !res.fired.warn.length && !missingDocs.length) {
    frag.append(h('div', { class: 'card done' }, h('div', { class: 'big' }, '✅'), h('p', {}, '차단·경고 없음'),
      h('button', { class: 'btn primary', onclick: () => go('draft') }, '초안 보기')));
  }
  return frag;
}

// ---------- 화면: 초안 ----------
async function copyText(text) {
  try {
    await Promise.race([navigator.clipboard.writeText(text), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1200))]);
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text; document.body.append(ta); ta.select();
    document.execCommand('copy'); ta.remove();
  }
  toast('복사했습니다');
}
function highlight(text) {
  // [미확인 ...] 과 〔근거〕 를 눈에 띄게 표시
  const pre = h('pre', { class: 'draft' });
  const re = /(\[미확인[^\]]*\])|(〔[^〕]*〕)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    pre.append(text.slice(last, m.index));
    pre.append(h('span', { class: m[1] ? 'mark-unconf' : 'mark-src' }, m[0]));
    last = re.lastIndex;
  }
  pre.append(text.slice(last));
  return pre;
}
function viewDraft() {
  const c = cur();
  const res = evaluate(schema, c);
  const shown = render(schema, c, { showSources });
  const plain = render(schema, c, { showSources: false });
  const frag = h('div');
  frag.append(h('div', { class: 'row', style: 'margin-bottom:10px' },
    h('h2', { style: 'margin:0' }, '초안'), h('span', { class: 'spacer' }),
    h('button', { class: 'chip' + (showSources ? ' on' : ''), onclick: () => { showSources = !showSources; renderView(); } }, '근거 표시')));
  if (!res.canFinalize) {
    const nMiss = Object.values(res.missing).reduce((a, l) => a + l.length, 0);
    frag.append(h('div', { class: 'rule block' }, `확정 불가 — 차단 ${res.fired.block.length}건, 누락 항목 ${nMiss}건. 초안은 참고용입니다.`,
      h('div', { style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => go('check') }, '검증 결과 보기'))));
  }
  for (const d of c.documents) {
    const card = h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { style: 'font-weight:800;font-size:17px' }, shown[d].title), h('span', { class: 'spacer' }),
        h('button', { class: 'btn small', onclick: () => copyText(toPlainText(plain[d])) }, '전체 복사')));
    shown[d].sections.forEach((s, i) => {
      card.append(h('div', { class: 'draft-sec' },
        h('div', { class: 'row' }, h('h3', {}, s.title), h('span', { class: 'spacer' }),
          h('button', { class: 'btn small', onclick: () => copyText(plain[d].sections[i].text) }, '복사')),
        highlight(s.text)));
    });
    frag.append(card);
  }
  frag.append(h('div', { class: 'muted', style: 'text-align:center;margin:10px 0 20px' },
    '복사 텍스트에는 근거 표시가 포함되지 않습니다. 붙여넣기 전 내용을 반드시 확인하세요.'));
  return frag;
}

// ---------- 시작 ----------
async function main() {
  try {
    schema = await loadSchema((p) => fetch(SCHEMA_BASE + p).then((r) => { if (!r.ok) throw new Error(p); return r.json(); }));
  } catch (e) {
    $('#view').replaceChildren(h('div', { class: 'card' }, '스키마를 불러오지 못했습니다. 서버 주소를 확인하세요. ', String(e.message || e)));
    return;
  }
  loadStore();
  document.querySelectorAll('#nav button').forEach((b) => b.addEventListener('click', () => go(b.dataset.view)));
  go(cur() ? 'ask' : 'home');
  checkAsr();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
main();

// ---------- 음성 (3단계) ----------
async function checkAsr() {
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    const j = await r.json();
    asr = { ok: !!j.whisper?.ok, checked: true };
  } catch { asr = { ok: false, checked: true }; }
  if (view === 'ask') renderView();
}

async function transcribeBlob(blob) {
  const r = await fetch('/api/transcribe', { method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
  let j = {};
  try { j = await r.json(); } catch { /* 빈 응답 */ }
  if (!r.ok) throw new Error(j.error || `서버 오류 ${r.status}`);
  return j;
}

/** 누르면 녹음 시작, 다시 누르면 정지 → 서버에서 글자로 변환 → onText(text). 최대 5분 */
function micButton(onText, label = '🎤 말하기') {
  let rec = null, stream = null, chunks = [], t0 = 0, timer = null;
  const btn = h('button', { class: 'btn mic', type: 'button' }, label);
  btn.addEventListener('click', async () => {
    if (btn.dataset.busy) return;
    if (rec && rec.state === 'recording') { rec.stop(); return; }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('이 브라우저에서는 녹음할 수 없습니다 (https 주소로 접속하세요)');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch { toast('마이크 권한을 허용해 주세요'); return; }
    chunks = [];
    rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      btn.classList.remove('rec');
      btn.dataset.busy = '1';
      btn.textContent = '⏳ 글자로 바꾸는 중…';
      try {
        const r = await transcribeBlob(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
        if (!r.text) toast('말소리를 찾지 못했습니다. 다시 말해 주세요');
        else onText(r.text, r);
      } catch (e) { toast(`음성 인식 실패: ${e.message}`); }
      finally { delete btn.dataset.busy; btn.textContent = label; }
    };
    rec.start(1000);
    t0 = Date.now();
    btn.classList.add('rec');
    const tick = () => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      btn.textContent = `■ 정지 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
      if (sec >= 300 && rec.state === 'recording') rec.stop();
    };
    tick();
    timer = setInterval(tick, 500);
  });
  return btn;
}

/** 사건에 입력된 가장 늦은 시각 (질문 답변의 오전·오후 판단 기준) */
function latestTime(c) {
  let best = null;
  for (const [id, v] of Object.entries(c.slots)) {
    if (schema.slotDefs[id]?.type !== 'datetime') continue;
    const t = new Date(v?.value);
    if (!isNaN(t) && (!best || t > best)) best = t;
  }
  return best;
}

/** 확인된 후보를 사건에 저장 (원문 문장 함께 보관) */
function applyCandidates(list, transcript) {
  const c = cur();
  if (transcript) c.transcripts = [...(c.transcripts || []), { at: Date.now(), text: transcript }].slice(-20);
  let n = 0;
  for (const cand of list) {
    const def = schema.slotDefs[cand.id];
    if (!def) continue;
    const entry = { value: cand.value, source: cand.source || defaultSource(cand.id), ...(cand.sentence ? { quote: cand.sentence } : {}) };
    if (def.type === 'list:text') {
      const listV = Array.isArray(c.slots[cand.id]) ? c.slots[cand.id] : [];
      if (listV.some((e) => e.value === entry.value)) continue;
      c.slots[cand.id] = [...listV, entry];
    } else {
      c.slots[cand.id] = entry;
    }
    n++;
  }
  touch();
  return n;
}

function onAnswer(q, text) {
  const c = cur();
  const known = { 'arrest.arrested_at': valueOf(c, 'arrest.arrested_at'), 'arrest.place': valueOf(c, 'arrest.place') };
  const r = classifyAnswer(text, q.slots, { now: new Date(), anchor: latestTime(c), slotDefs: schema.slotDefs, known });
  const prim = r.primary.map((p) => ({ ...p, source: p.source || (q.observed_only ? 'observed' : defaultSource(p.id)), sentence: text }));
  const n = prim.length ? applyCandidates(prim, text) : 0;
  answerOthers = r.others.length ? { cands: r.others, text } : null;
  toast(n ? '답변을 넣었습니다. 내용을 확인하세요' : '이 질문의 답을 찾지 못했습니다. 직접 고쳐 주세요');
  if (!n) c.transcripts = [...(c.transcripts || []), { at: Date.now(), text }].slice(-20);
  renderView();
  // 찾지 못했으면 인식된 말을 첫 글자 칸에 넣어 고치게 한다
  if (!n) {
    const ta = $('#view .card.hl textarea');
    if (ta) { ta.value = text; ta.dataset.dirty = '1'; ta.focus(); }
  }
}

function speakCard() {
  if (!speakOpen) {
    return h('div', { class: 'card speak' }, h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:0' },
        h('div', { style: 'font-weight:800' }, '🗣 한 번에 말하기'),
        h('div', { class: 'muted' }, '신고 → 도착 → 현장 → 진술 → 체포 → 고지 → 조치 순서로 말하면 항목을 찾아 드립니다')),
      h('button', { class: 'btn primary small', onclick: () => { speakOpen = true; renderView(); } }, '열기')));
  }
  const card = h('div', { class: 'card hl speak' });
  if (speakCands) {
    card.append(h('div', { style: 'font-weight:800;font-size:17px;margin-bottom:4px' }, '찾은 항목 확인'),
      h('div', { class: 'muted', style: 'margin-bottom:8px' }, '● 확실 / ○ 확인 필요. 체크한 항목만 저장됩니다. 값을 눌러 고칠 수 있습니다.'));
    card.append(candidateReview(speakCands, speakText, () => { speakCands = null; speakOpen = false; speakText = ''; renderView(); },
      () => { speakCands = null; renderView(); }));
    return card;
  }
  const ta = h('textarea', { rows: 6, placeholder: '🎤 녹음하거나 직접 입력하세요.\n예) 오전 5시 20분 술집 폭행 신고 받고 출동했어. 5시 28분 도착하니 피해자가 얼굴을 맞았다고 진술했고…',
    value: speakText, oninput: (e) => { speakText = e.target.value; } });
  card.append(
    h('div', { style: 'font-weight:800;font-size:17px;margin-bottom:6px' }, '🗣 한 번에 말하기'),
    h('div', { class: 'muted', style: 'margin-bottom:8px' }, '말한 내용은 자동 저장되지 않습니다. 찾은 항목을 확인한 뒤 저장합니다.'),
    asr.ok ? h('div', { class: 'row', style: 'margin-bottom:8px' }, micButton((text) => { speakText = (speakText ? `${speakText}\n` : '') + text; renderView(); }, '🎤 녹음 시작'))
      : h('div', { class: 'muted', style: 'margin-bottom:8px' }, asr.checked ? '음성 인식 서버에 연결되지 않았습니다. 직접 입력해도 분류됩니다.' : ''),
    ta,
    h('div', { class: 'q-actions' },
      h('button', { class: 'btn', onclick: () => { speakOpen = false; renderView(); } }, '닫기'),
      h('button', { class: 'btn primary', onclick: () => {
        speakText = ta.value.trim();
        if (!speakText) return toast('내용을 말하거나 입력하세요');
        const cands = classifyNarrative(speakText, { now: new Date() });
        if (!cands.filter((x) => x.id !== '_note').length) return toast('찾은 항목이 없습니다. 시각·장소·누가 무엇을 했는지 말해 주세요');
        speakCands = cands;
        renderView();
      } }, '항목 찾기 →')));
  return card;
}

function othersCard() {
  const card = h('div', { class: 'card speak' },
    h('div', { style: 'font-weight:800' }, '방금 답변에서 다른 항목도 찾았습니다'),
    h('div', { class: 'muted', style: 'margin-bottom:6px' }, '저장할 항목만 체크하세요.'));
  card.append(candidateReview(answerOthers.cands, answerOthers.text, () => { answerOthers = null; renderView(); }, () => { answerOthers = null; renderView(); }, true));
  return card;
}

/** 분류 후보 확인 목록. 체크한 후보만 저장 */
function candidateReview(cands, transcript, onSaved, onCancel, compact = false) {
  const c = cur();
  const notes = cands.filter((x) => x.id === '_note');
  const list = cands.filter((x) => x.id !== '_note' && schema.slotDefs[x.id])
    .map((x, i) => ({ ...x, _i: i }))
    .sort((a, b) => (schema.slotOrder[a.id] ?? 1e6) - (schema.slotOrder[b.id] ?? 1e6) || a._i - b._i);
  const state = list.map((x) => {
    const def = schema.slotDefs[x.id];
    const existing = isFilled(c, x.id) && def.type !== 'list:text';
    return { cand: x, on: x.confidence === 'high' && !existing && !x.conflict, value: x.value, source: x.source };
  });
  const wrap = h('div');
  for (const n of notes) wrap.append(h('div', { class: 'rule warn', style: 'margin-bottom:8px' }, n.value));
  let lastStage = '';
  state.forEach((st) => {
    const x = st.cand;
    const def = schema.slotDefs[x.id];
    const stage = schema.slotStage[x.id] || '기타';
    if (stage !== lastStage && !compact) { wrap.append(h('div', { class: 'stage-h' }, stage)); lastStage = stage; }
    const cb = h('input', { type: 'checkbox', checked: st.on ? true : null, onchange: (e) => { st.on = e.target.checked; updateCount(); } });
    let valEl;
    if (def.type === 'datetime') valEl = h('input', { type: 'datetime-local', value: x.value, onchange: (e) => { st.value = e.target.value; } });
    else if (def.type === 'enum') valEl = h('select', { onchange: (e) => { st.value = e.target.value; } }, def.options.map((o) => h('option', { value: o, selected: o === x.value ? true : null }, o)));
    else if (def.type === 'list:enum') valEl = h('div', { class: 'cand-val' }, (x.value || []).join(', '));
    else valEl = h('textarea', { rows: 2, value: x.value, oninput: (e) => { st.value = e.target.value; } });
    const cur0 = isFilled(c, x.id) ? valueOf(c, x.id) : null;
    wrap.append(h('label', { class: 'cand' + (x.confidence === 'high' ? ' sure' : '') },
      h('div', { class: 'cand-head' }, cb, h('span', { class: 'cand-dot' }, x.confidence === 'high' ? '●' : '○'),
        h('span', { class: 'cand-label' }, def.label), x.why ? h('span', { class: 'cand-why' }, x.why) : null, x.conflict ? h('span', { class: 'cand-why red' }, '값이 여러 개') : null),
      valEl,
      sourceSelect(st.source, (s) => { st.source = s; }),
      cur0 != null && def.type !== 'list:text' ? h('div', { class: 'cand-old' }, `현재 저장값: ${Array.isArray(cur0) ? cur0.join(', ') : cur0} → 체크하면 바뀝니다`) : null,
      x.sentence ? h('div', { class: 'quote' }, `🗣 “${x.sentence}”`) : null));
  });
  const saveBtn = h('button', { class: 'btn primary', onclick: () => {
    const chosen = state.filter((s) => s.on).map((s) => ({ ...s.cand, value: s.value, source: s.source }));
    if (!chosen.length) return toast('저장할 항목을 체크하세요');
    const n = applyCandidates(chosen, transcript);
    toast(`${n}개 항목을 저장했습니다`);
    onSaved();
  } });
  const updateCount = () => { saveBtn.textContent = `선택한 ${state.filter((s) => s.on).length}개 저장`; };
  updateCount();
  wrap.append(h('div', { class: 'q-actions' },
    h('button', { class: 'btn', onclick: onCancel }, compact ? '저장 안 함' : '← 다시 말하기'),
    h('button', { class: 'btn small', onclick: () => { state.forEach((s) => { s.on = true; }); wrap.querySelectorAll('.cand input[type=checkbox]').forEach((el) => { el.checked = true; }); updateCount(); } }, '모두'),
    saveBtn));
  return wrap;
}
