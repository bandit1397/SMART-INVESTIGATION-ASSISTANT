// SIS 현장 수사서류 — 1단계 PWA (AI 없이 오프라인 동작)
import { loadSchema, evaluate, render, toPlainText, finalizeParts, blanksOf, makeCtx, documentSlots, rawEntries, isFilled, valueOf, SOURCE_LABELS, PLACEHOLDER } from './engine.js';
import { classifyNarrative, classifyAnswer, tidyStatement, guessOffenses } from './classify.js';

const SCHEMA_BASE = '../schema/';
const SCENARIO_BASE = '../scenarios/';
const STORE_KEY = 'sis.v1.cases';
const CUR_KEY = 'sis.v1.current';
const TTL_HOURS = 72; // NFR-04: 자동 삭제

const DOC_NAMES = { crime_facts: '범죄사실', arrest_report: '현행범인체포서', dispatch_report: '출동 수사보고', incident_report: '사건발생보고(미검거)' };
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
let ai = { ok: false };                    // 외부 AI(문장 다듬기·죄명 찾기) 상태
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

function createCase(documents, offenses, slots = {}, title, customOffenses = {}) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const names = offenses.map((o) => (schema.offenses[o] || customOffenses[o])?.name).filter(Boolean).join('·') || '죄명 미선택';
  const now = new Date();
  cases[id] = {
    id, documents, offenses, slots: structuredClone(slots), customOffenses: structuredClone(customOffenses),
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

  frag.append(findOffenseCard());

  // 새 사건
  frag.append(h('div', { class: 'card' },
    h('h3', {}, '새 사건 (죄명을 알 때)'),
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
  if (vm.active) { frag.append(voiceCard()); return frag; }
  if (c.narrative || narrEdit) frag.append(narrativeCard(c));
  frag.append(speakCard());
  if (speakOpen) return frag;
  if (asr.ok && 'speechSynthesis' in window && pending.length) frag.append(voiceStartCard(pending.length));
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
let blankStyle = localStorage.getItem('sis.blankStyle') || 'label'; // 'label': ( 항목 ) / 'empty': (      )

/** 빈칸을 누르면 그 항목 질문으로 이동 */
function jumpToSlot(slot) {
  const c = cur();
  const res = evaluate(schema, c);
  const q = res.queue.find((x) => x.slots.includes(slot));
  if (q) { skipped.delete(q.key); focusKey = q.key; go('ask'); return; }
  go('input');
  setTimeout(() => document.querySelector(`[data-slot="${slot}"]`)?.scrollIntoView({ block: 'center' }), 50);
}

function draftText(text) {
  // 빈칸( )은 눌러서 입력, 〔근거〕는 작게
  const pre = h('pre', { class: 'draft' });
  for (const p of finalizeParts(text, blankStyle)) {
    if (p.blank) {
      pre.append(h('span', { class: 'blank' + (p.label.startsWith('확인 필요') ? ' check' : ''), title: `${p.label} — 눌러서 입력`, onclick: () => jumpToSlot(p.slot) }, p.text));
      continue;
    }
    const re = /〔[^〕]*〕/g;
    let last = 0, m;
    while ((m = re.exec(p.text))) {
      pre.append(p.text.slice(last, m.index), h('span', { class: 'mark-src' }, m[0]));
      last = re.lastIndex;
    }
    pre.append(p.text.slice(last));
  }
  return pre;
}
function viewDraft() {
  const c = cur();
  const res = evaluate(schema, c);
  const shown = render(schema, c, { showSources });
  const plain = render(schema, c, { showSources: false });
  const allBlanks = new Map();
  for (const d of c.documents) for (const sec of shown[d].sections) for (const b of blanksOf(sec.text)) allBlanks.set(b.slot + b.label, b);
  const nBlank = allBlanks.size;
  const frag = h('div');
  frag.append(h('div', { class: 'row', style: 'margin-bottom:10px' },
    h('h2', { style: 'margin:0' }, '초안'), h('span', { class: 'spacer' }),
    h('button', { class: 'chip' + (showSources ? ' on' : ''), onclick: () => { showSources = !showSources; renderView(); } }, '근거 표시'),
    h('button', { class: 'chip', title: '빈칸 모양', onclick: () => { blankStyle = blankStyle === 'label' ? 'empty' : 'label'; localStorage.setItem('sis.blankStyle', blankStyle); renderView(); } },
      blankStyle === 'label' ? '빈칸: ( 항목 )' : '빈칸: (    )')));
  if (!ai.ok) frag.append(h('div', { class: 'muted', style: 'margin-bottom:8px' }, ai.provider === 'off' || !ai.provider ? '✨ AI 문장 다듬기: PC의 .env 에 API 키를 넣으면 쓸 수 있습니다.' : `✨ AI 문장 다듬기 사용 불가: ${ai.hint || ai.error || ''}`));
  else frag.append(h('div', { class: 'muted', style: 'margin-bottom:8px' }, `✨ 외부 AI 사용 가능 (${ai.provider} · ${ai.model}) — 가상 사건으로만 쓰세요. 다듬은 문장은 확인 후 [적용]해야 들어갑니다.`));
  if (nBlank || !res.canFinalize) {
    const nMiss = Object.values(res.missing).reduce((a, l) => a + l.length, 0);
    frag.append(h('div', { class: 'rule block' },
      h('div', { style: 'font-weight:800' }, `미완성 · 빈칸 ${nBlank}개`),
      h('div', {}, '입력한 사실만으로 문장을 만들었습니다. 빈칸 ( )을 누르면 그 항목을 바로 입력할 수 있습니다.'),
      !res.canFinalize ? h('div', { class: 'muted', style: 'margin-top:4px' }, `확정 불가 — 차단 ${res.fired.block.length}건, 누락 항목 ${nMiss}건`) : null,
      h('div', { style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => go('check') }, '검증 결과 보기'))));
  }
  frag.append(narrativeCard(c));
  frag.append(statementsCard(c));
  frag.append(narrativeFactsCard(c));
  for (const d of c.documents) {
    const card = h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { style: 'font-weight:800;font-size:17px' }, shown[d].title), h('span', { class: 'spacer' }),
        h('button', { class: 'btn small', onclick: () => copyText(plain[d].sections.map((sec) => `[${sec.title}]\n${sectionText(d, sec)}`).join('\n\n')) }, '전체 복사')));
    shown[d].sections.forEach((sec, i) => card.append(draftSection(d, sec, plain[d].sections[i])));
    frag.append(card);
  }
  frag.append(h('div', { class: 'muted', style: 'text-align:center;margin:10px 0 20px' },
    '복사 텍스트에는 근거 표시가 포함되지 않습니다. 빈칸이 남아 있으면 채운 뒤 사용하세요. 붙여넣기 전 내용을 반드시 확인하세요.'));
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
    ai = j.ai || { ok: false };
  } catch { asr = { ok: false, checked: true }; }
  if (view === 'ask' || view === 'home' || view === 'draft') renderView();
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

// ---------- 음성 대화 모드 ----------
// 휴대폰이 질문을 읽어 주고(speechSynthesis) → 말이 멈추면 자동으로 녹음 종료(Web Audio) → Whisper → 질문 칸에 저장 → 값을 다시 읽어 줌
const vm = { active: false, phase: '', q: null, heard: '', saved: '', level: 0, stream: null, ac: null, wake: null, abort: false, undo: null, retries: 0, lastKey: null, silent: 0 };
const VM_CFG = { silenceMs: 1500, waitSpeechMs: 8000, maxAnswerMs: 60000 };

function voiceStartCard(n) {
  return h('div', { class: 'card speak' }, h('div', { class: 'row' },
    h('div', { style: 'flex:1;min-width:0' },
      h('div', { style: 'font-weight:800' }, '🎧 음성으로 질문 받기'),
      h('div', { class: 'muted' }, `남은 질문 ${n}개를 소리로 묻고, 말로 답하면 바로 넣습니다. 이어폰을 쓰세요.`)),
    h('button', { class: 'btn primary small', onclick: startVoice }, '시작')));
}

function voiceCard() {
  const ph = { speak: '🔊 질문을 읽는 중', listen: '🎙 듣는 중 — 말씀하세요', wait: '🎙 대답을 기다리는 중', asr: '⏳ 글자로 바꾸는 중', confirm: '🎙 예 / 아니오', done: '✅ 끝' }[vm.phase] || vm.phase;
  return h('div', { class: 'card hl voice' },
    h('div', { class: 'row' }, h('span', { class: 'ktag req' }, '음성 대화'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn small danger', onclick: () => stopVoice('종료했습니다') }, '■ 종료')),
    h('div', { class: 'vm-phase', id: 'vmPhase' }, ph),
    h('div', { class: 'vm-meter' }, h('div', { class: 'vm-level', id: 'vmLevel' })),
    vm.q ? h('div', {}, h('div', { class: 'q-meta' }, `${vm.q.stage || ''}`), h('div', { class: 'q-label' }, vm.q.label), h('div', { class: 'q-text', id: 'vmQ' }, vm.q.spoken || vm.q.question || '')) : null,
    h('div', { class: 'vm-heard', id: 'vmHeard' }, vm.heard ? `👮 “${vm.heard}”` : ''),
    h('div', { class: 'vm-saved', id: 'vmSaved' }, vm.saved || ''),
    h('div', { class: 'q-actions' },
      h('button', { class: 'btn small', onclick: () => voiceCommand('repeat') }, '다시 읽기'),
      h('button', { class: 'btn small', onclick: () => voiceCommand('skip') }, '건너뛰기'),
      h('button', { class: 'btn small primary', onclick: () => voiceCommand('stopRec') }, '말 끝남')),
    h('div', { class: 'muted', style: 'margin-top:8px' }, '말로 하는 명령: “다음”(건너뛰기) · “없음” · “다시”(방금 값 취소) · “반복” · “그만”'));
}
function vmSet(patch) {
  Object.assign(vm, patch);
  if (view !== 'ask') return;
  const ph = $('#vmPhase');
  if (!ph || 'q' in patch) { renderView(); return; }
  ph.textContent = { speak: '🔊 질문을 읽는 중', listen: '🎙 듣는 중 — 말씀하세요', wait: '🎙 대답을 기다리는 중', asr: '⏳ 글자로 바꾸는 중', confirm: '🎙 예 / 아니오' }[vm.phase] || vm.phase;
  $('#vmHeard').textContent = vm.heard ? `👮 “${vm.heard}”` : '';
  $('#vmSaved').textContent = vm.saved || '';
}

// --- 말하기 (휴대폰 내장 한국어 음성)
let koVoice = null;
async function pickVoice() {
  if (koVoice) return koVoice;
  let vs = speechSynthesis.getVoices();
  if (!vs.length) await new Promise((r) => { speechSynthesis.onvoiceschanged = r; setTimeout(r, 1200); });
  vs = speechSynthesis.getVoices();
  koVoice = vs.find((v) => /ko[-_]KR/i.test(v.lang) && v.localService) || vs.find((v) => /ko/i.test(v.lang)) || null;
  return koVoice;
}
function say(text) {
  return new Promise((resolve) => {
    if (vm.abort) return resolve();
    vmSet({ phase: 'speak' });
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR'; u.rate = 1.05;
    if (koVoice) u.voice = koVoice;
    const guard = setTimeout(resolve, 4000 + text.length * 180); // 일부 기기에서 onend 가 오지 않는 문제 대비
    u.onend = u.onerror = () => { clearTimeout(guard); setTimeout(resolve, 200); };
    speechSynthesis.speak(u);
  });
}

// --- 듣기: 말이 시작되면 녹음, 1.5초 조용하면 종료
let stopRecNow = null;
function listen() {
  return new Promise((resolve) => {
    if (vm.abort) return resolve(null);
    const rec = new MediaRecorder(vm.stream);
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const src = vm.ac.createMediaStreamSource(vm.stream);
    const an = vm.ac.createAnalyser(); an.fftSize = 1024; src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let noise = 0.01, started = false, lastVoice = 0, t0 = performance.now(), frames = 0, done = false;
    const finish = (hadSpeech) => {
      if (done) return; done = true;
      clearInterval(iv); stopRecNow = null; src.disconnect();
      if (rec.state === 'recording') { rec.onstop = () => resolve(hadSpeech ? new Blob(chunks, { type: rec.mimeType || 'audio/webm' }) : null); rec.stop(); }
      else resolve(null);
    };
    stopRecNow = () => finish(started || performance.now() - t0 > 800);
    rec.start(250);
    vmSet({ phase: 'wait' });
    const iv = setInterval(() => {
      if (vm.abort) return finish(false);
      an.getFloatTimeDomainData(buf);
      let sum = 0; for (const x of buf) sum += x * x;
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      if (frames++ < 6) noise = Math.min(0.03, Math.max(noise, rms)); // 처음 0.3초로 주변 소음 측정 (바로 말을 시작해도 기준이 너무 높아지지 않게 상한)
      const thr = Math.max(0.02, noise * 2.5);
      const lv = $('#vmLevel'); if (lv) lv.style.width = `${Math.min(100, (rms / (thr * 3)) * 100)}%`;
      if (rms > thr) { lastVoice = now; if (!started) { started = true; vmSet({ phase: 'listen' }); } }
      if (!started && now - t0 > VM_CFG.waitSpeechMs) return finish(false);
      if (started && now - lastVoice > VM_CFG.silenceMs) return finish(true);
      if (now - t0 > VM_CFG.maxAnswerMs) return finish(true);
    }, 50);
  });
}

async function hear() {
  const blob = await listen();
  if (!blob || vm.abort) return '';
  vmSet({ phase: 'asr' });
  try {
    const r = await transcribeBlob(blob);
    const t = (r.text || '').trim();
    // 조용한 녹음에서 Whisper 가 지어내는 흔한 문장 거르기
    if (/시청해\s*주셔서|구독|좋아요|자막/.test(t)) return '';
    return t;
  } catch (e) { toast(`음성 인식 실패: ${e.message}`); return ''; }
}

/** 받침에 따라 을/를 */
function eulReul(w) {
  const ch = w.trim().slice(-1).charCodeAt(0);
  if (ch < 0xac00 || ch > 0xd7a3) return '을(를)';
  return (ch - 0xac00) % 28 ? '을' : '를';
}
const norm = (t) => t.replace(/[\s.,!?~。]/g, '');
function asCommand(t) {
  const n = norm(t);
  if (n.length > 8) return null;
  if (/^(그만|종료|끝|중지|멈춰)/.test(n)) return 'stop';
  if (/^(다음|건너뛰|패스|넘어가|스킵)/.test(n)) return 'skip';
  if (/^(반복|뭐라고|다시읽|한번더)/.test(n)) return 'repeat';
  if (/^(다시|취소|틀렸|아니야)/.test(n)) return 'undo';
  if (/^(없음|없어|없습니다|없다|없어요)$/.test(n)) return 'none';
  return null;
}
const YES = /^(예|네|맞|응|어|그래|좋|오케이)/;
const NO = /^(아니|아뇨|틀|노)/;

function spokenValue(id, v) {
  const def = schema.slotDefs[id];
  if (def?.type === 'datetime') {
    const d = new Date(v); if (isNaN(d)) return String(v);
    const hh = d.getHours(), mm = d.getMinutes();
    const ap = hh < 12 ? '오전' : '오후';
    const today = new Date(); const dd = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 86400000);
    return `${dd === 1 ? '어제 ' : dd > 1 ? `${d.getMonth() + 1}월 ${d.getDate()}일 ` : ''}${ap} ${hh % 12 || 12}시${mm ? ` ${mm}분` : ''}`;
  }
  if (Array.isArray(v)) return v.length === 5 && id === 'rights.items' ? '다섯 가지 모두' : v.join(', ');
  const s = String(v);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}

async function startVoice() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return toast('이 브라우저에서는 녹음할 수 없습니다 (https 주소로 접속하세요)');
  try {
    vm.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch { return toast('마이크 권한을 허용해 주세요'); }
  vm.ac = new (window.AudioContext || window.webkitAudioContext)();
  await Promise.race([vm.ac.resume(), new Promise((r) => setTimeout(r, 1000))]);
  navigator.wakeLock?.request('screen').then((w) => { vm.wake = w; }).catch(() => { /* 지원 안 함 */ });
  await pickVoice();
  Object.assign(vm, { active: true, abort: false, heard: '', saved: '', undo: null, retries: 0, lastKey: null, silent: 0, q: null });
  renderView();
  if (!koVoice) toast('휴대폰에 한국어 음성이 없어 기본 음성으로 읽습니다');
  await say('음성 대화를 시작합니다. 질문에 대답해 주세요.');
  voiceLoop();
}

function stopVoice(msg) {
  vm.abort = true;
  if (stopRecNow) stopRecNow();
  try { speechSynthesis.cancel(); } catch { /* 무시 */ }
  vm.stream?.getTracks().forEach((t) => t.stop());
  vm.ac?.close().catch(() => {});
  vm.wake?.release?.().catch(() => {});
  Object.assign(vm, { active: false, stream: null, ac: null, wake: null, q: null, phase: '' });
  if (msg) toast(msg);
  renderView();
}

let pendingCmd = null;
function voiceCommand(cmd) {
  if (cmd === 'stopRec') { if (stopRecNow) stopRecNow(); return; }
  pendingCmd = cmd;
  try { speechSynthesis.cancel(); } catch { /* 무시 */ }
  if (stopRecNow) stopRecNow();
}

async function voiceLoop() {
  while (vm.active && !vm.abort) {
    const c = cur();
    const res = evaluate(schema, c);
    const pending = pendingQueue(res, c);
    if (!pending.length) {
      await say(res.canFinalize ? '모든 질문이 끝났습니다. 화면에서 초안을 확인하세요.' : '질문이 끝났습니다. 화면에서 검증 결과를 확인하세요.');
      stopVoice();
      go(res.canFinalize ? 'draft' : 'check');
      return;
    }
    const q = pending[0];
    // 같은 질문을 세 번 넘게 물으면(값을 넣어도 규칙이 계속 걸리는 경우) 화면 확인으로 넘긴다
    vm.repeatCount = vm.lastKey === q.key ? (vm.repeatCount || 0) + 1 : 0;
    if (vm.repeatCount >= 3) { skipped.add(q.key); vm.repeatCount = 0; vm.lastKey = null; await say('이 항목은 화면에서 확인하세요. 다음 질문입니다.'); continue; }
    // 같은 질문이 남아 있으면(일부만 채움) 빠진 칸만 묻는다
    const missingSlots = q.slots.filter((s) => !isFilled(c, s));
    let spoken = q.kind === 'block' || q.kind === 'warn' ? `${q.label}. ${q.message ? `${q.message} ` : ''}${q.question || ''}` : q.question || `${q.label}${eulReul(q.label)} 말씀해 주세요.`;
    if (vm.lastKey === q.key && missingSlots.length && missingSlots.length < q.slots.length) {
      const names = missingSlots.map((s) => schema.slotDefs[s].label.replace(/\(.*?\)|—.*$/g, '').trim()).join(', ');
      spoken = `추가로, ${names}${eulReul(names)} 말씀해 주세요.`;
    }
    if (q.kind === 'optional') spoken += ' 없으면 없음이라고 하세요.';
    vmSet({ q: { ...q, spoken }, heard: '' });
    await say(spoken);
    if (vm.abort) return;

    let text = pendingCmd ? '' : await hear();
    let cmd = pendingCmd || (text ? asCommand(text) : null);
    pendingCmd = null;
    if (vm.abort) return;

    if (!text && !cmd) {
      vm.silent++;
      if (vm.silent >= 2) { await say('대답이 없어 음성 대화를 멈춥니다.'); stopVoice(); return; }
      continue; // 한 번 더 묻기
    }
    vm.silent = 0;
    vmSet({ heard: text });

    if (cmd === 'stop') { await say('음성 대화를 마칩니다.'); stopVoice(); return; }
    if (cmd === 'repeat') continue;
    if (cmd === 'skip' || (cmd === 'none' && q.kind === 'optional')) {
      if (q.kind === 'warn' || q.kind === 'optional') ack(q.key); else skipped.add(q.key);
      vmSet({ saved: '건너뜀' });
      await say('넘어갑니다.');
      vm.lastKey = null;
      continue;
    }
    if (cmd === 'undo') {
      if (vm.undo) {
        for (const [id, prev] of Object.entries(vm.undo.slots)) { if (prev === undefined) delete c.slots[id]; else c.slots[id] = prev; }
        touch();
        vmSet({ saved: '방금 값을 취소했습니다' });
        await say('방금 넣은 값을 취소했습니다. 다시 말씀해 주세요.');
        vm.undo = null;
      }
      continue;
    }

    // 대답 → 질문 칸
    const askSlots = missingSlots.length ? missingSlots : q.slots;
    const known = { 'arrest.arrested_at': valueOf(c, 'arrest.arrested_at'), 'arrest.place': valueOf(c, 'arrest.place') };
    const r = classifyAnswer(text, askSlots, { now: new Date(), anchor: latestTime(c), slotDefs: schema.slotDefs, known });
    let prim = r.primary.map((p) => ({ ...p, source: p.source || (q.observed_only ? 'observed' : defaultSource(p.id)), sentence: text }));
    if (!prim.length) {
      vm.retries++;
      if (vm.retries >= 2) { skipped.add(q.key); vm.retries = 0; await say('답을 찾지 못해 이 질문은 화면에서 입력하세요. 다음 질문입니다.'); continue; }
      await say('답을 찾지 못했습니다. 다시 말씀해 주세요.');
      vm.lastKey = q.key;
      continue;
    }
    vm.retries = 0;
    // 오전·오후가 애매한 시각은 확인 후 저장
    for (const p of prim.filter((x) => x.why === '오전·오후 확인')) {
      await say(`${schema.slotDefs[p.id].label.replace(/\(.*?\)/g, '')}, ${spokenValue(p.id, p.value)}이 맞습니까? 예 또는 아니오.`);
      vmSet({ phase: 'confirm' });
      const yn = norm(await hear());
      if (NO.test(yn)) {
        const d = new Date(p.value); d.setHours((d.getHours() + 12) % 24);
        const pad = (n) => String(n).padStart(2, '0');
        p.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } else if (!YES.test(yn)) { prim = prim.filter((x) => x !== p); }
    }
    if (!prim.length) { vm.lastKey = q.key; continue; }
    vm.undo = { slots: Object.fromEntries(prim.map((p) => [p.id, c.slots[p.id] === undefined ? undefined : structuredClone(c.slots[p.id])])) };
    applyCandidates(prim, text);
    if (r.others.length) answerOthers = { cands: [...(answerOthers?.cands || []), ...r.others], text: answerOthers ? `${answerOthers.text}\n${text}` : text };
    const readback = prim.map((p) => `${schema.slotDefs[p.id].label.replace(/\(.*?\)|—.*$/g, '').trim()}, ${spokenValue(p.id, p.value)}`).join('. ');
    vmSet({ saved: `✔ ${prim.map((p) => `${schema.slotDefs[p.id].label}: ${Array.isArray(p.value) ? p.value.join(', ') : spokenValue(p.id, p.value)}`).join(' / ')}` });
    await say(`${readback}. 넣었습니다.${r.others.length ? ' 다른 내용은 화면에서 확인하세요.' : ''}`);
    vm.lastKey = q.key;
    updateChrome();
  }
}

// ---------- 외부 AI: 문장 다듬기 ----------
const POLISHABLE = new Set(['facts', 'circumstances', 'necessity', 'intro']);
let polishReview = null; // { key, raw, res }

const polishKey = (d, sec) => `${d}/${sec.id}`;
/** 섹션의 복사·표시용 글자. 적용한 AI 문장이 있고 입력이 그대로면 그것을 쓴다 */
function sectionText(d, plainSec) {
  const raw = finalizeParts(plainSec.text, 'label').map((p) => p.text).join('');
  const pol = cur().polished?.[polishKey(d, plainSec)];
  const text = pol && pol.base === raw ? pol.text : raw;
  return blankStyle === 'empty' ? text.replace(/\( (?!확인 필요)[^()]*?(?:\([^()]*\)[^()]*?)* \)/g, '(          )') : text;
}

function factsForAI(c) {
  const out = [];
  for (const [id, v] of Object.entries(c.slots)) {
    const def = schema.slotDefs[id];
    if (!def) continue;
    for (const e of rawEntries(v)) {
      if (e.source === 'unconfirmed') continue;
      const val = Array.isArray(e.value) ? e.value.join(', ') : String(e.value);
      if (!val.trim() || val.includes(PLACEHOLDER)) continue;
      out.push(`${def.label} [${SOURCE_LABELS[e.source] || e.source || ''}]: ${val}`);
    }
  }
  return out;
}

async function postJSON(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let j = {};
  try { j = await r.json(); } catch { /* 빈 응답 */ }
  if (!r.ok) throw new Error(j.error || `서버 오류 ${r.status}`);
  return j;
}

function draftSection(d, sec, plainSec) {
  const c = cur();
  const key = polishKey(d, sec);
  const raw = finalizeParts(plainSec.text, 'label').map((p) => p.text).join('');
  const pol = c.polished?.[key];
  const applied = pol && pol.base === raw;
  const box = h('div', { class: 'draft-sec' });
  const btns = [];
  if (ai.ok && POLISHABLE.has(sec.id)) {
    btns.push(h('button', { class: 'btn small', onclick: async (e) => {
      e.target.disabled = true; e.target.textContent = '✨ 다듬는 중…';
      try {
        const res = await postJSON('/api/ai/polish', { section: `${DOC_NAMES[d]} · ${sec.title}`, draft: raw, facts: factsForAI(c),
          transcripts: (c.transcripts || []).map((t) => t.text), offenses: makeOffenseNames(c), ref_date: localDate(new Date(c.createdAt || Date.now())) });
        if (!res.text) throw new Error('빈 응답');
        polishReview = { key, raw, res };
      } catch (err) { toast(`AI 다듬기 실패: ${err.message}`); }
      renderView();
    } }, '✨ AI로 다듬기'));
  }
  btns.push(h('button', { class: 'btn small', onclick: () => copyText(sectionText(d, plainSec)) }, '복사'));
  box.append(h('div', { class: 'row' }, h('h3', {}, sec.title), h('span', { class: 'spacer' }), ...btns));
  if (pol && !applied) {
    box.append(h('div', { class: 'muted', style: 'margin-bottom:4px' }, '입력이 바뀌어 전에 적용한 AI 문장을 쓰지 않습니다. 다시 다듬으세요.'));
  }
  if (applied) {
    box.append(h('div', { class: 'row', style: 'margin-bottom:4px' }, h('span', { class: 'pill ok' }, '✨ AI 다듬음 · 적용됨'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', onclick: () => { delete c.polished[key]; touch(); renderView(); } }, '원래 문장으로')));
    box.append(h('pre', { class: 'draft' }, sectionText(d, plainSec)));
  } else {
    box.append(draftText(sec.text));
  }
  if (polishReview?.key === key) box.append(polishCard(polishReview));
  return box;
}
function makeOffenseNames(c) {
  return makeOffenseList(c).map((o) => `${o.name} (${o.law?.name || ''} ${o.law?.article || ''})`);
}
function makeOffenseList(c) {
  return (c.offenses || []).map((id) => schema.offenses[id] || c.customOffenses?.[id]).filter(Boolean);
}

/** 원래 문장과 다듬은 문장 비교, 입력에 없던 표현 표시 */
function polishCard(pr) {
  const { res } = pr;
  const marks = res.warnings.filter((w) => w.text).map((w) => w.text);
  const pre = h('pre', { class: 'draft' });
  if (marks.length) {
    const re = new RegExp(marks.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    let last = 0, m;
    while ((m = re.exec(res.text))) { pre.append(res.text.slice(last, m.index), h('mark', { class: 'ai-new' }, m[0])); last = re.lastIndex; }
    pre.append(res.text.slice(last));
  } else pre.append(res.text);
  const ta = h('textarea', { rows: 5, style: 'display:none' }, res.text);
  ta.value = res.text;
  return h('div', { class: 'card hl ai-review' },
    h('div', { style: 'font-weight:800;margin-bottom:6px' }, '✨ AI가 다듬은 문장 — 확인 후 적용'),
    pre,
    res.warnings.length ? h('div', { class: 'rule block', style: 'margin:8px 0' },
      h('div', { style: 'font-weight:700' }, `입력에 없던 내용 ${res.warnings.length}건 — 노란 표시를 확인하세요`),
      h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, res.warnings.map((w) => h('li', {}, w.message)))) : h('div', { class: 'rule ok', style: 'margin:8px 0' }, '입력에 없던 숫자·표현을 찾지 못했습니다. 그래도 내용을 읽고 확인하세요.'),
    res.questions.length ? h('div', { class: 'rule warn', style: 'margin-bottom:8px' }, h('div', { style: 'font-weight:700' }, 'AI가 확인을 요청한 점'),
      h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, res.questions.map((q) => h('li', {}, q)))) : null,
    res.changes.length ? h('div', { class: 'muted', style: 'margin-bottom:8px' }, `바꾼 점: ${res.changes.join(' / ')}`) : null,
    ta,
    h('div', { class: 'q-actions' },
      h('button', { class: 'btn', onclick: () => { polishReview = null; renderView(); } }, '취소'),
      h('button', { class: 'btn small', onclick: (e) => { ta.style.display = ''; pre.style.display = 'none'; e.target.remove(); } }, '고쳐서 적용'),
      h('button', { class: 'btn primary', onclick: () => {
        const c = cur();
        c.polished = { ...(c.polished || {}), [pr.key]: { text: ta.value.trim(), base: pr.raw, model: res.model, at: Date.now() } };
        polishReview = null; touch(); toast('적용했습니다. 입력이 바뀌면 원래 문장으로 돌아갑니다'); renderView();
      } }, '적용')),
    h('div', { class: 'muted', style: 'margin-top:6px' }, `${res.model} · 외부 AI는 사실을 지어낼 수 있습니다. 반드시 읽고 적용하세요.`));
}

// ---------- 정황으로 죄명 찾기 ----------
let findText = '';
let findRes = null; // { source: 'ai'|'rule', candidates, questions, note }
const findSel = new Set();

function findOffenseCard() {
  const card = h('div', { class: 'card' }, h('h3', {}, '🔎 정황으로 죄명 찾기 (죄명을 모를 때)'),
    h('div', { class: 'muted', style: 'margin-bottom:6px' }, '언제·어디서·누가·누구에게·무엇을 했는지 말하거나 쓰세요. 죄명 후보와 빠진 구성요건을 알려 드립니다.'));
  const ta = h('textarea', { rows: 4, placeholder: '예) 오전 11시쯤 신정동 식당에서 손님이 종업원 얼굴을 주먹으로 두 대 때렸어', value: findText, oninput: (e) => { findText = e.target.value; } });
  card.append(asr.ok ? h('div', { class: 'row', style: 'margin-bottom:6px' }, micButton((t) => { findText = (findText ? `${findText}\n` : '') + t; renderView(); }, '🎤 말하기')) : null, ta,
    h('div', { class: 'q-actions' }, h('button', { class: 'btn primary', onclick: async (e) => {
      findText = ta.value.trim();
      if (!findText) return toast('정황을 말하거나 입력하세요');
      findSel.clear(); factsDraft = null;
      const rule = guessOffenses(findText);
      findRes = { source: 'rule', candidates: rule.map(ruleCandidate), questions: [], note: '' };
      if (ai.ok) {
        e.target.disabled = true; e.target.textContent = '✨ AI가 찾는 중…';
        try {
          const known = schema.index.offenses.map((id) => { const o = schema.offenses[id]; return { id, name: o.name, law: o.law.name, article: o.law.article, elements: (o.elements || []).map((x) => x.label) }; });
          const slots = Object.values(schema.slotDefs).filter((d) => /^(offense|victim|suspect)\./.test(d.id) && d.id !== 'offense.ids').map((d) => ({ id: d.id, label: d.label }));
          const r = await postJSON('/api/ai/offense', { narrative: findText, known, slots, hints: rule.map((g) => `${g.name || schema.offenses[g.id]?.name} — ${g.why}`) });
          if (r.candidates?.length) findRes = { source: 'ai', model: r.model, candidates: r.candidates, questions: r.questions || [], note: r.note || '' };
          else findRes.questions = r.questions || [];
        } catch (err) { toast(`AI 실패 — 규칙으로 찾은 결과를 보여 드립니다 (${err.message})`); }
      }
      findRes.candidates.forEach((cd, i) => { if (i === 0 || cd.confidence === 'high') findSel.add(i); });
      renderView();
    } }, ai.ok ? '✨ 죄명 찾기' : '죄명 찾기')));
  if (findRes) card.append(findResults());
  return card;
}

function ruleCandidate(g) {
  const o = g.id ? schema.offenses[g.id] : null;
  return { known_id: g.id, name: o ? o.name : g.name, law: o ? o.law.name : g.law, article: o ? o.law.article : g.article, confidence: 'mid', reason: `${g.why} (규칙으로 추정)`, elements: (o?.elements || []).map((e) => ({ label: e.label, met: null, evidence: '', slot: e.slots?.[0] || null, question: e.question || '' })), fact_template: '' };
}

function findResults() {
  const wrap = h('div', { style: 'margin-top:10px' });
  if (!findRes.candidates.length) {
    wrap.append(h('div', { class: 'rule warn' }, '해당하는 죄명을 찾지 못했습니다. 행위(무엇을 어떻게 했는지)를 더 구체적으로 말해 주세요.'));
    return wrap;
  }
  wrap.append(h('div', { class: 'muted', style: 'margin-bottom:6px' }, findRes.source === 'ai' ? `✨ AI(${findRes.model}) 판단 — 후보일 뿐입니다. 죄명과 조문은 경찰관이 확인하세요.` : '규칙으로 찾은 후보입니다 (AI 미사용). 죄명과 조문은 경찰관이 확인하세요.'));
  findRes.candidates.forEach((cd, i) => {
    const conf = { high: '가능성 높음', mid: '가능성 있음', low: '가능성 낮음' }[cd.confidence] || '';
    wrap.append(h('label', { class: 'cand' + (cd.confidence === 'high' ? ' sure' : '') },
      h('div', { class: 'cand-head' },
        h('input', { type: 'checkbox', checked: findSel.has(i) ? true : null, onchange: (e) => { e.target.checked ? findSel.add(i) : findSel.delete(i); } }),
        h('span', { class: 'cand-label' }, cd.name), h('span', { class: 'muted' }, `${cd.law} ${cd.article}`), conf ? h('span', { class: 'cand-why' }, conf) : null,
        cd.known_id ? null : h('span', { class: 'cand-why red' }, '등록 안 된 죄명 · 조문 확인')),
      cd.reason ? h('div', { class: 'muted' }, cd.reason) : null,
      cd.elements.length ? h('ul', { class: 'el-list' }, cd.elements.map((e) => h('li', { class: e.met === true ? 'met' : e.met === false ? 'unmet' : '' },
        `${e.met === true ? '✔' : e.met === false ? '✖' : '·'} ${e.label}`, e.evidence ? h('span', { class: 'muted' }, ` — ${e.evidence}`) : null,
        e.met !== true && e.question ? h('div', { class: 'muted' }, `→ ${e.question}`) : null))) : null));
  });
  if (findRes.questions.length) wrap.append(h('div', { class: 'rule warn' }, h('div', { style: 'font-weight:700' }, '확인할 점'), h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, findRes.questions.map((q) => h('li', {}, q)))));
  if (findRes.note) wrap.append(h('div', { class: 'muted' }, findRes.note));
  wrap.append(h('button', { class: 'btn block-w', style: 'margin-top:10px', onclick: async (e) => {
    const chosen = [...findSel].sort().map((i) => findRes.candidates[i]).filter(Boolean);
    if (!chosen.length) return toast('죄명을 하나 이상 고르세요');
    e.target.disabled = true; e.target.textContent = ai.ok ? '✨ 범죄사실 작성 중…' : '작성 중…';
    try { factsDraft = await makeFactsDraft(findText, chosen); } catch (err) { toast(`작성 실패: ${err.message}`); }
    renderView();
  } }, ai.ok ? '📝 고른 죄명으로 범죄사실 바로 작성 (✨ AI)' : '📝 고른 죄명으로 범죄사실 바로 작성'));
  if (factsDraft) wrap.append(factsDraftCard(factsDraft));
  const ARREST_DOCS = ['crime_facts', 'arrest_report', 'dispatch_report'];
  const isIncident = newDocs.has('incident_report') && !newDocs.has('arrest_report');
  wrap.append(h('div', { class: 'muted', style: 'margin:12px 0 6px' }, '피의자를 검거했습니까?'),
    h('div', { class: 'chips' },
      h('button', { type: 'button', class: 'chip' + (!isIncident ? ' on' : ''), onclick: () => { newDocs = new Set(ARREST_DOCS); renderView(); } }, '검거(체포) — 체포서·출동보고'),
      h('button', { type: 'button', class: 'chip' + (isIncident ? ' on' : ''), onclick: () => { newDocs = new Set(['incident_report']); renderView(); } }, '미검거 — 사건발생보고')));
  wrap.append(h('div', { class: 'muted', style: 'margin:10px 0 6px' }, `작성할 서류: ${[...newDocs].map((d) => DOC_NAMES[d]).join(', ') || '없음'}`),
    h('button', { class: 'btn primary block-w', onclick: () => {
      const chosen = [...findSel].sort().map((i) => findRes.candidates[i]).filter(Boolean);
      if (!chosen.length) return toast('죄명을 하나 이상 고르세요');
      if (!newDocs.size) return toast('아래 “새 사건”에서 서류를 하나 이상 고르세요');
      const ids = [], customs = {};
      for (const cd of chosen) {
        if (cd.known_id && schema.offenses[cd.known_id]) { ids.push(cd.known_id); continue; }
        const id = `custom_${cd.name.replace(/\s/g, '')}`;
        ids.push(id);
        customs[id] = customOffense(id, cd);
      }
      createCase(Object.keys(DOC_NAMES).filter((d) => newDocs.has(d)), ids, {}, undefined, customs);
      const nc = cur();
      nc.narrative = findText;
      if (newDocs.has('incident_report') && !newDocs.has('arrest_report')) nc.slots['case.suspect_status'] = { value: '불상(미검거)', source: 'observed' };
      // 정황 속 사실 중 범죄사실 구성요건에 해당하는 것은 바로 넣고(자동 입력 표시), 나머지는 확인 목록으로
      const rest = applyNarrative(nc);
      if (factsDraft) nc.narrativeFacts = { text: factsDraftText(factsDraft), model: factsDraft.model, basis: narrativeBasis(nc), at: Date.now() };
      touch();
      factsDraft = null;
      speakText = findText; speakOpen = !!rest.length;
      speakCands = rest.length ? rest : null;
      findText = ''; findRes = null; findSel.clear(); factsDraft = null;
      go('ask');
    } }, '고른 죄명으로 사건 만들기 →'));
  return wrap;
}

/** 등록되지 않은 죄명: AI 가 준 구성요건·문장 틀을 쓰고, 없으면 일반 틀 */
function customOffense(id, cd) {
  const els = cd.elements.filter((e) => e.slot && schema.slotDefs[e.slot]).map((e, i) => ({ id: `el${i}`, label: e.label, slots: [e.slot], question: e.question || `${e.label}에 해당하는 사실은 무엇입니까?` }));
  if (!els.some((e) => e.slots.includes('offense.method'))) els.unshift({ id: 'act', label: `${cd.name}의 행위`, slots: ['offense.method'], question: `피의자가 구체적으로 무엇을 어떻게 했습니까? (${cd.name}의 구성요건에 맞게)` });
  return {
    id, name: cd.name, custom: true, law: { name: cd.law || '형법', article: cd.article || '확인 필요', verify: true },
    flags: {}, elements: els,
    fact_template: cd.fact_template || `피의자는 {offense.occurred_at:범행 일시}경 {offense.place:범행 장소}에서 {offense.motive} {offense.method:${cd.name}의 범행 행위 — 문장 끝까지 적으세요}.`,
  };
}

// ---------- 정황 → 범죄사실 바로 작성 ----------
let factsDraft = null; // { intro, items:[{label, offense, law, text, missing, warnings}], questions, model }

async function makeFactsDraft(narrative, chosen) {
  const offenses = chosen.map((cd) => ({ name: cd.name, law: cd.law, article: cd.article }));
  if (ai.ok) {
    const r = await postJSON('/api/ai/facts', { narrative, offenses, facts: [], ref_date: localDate(new Date()) });
    if (r.items?.length) return r;
  }
  return ruleFactsDraft(narrative, chosen);
}

/** AI 없이: 말한 정황을 항목으로 나눠 죄명별 문장 틀에 넣는다 */
function ruleFactsDraft(narrative, chosen) {
  const slots = {};
  for (const x of classifyNarrative(narrative, { now: new Date() })) {
    const def = schema.slotDefs[x.id];
    if (!def || x.id === '_note') continue;
    const entry = { value: x.value, source: x.source || defaultSource(x.id) };
    if (def.type === 'list:text') slots[x.id] = [...(slots[x.id] || []), entry];
    else if (!slots[x.id]) slots[x.id] = entry;
  }
  const items = chosen.map((cd, i) => {
    const id = cd.known_id && schema.offenses[cd.known_id] ? cd.known_id : `custom_${cd.name.replace(/\s/g, '')}`;
    const customs = schema.offenses[id] ? {} : { [id]: customOffense(id, cd) };
    const tmp = { documents: ['crime_facts'], offenses: [id], customOffenses: customs, slots };
    const sec = render(schema, tmp).crime_facts.sections.find((x) => x.id === 'facts');
    return { label: '가나다라마바'[i], offense: cd.name, law: `${cd.law} ${cd.article}`, text: finalizeParts(sec.text, 'label').map((p) => p.text).join(''), missing: [], warnings: [] };
  });
  const tmp = { documents: ['crime_facts'], offenses: [], slots };
  const intro = finalizeParts(render(schema, tmp).crime_facts.sections.find((x) => x.id === 'intro')?.text || '', 'label').map((p) => p.text).join('') || '피의자는 ( 피의자 성명·생년월일·주거 )이다.';
  return { intro, items, questions: ['AI 없이 규칙으로 만든 문장입니다. 구성요건에 맞는 법률 문체(예: “이를 횡령하였다”)는 직접 다듬거나 AI 를 켜세요.'], model: '' };
}

function factsDraftText(fd) {
  const multi = fd.items.length > 1;
  return [fd.intro, ...fd.items.map((it) => (multi ? `${it.label}. ${it.offense}${it.law ? ` (${it.law})` : ''}\n${it.text}` : it.text))].filter(Boolean).join('\n\n');
}

/** ( 빈칸 ) 을 노랗게 */
function highlightBlanks(text, extraMarks = []) {
  const pre = h('pre', { class: 'draft' });
  const marks = extraMarks.filter(Boolean).map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(\\( [^()]*? \\))${marks.length ? `|(${marks.join('|')})` : ''}`, 'g');
  let last = 0, m;
  while ((m = re.exec(text))) {
    pre.append(text.slice(last, m.index), m[1] ? h('span', { class: 'blank' }, m[0]) : h('mark', { class: 'ai-new' }, m[0]));
    last = re.lastIndex;
  }
  pre.append(text.slice(last));
  return pre;
}

function factsDraftCard(fd) {
  const text = factsDraftText(fd);
  const warns = fd.items.flatMap((it) => it.warnings || []);
  const nBlank = (text.match(/\( [^()]*? \)/g) || []).length;
  return h('div', { class: 'card hl ai-review' },
    h('div', { class: 'row' }, h('div', { style: 'font-weight:800' }, '📝 범죄사실 초안'), h('span', { class: 'spacer' }),
      h('button', { class: 'btn small', onclick: () => copyText(text) }, '복사')),
    h('div', { class: 'muted', style: 'margin:4px 0' }, `${fd.model ? `✨ ${fd.model}` : '규칙'} · 빈칸 ${nBlank}개 · 말한 정황에 없는 사실은 ( )로 남겼습니다.`),
    highlightBlanks(text, warns.map((w) => w.text)),
    warns.length ? h('div', { class: 'rule block', style: 'margin:8px 0' }, h('div', { style: 'font-weight:700' }, `정황에 없던 내용 ${warns.length}건 — 노란 표시를 확인하세요`),
      h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, warns.map((w) => h('li', {}, w.message)))) : null,
    fd.items.some((it) => it.missing?.length) ? h('div', { class: 'rule warn', style: 'margin:8px 0' }, h('div', { style: 'font-weight:700' }, '빠진 구성요건'),
      h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, fd.items.filter((it) => it.missing?.length).map((it) => h('li', {}, `${it.label}. ${it.offense}: ${it.missing.join(', ')}`)))) : null,
    fd.questions?.length ? h('div', { class: 'muted' }, h('div', { style: 'font-weight:700' }, '확인할 점'), h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, fd.questions.map((q) => h('li', {}, q)))) : null,
    h('div', { class: 'muted', style: 'margin-top:6px' }, '아래 [고른 죄명으로 사건 만들기]를 누르면 이 초안도 사건에 함께 저장됩니다.'));
}

// ---------- 사건 정황 (수정 가능) → 구성요건 자동 입력 → 범죄사실 ----------
let narrEdit = false;
let narrBusy = false;

/** 범죄사실에 쓰이는 칸 (구성요건·육하원칙·피해·피의자 인상착의) */
function factSlots(c) {
  const set = new Set(['offense.occurred_at', 'offense.place', 'offense.method', 'offense.target', 'offense.motive', 'offense.result', 'offense.weapon',
    'victim.name', 'victim.injury', 'suspect.name', 'suspect.description', 'suspect.flight', 'statements.victim', 'statements.witness', 'investigation.leads']);
  for (const o of makeOffenseList(c)) for (const el of o.elements || []) el.slots.forEach((x) => set.add(x));
  return set;
}

/**
 * 정황을 분석해 범죄사실 칸은 바로 넣는다 (auto 표시). 경찰관이 직접 넣은 값은 덮어쓰지 않는다.
 * 정황을 고쳐 다시 분석하면 전에 자동으로 넣은 값은 지우고 다시 넣는다.
 * 반환: 범죄사실 칸이 아닌 후보 (확인 목록용)
 */
function applyNarrative(c) {
  // 전에 자동으로 넣은 값 지우기
  for (const [id, v] of Object.entries(c.slots)) {
    if (Array.isArray(v)) { const keep = v.filter((e) => !e.auto); if (keep.length) c.slots[id] = keep; else delete c.slots[id]; }
    else if (v?.auto) delete c.slots[id];
  }
  if (!c.narrative?.trim()) return [];
  const cands = classifyNarrative(c.narrative, { now: new Date(c.createdAt || Date.now()) });
  const fs = factSlots(c);
  const docSlots = new Set(documentSlots(makeCtx(schema, c)));
  const rest = [];
  for (const x of cands) {
    const def = schema.slotDefs[x.id];
    if (!def || x.id === '_note') { if (x.id === '_note') rest.push(x); continue; }
    if (!docSlots.has(x.id) && !fs.has(x.id)) continue; // 이 사건 서류에 없는 칸(예: 미검거 사건의 체포 항목)은 버린다
    if (!fs.has(x.id) || x.conflict) { rest.push(x); continue; }
    const entry = { value: x.value, source: x.source || defaultSource(x.id), quote: x.sentence, auto: true };
    if (def.type === 'list:text') {
      const list = Array.isArray(c.slots[x.id]) ? c.slots[x.id] : [];
      if (!list.some((e) => e.value === x.value)) c.slots[x.id] = [...list, entry];
    } else if (!isFilled(c, x.id)) {
      c.slots[x.id] = entry;
    }
  }
  return rest;
}

const narrativeBasis = (c) => JSON.stringify([c.narrative || '', factsForAI(c), c.offenses]);

function narrativeCard(c) {
  const card = h('div', { class: 'card speak' });
  if (!narrEdit) {
    const nAuto = Object.values(c.slots).flatMap((v) => (Array.isArray(v) ? v : [v])).filter((e) => e?.auto).length;
    appendAll(card, h('div', { class: 'row' },
      h('div', { style: 'flex:1;min-width:0' },
        h('div', { style: 'font-weight:800' }, '📋 사건 정황'),
        c.narrative ? h('div', { class: 'muted narr-preview' }, c.narrative) : h('div', { class: 'muted' }, '정황을 말하거나 쓰면 범죄사실 항목에 바로 넣습니다.'),
        nAuto ? h('div', { class: 'muted', style: 'margin-top:4px' }, `정황에서 자동 입력한 항목 ${nAuto}개 (🗣 표시) — 정황을 고치면 다시 맞춰집니다`) : null),
      h('button', { class: 'btn small', onclick: () => { narrEdit = true; renderView(); } }, c.narrative ? '수정' : '쓰기')));
    return card;
  }
  const ta = h('textarea', { rows: 6, placeholder: '예) 피해자가 직불카드를 분실하였다. 습득한 피의자가 편의점에서 물건을 구입하면서 사용하였다.' });
  ta.value = c.narrative || '';
  appendAll(card, h('div', { style: 'font-weight:800;margin-bottom:6px' }, '📋 사건 정황 수정'),
    h('div', { class: 'muted', style: 'margin-bottom:6px' }, '저장하면 정황을 다시 분석해 범죄사실 항목을 맞춥니다. 직접 입력한 값은 바꾸지 않습니다.'),
    asr.ok ? h('div', { class: 'row', style: 'margin-bottom:6px' }, micButton((t) => { ta.value = (ta.value ? `${ta.value}\n` : '') + t; }, '🎤 이어서 말하기')) : null,
    ta,
    h('div', { class: 'q-actions' },
      h('button', { class: 'btn', onclick: () => { narrEdit = false; renderView(); } }, '취소'),
      h('button', { class: 'btn primary', onclick: () => {
        c.narrative = ta.value.trim();
        const rest = applyNarrative(c);
        narrEdit = false;
        touch();
        const others = rest.filter((x) => x.id !== '_note');
        if (others.length) { speakText = c.narrative; speakCands = rest; speakOpen = true; }
        toast(others.length ? `정황을 반영했습니다. 다른 항목 ${others.length}개는 확인 후 저장하세요` : '정황을 반영했습니다');
        if (others.length && view !== 'ask') go('ask'); else renderView();
      } }, '저장하고 다시 분석')));
  return card;
}

/** 정황 + 입력 사항을 종합한 범죄사실 (AI). 정황·입력이 바뀌면 다시 작성하라고 표시 */
function narrativeFactsCard(c) {
  const nf = c.narrativeFacts;
  if (!nf && !c.narrative) return h('div');
  const stale = nf && nf.basis !== narrativeBasis(c);
  const card = h('div', { class: 'card hl' });
  const rewrite = async (e) => {
    if (narrBusy) return;
    narrBusy = true; e.target.disabled = true; e.target.textContent = '✨ 작성 중…';
    try {
      const offenses = makeOffenseList(c).map((o) => ({ name: o.name, law: o.law?.name || '', article: o.law?.article || '' }));
      const facts = factsForAI(c);
      const r = await postJSON('/api/ai/facts', { narrative: c.narrative || '', offenses, facts, ref_date: localDate(new Date(c.createdAt || Date.now())) });
      if (!r.items?.length) throw new Error('빈 응답');
      c.narrativeFacts = { text: factsDraftText(r), model: r.model, basis: narrativeBasis(c), at: Date.now(), warnings: r.items.flatMap((it) => it.warnings || []).map((w) => w.text), questions: r.questions || [], notes: r.notes || [] };
      touch();
    } catch (err) { toast(`작성 실패: ${err.message}`); }
    narrBusy = false;
    renderView();
  };
  appendAll(card, h('div', { class: 'row' }, h('div', { style: 'font-weight:800;font-size:17px' }, '📝 정황 + 입력 사항으로 작성한 범죄사실'), h('span', { class: 'spacer' }),
    ai.ok ? h('button', { class: 'btn small', onclick: rewrite }, nf ? '✨ 다시 작성' : '✨ 작성') : null,
    nf ? h('button', { class: 'btn small', onclick: () => copyText(nf.text) }, '복사') : null,
    nf ? confirmButton('지우기', () => { delete c.narrativeFacts; touch(); renderView(); }) : null));
  if (!nf) {
    appendAll(card, h('div', { class: 'muted' }, ai.ok ? '[✨ 작성]을 누르면 정황과 지금까지 입력한 사항을 모두 넣어 죄명별 범죄사실을 씁니다.' : '외부 AI가 꺼져 있습니다. 아래 서류별 초안이 정황과 입력 사항으로 만들어집니다.'));
    return card;
  }
  if (stale) appendAll(card, h('div', { class: 'rule warn', style: 'margin:6px 0' }, '정황이나 입력 사항이 바뀌었습니다. [✨ 다시 작성]을 누르면 반영됩니다.'));
  appendAll(card, h('div', { class: 'muted', style: 'margin:4px 0' }, `${nf.model ? `✨ ${nf.model}` : '규칙'} · 정황과 입력 사항만 사용 · ( )는 채워야 할 구성요건`),
    highlightBlanks(nf.text, nf.warnings || []),
    nf.warnings?.length ? h('div', { class: 'rule block', style: 'margin-top:6px' }, `입력에 없던 표현 ${nf.warnings.length}건(노란 표시) — 확인하세요`) : null,
    nf.notes?.length ? h('div', { class: 'muted', style: 'margin-top:6px' }, h('div', { style: 'font-weight:700' }, '범죄사실에 넣지 않은 정황 (수사보고에 활용)'), h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, nf.notes.map((q) => h('li', {}, q)))) : null,
    nf.questions?.length ? h('div', { class: 'muted', style: 'margin-top:6px' }, h('div', { style: 'font-weight:700' }, '확인할 점'), h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, nf.questions.map((q) => h('li', {}, q)))) : null);
  return card;
}

function appendAll(el, ...xs) { el.append(...xs.filter((x) => x != null && x !== false)); }

function localDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

// ---------- 진술 다듬기 (피해자·목격자·피의자 진술을 자연스러운 진술 요지로) ----------
const STMT_SLOTS = [['statements.victim', 'statement:victim', '피해자'], ['statements.witness', 'statement:witness', '목격자'],
  ['statements.suspect', 'statement:suspect', '피의자'], ['statements.suspect_favorable', 'statement:suspect', '피의자(유리한 주장)']];
let stmtReview = null; // { id, idx, raw, res }
let stmtBusy = false;
const entriesOf = (c, id) => (c.slots[id] == null ? [] : Array.isArray(c.slots[id]) ? c.slots[id] : [c.slots[id]]);
const looksSpoken = (t) => /(?:했|었|았|겠|샀|왔|갔)어|가지고|그런데|거든|잖아|는데\s*$|요\.?$|어\.?$/.test(t);

function statementsCard(c) {
  const rows = [];
  for (const [id, role, label] of STMT_SLOTS) {
    entriesOf(c, id).forEach((e, idx) => {
      if (e.source === 'unconfirmed' || !String(e.value || '').trim()) return;
      rows.push({ id, role, label, idx, e });
    });
  }
  if (!rows.length) return h('div');
  const card = h('div', { class: 'card' }, h('div', { style: 'font-weight:800;margin-bottom:4px' }, '🗣 진술 다듬기'),
    h('div', { class: 'muted', style: 'margin-bottom:6px' }, '말한 그대로 적힌 진술을 내용은 그대로 두고 자연스러운 문장으로 정리합니다. 확인 후 [적용]해야 바뀝니다.'));
  for (const r of rows) {
    const reviewing = stmtReview && stmtReview.id === r.id && stmtReview.idx === r.idx;
    const ask = async (btn) => {
      if (stmtBusy) return;
      const raw = r.e.raw || String(r.e.value);
      if (!ai.ok) { stmtReview = { id: r.id, idx: r.idx, raw, res: { text: tidyStatement(raw), changes: ['규칙으로 말끝·군더더기만 정리 (외부 AI 꺼짐)'], questions: [], warnings: [], model: '규칙' } }; renderView(); return; }
      stmtBusy = true; btn.disabled = true; btn.textContent = '✨ 다듬는 중…';
      try {
        const res = await postJSON('/api/ai/statement', { text: raw, role: r.role, ref_date: localDate(new Date(c.createdAt || Date.now())) });
        if (!res.text) throw new Error('빈 응답');
        stmtReview = { id: r.id, idx: r.idx, raw, res };
      } catch (err) { toast(`진술 다듬기 실패: ${err.message}`); }
      stmtBusy = false; renderView();
    };
    const row = h('div', { class: 'stmt-row' },
      h('div', { class: 'row' }, h('b', {}, r.label), r.e.tidied ? h('span', { class: 'muted' }, ` · 다듬음(${r.e.tidied})`) : looksSpoken(String(r.e.value)) ? h('span', { class: 'muted' }, ' · 말투 그대로') : null,
        h('span', { class: 'spacer' }), reviewing ? null : h('button', { class: 'btn small', onclick: (ev) => ask(ev.target) }, ai.ok ? '✨ 다듬기' : '정리')),
      h('div', { class: 'quote' }, String(r.e.value)),
      r.e.raw && r.e.raw !== r.e.value ? h('details', {}, h('summary', { class: 'muted' }, '원래 말'), h('div', { class: 'muted' }, r.e.raw)) : null);
    if (reviewing) row.append(stmtReviewBox(c, r));
    card.append(row);
  }
  return card;
}

function stmtReviewBox(c, r) {
  const { res, raw } = stmtReview;
  const ta = h('textarea', { rows: 4 });
  ta.value = res.text;
  const list = (title, xs, cls) => (xs?.length ? h('div', { class: cls, style: 'margin-top:6px' }, h('div', { style: 'font-weight:700' }, title), h('ul', { style: 'margin:4px 0 0 18px;padding:0' }, xs.map((x) => h('li', {}, x)))) : null);
  return h('div', { class: 'ai-review', style: 'margin-top:8px' },
    h('div', { class: 'muted' }, '다듬은 진술 (고칠 수 있음)'),
    highlightBlanks(res.text, (res.warnings || []).map((w) => w.text)),
    ta,
    list(`입력에 없던 내용·빠진 내용 ${res.warnings?.length || 0}건`, (res.warnings || []).map((w) => w.message), 'rule block'),
    list('바꾼 점', res.changes, 'muted'),
    list('확인할 점', res.questions, 'rule warn'),
    h('div', { class: 'q-actions' },
      h('button', { class: 'btn', onclick: () => { stmtReview = null; renderView(); } }, '취소'),
      h('button', { class: 'btn primary', onclick: () => {
        const e = entriesOf(c, r.id)[r.idx];
        if (!e) { stmtReview = null; renderView(); return; }
        e.raw = e.raw || raw;
        e.value = ta.value.trim();
        e.tidied = res.model;
        delete e.auto; // 경찰관이 확인한 값 → 정황을 다시 분석해도 유지
        stmtReview = null; touch(); toast('진술을 바꿨습니다. 원래 말은 [원래 말]에 남아 있습니다'); renderView();
      } }, '적용')),
    h('div', { class: 'muted', style: 'margin-top:4px' }, `${res.model} · 진술자의 말이 바뀌지 않았는지 꼭 읽고 적용하세요.`));
}
