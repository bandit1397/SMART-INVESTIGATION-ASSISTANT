// SIS 규칙 기반 분류기 v0.1 — AI 없이, 휴대폰에서 바로 동작.
// 경찰관이 말한(또는 입력한) 구어체 설명 → 사건 슬롯 '후보'.
// 후보는 자동 저장하지 않는다. 화면에서 경찰관이 확인·선택한 것만 반영된다.
//
//   classifyNarrative(text, {now})            한 번에 말하기
//   classifyAnswer(text, slotIds, {now, anchor, slotDefs})  질문별 답변 (+ 다른 항목 후보)

const RIGHTS_ALL = ['범죄사실 요지', '체포 이유', '변호인 선임권', '변명 기회', '진술거부권'];
const KNUM = { 열두: 12, 열한: 11, 열: 10, 아홉: 9, 여덟: 8, 일곱: 7, 여섯: 6, 다섯: 5, 네: 4, 세: 3, 두: 2, 한: 1 };
const HOUR = '(\\d{1,2}|열두|열한|열|아홉|여덟|일곱|여섯|다섯|네|세|두|한)';
const TIME_RE = new RegExp(`(오늘|어제|어젯밤|그저께)?\\s*(오전|오후|새벽|아침|낮|저녁|밤)?\\s*${HOUR}\\s*시\\s*(?:(\\d{1,2})\\s*분|(반))?\\s*(?:경|쯤|께)?`, 'g');
const CLOCK_RE = /(\d{1,2}):(\d{2})/g;
const MIN_ONLY_RE = /(^|[^\d시\s]\s*|\s)(\d{1,2})\s*분(?!\s*(?:간|동안|뒤|후|정도|가량|만에|쯤 ?뒤|넘게|이상|이내))/g;
const REL_RE = /(\d{1,2})\s*분\s*(?:뒤|후|만에)/g;

// 시각이 어느 항목의 시각인지: 시각 뒤(없으면 앞)에 오는 핵심어. 앞에 있을수록 우선.
const TIME_KEYS = [
  ['report.dispatch_ordered_at', /지령/],
  ['report.arrived_at', /도착/],
  ['rights.notified_at', /미란다|권리\s*고지|권리를\s*고지|고지했/],
  ['arrest.arrested_at', /체포|붙잡|검거/],
  ['post.notified_at', /통지|가족.{0,4}연락/],
  ['report.received_at', /신고|접수/],
  ['offense.occurred_at', /폭행|때리|때렸|때려|싸우|싸움|행패|소란|난동|침입|들어가|들어왔|부수|부쉈|깨뜨|던지|주정|훔치|훔쳐|훔쳤|가져갔|속여|속였|협박/],
];

const ROLE = '피해자|목격자|피의자|가해자|신고자|행인|점원|직원|주인|사장|업주|이웃|옆집 사람|옆집 주민|경비원?|손님 ?[가-힣]{0,3}';
const ROLE_SOURCE = (r) => {
  if (/피해자/.test(r)) return 'statement:victim';
  if (/피의자|가해자/.test(r)) return 'statement:suspect';
  if (/신고자/.test(r)) return 'statement:reporter';
  return 'statement:witness';
};
const ROLE_SLOT = { 'statement:victim': 'statements.victim', 'statement:witness': 'statements.witness', 'statement:suspect': 'statements.suspect' };
const STATEMENT_RE = new RegExp(`(${ROLE})(?:가|는|도|이|은|께서|분이|분은)?\\s+["“']?(.+?(?:다|라|요|어|야|지))["”']?\\s*(?:라고|고)\\s*(?:진술|말|했|하더|그러|함|얘기|주장)`, 'g');
const POST_STMT_RE = new RegExp(`(.+?(?:다|라))고\\s*(${ROLE})(?:가|는|도|이|은|께서)?\\s*(?:진술|말|얘기|그러|주장)`, 'g');
const HEARSAY_RE = new RegExp(`(${ROLE})(?:가|는|도|이|은)?\\s+(.+?)(았|었|였|했)대`, 'g');

const ACT = /때리|때렸|때려|폭행했|폭행하|밀쳤|밀쳐|밀어|걷어차|걷어찼|발로 찼|멱살|던지|던졌|부수|부쉈|깨뜨|깼|욕하|욕을|욕설|소리 ?지르|소리를 지르|주정|행패|난동|침입|들어가|들어왔|훔치|훔쳐|훔쳤|가져갔|가지고 나갔|들고 나갔|속여|속였|죽여 버|죽인다|협박/;
const INJURY = /코피|출혈|피를|피가|상처|멍이|멍들|부어|부종|골절|찢어|열상|다쳤|다친/;

// ---------------------------------------------------------------- 문장 다듬기
const LEAD = /^(?:그리고|그래서|근데|그런데|그러니까|그러고|그래가지고|그러더니|아까|막|일단|어|음|아)\s+/;
const SUBJ = /^(?:내가|제가|우리가|저희가|저는|나는)\s+/;
const ENDINGS = [
  [/했었어$/, '하였었다'], [/했어요?$/, '하였다'], [/했고$/, '하였다'], [/했는데$/, '하였다'], [/했으며$/, '하였다'], [/했다$/, '하였다'],
  [/했대$/, '하였다고 함'], [/었대$/, '었다고 함'], [/았대$/, '았다고 함'], [/였대$/, '였다고 함'],
  [/봤어$/, '보았다'], [/봤다$/, '보았다'], [/봤고$/, '보았다'], [/갔어$/, '갔다'], [/갔고$/, '갔다'], [/왔어$/, '왔다'], [/왔고$/, '왔다'],
  [/(았|었|였)어요?$/, '$1다'], [/(았|었|였)고$/, '$1다'], [/(았|었|였)는데$/, '$1다'], [/(았|었|였)더니$/, '$1다'],
  [/있어$/, '있다'], [/없어$/, '없다'], [/거야$/, '것이다'], [/이야$/, '이다'], [/해서$/, '하였다'], [/하니까$/, '하였다'], [/라니까$/, '라고 하였다'],
  [/하고$/, '하였다'], [/해$/, '함'],
];
/** 행위 표현 정리: 음성 인식 오타·횟수 표기 ('두 대' → '2회', '주목으로' → '주먹으로') */
const KCOUNT = { 한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10 };
export function normalizeAct(s) {
  return String(s)
    .replace(/주목으로/g, '주먹으로').replace(/주목을/g, '주먹을')
    .replace(/(한|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\s*(?:대|번|차례)(?![가-힣])/g, (m, k) => `${KCOUNT[k]}회`)
    .replace(/(\d+)\s*(?:번|차례)(?![가-힣])/g, '$1회')
    .replace(/때리고\s*(?=폭행)/g, '때려 ')
    .replace(/\s{2,}/g, ' ').trim();
}

/** '피해자는 음식점 종업원으로 이름은 김미숵 20대 나이 20살' → { name, age, job, text: '김미숵(20세, 음식점 종업원)' } */
export function victimInfo(t) {
  const name = /(?:이름은|이름이|성명은|성명이)\s*([가-힣]{2,4})(?=\s|이고|이며|입니다|이에요|예요|,|$)/.exec(t)?.[1]
    || /피해자(?:는|가|인)?\s+([가-힣]{2,4})(?:\s*씨)?(?:\(|,|\s+\d)/.exec(t)?.[1];
  if (!name || /^(피해자|피의자|음식점|종업원|손님)$/.test(name)) return null;
  const age = /(?:나이(?:는|가)?\s*)?(\d{1,3})\s*(?:살|세)/.exec(t)?.[1];
  const job = /피해자(?:는|가)\s+((?:(?!피해자)[가-힣 ]){2,15}?)(?:으로|로|이고|이며|인데)\s+(?:이름|성명|나이)/.exec(t)?.[1]?.trim();
  const extra = [age && `${age}세`, job].filter(Boolean).join(', ');
  return { name, age, job, text: extra ? `${name}(${extra})` : name };
}

/** 정황으로 죄명 추정 (AI 가 없을 때). id 가 있으면 등록된 죄명, 없으면 이름·조문만 */
const OFFENSE_RULES = [
  { id: 'injury', re: /(때리|때렸|때려|폭행|밀쳐|밀어|걷어차|발로\s*차|멱살).*(피가|출혈|코피|골절|부러|찢어|멍|다쳐|다쳤|부상|상처|전치|진단)|(피가|출혈|코피|골절|부러|찢어|다쳐|다쳤|부상|상처).*(때리|때렸|때려|폭행|밀쳐|걷어차)/, why: '폭행 + 상처' },
  { id: 'assault', re: /때리|때렸|때려|폭행|밀치|밀쳐|멱살|뺨|걷어차|발로\s*차|주먹|침을\s*뱉/, why: '신체에 대한 유형력' },
  { id: 'obstruction', re: /(영업|업무|장사|계산대|손님).{0,25}(방해|못\s*하|나가|난동|행패|소란)|난동|행패/, why: '업무·영업 방해' },
  { id: 'property_damage', re: /부수|부쉈|깨뜨|깨트|깨졌|파손|부서|망가뜨|찢었|발로\s*차서\s*(?:문|유리|차)/, why: '물건 파손' },
  { id: 'trespass', re: /(집|주거|방|현관|건물|사무실|가게).{0,12}(들어와|들어갔|들어가|침입)|무단\s*(?:으로\s*)?(?:들어|침입)/, why: '허락 없이 들어감' },
  { id: 'minor_drunken_disorder', re: /(술|취한|취해).{0,30}(주정|소란|시끄럽|고성|소리\s*지르)/, why: '술 취해 소란' },
  { name: '절도', law: '형법', article: '제329조', re: /훔치|훔쳐|훔쳤|절취|몰래.{0,12}(가져|들고|넣)|계산\s*(?:을\s*)?(?:안|않)\s*하고.{0,10}(나가|가져)/, why: '남의 물건을 몰래 가져감' },
  { name: '점유이탈물횡령', law: '형법', article: '제360조 제1항', re: /(분실|잃어버린|잃어버려|흘린|떨어뜨린|주운|주워|습득).{0,40}(가져|가지고|사용|썼|챙|팔|안\s*돌려|신고\s*(?:안|하지))|(주운|주워|습득한|습득하여)/, why: '잃어버린 물건을 주워 돌려주지 않음' },
  { name: '여신전문금융업법위반', law: '여신전문금융업법', article: '제70조 제1항 제3호(조문 확인)', re: /(분실|잃어버린|도난|훔친|주운|주워|습득).{0,60}(신용카드|체크카드|직불카드|카드).{0,60}(사용|썼|결제|긁|구입|샀)|(신용카드|체크카드|직불카드|카드).{0,20}(분실|잃어버|도난).{0,80}(사용|썼|결제|긁|구입|샀)/, why: '분실·도난 카드 사용' },
  { name: '사기', law: '형법', article: '제347조 제1항', re: /(분실|잃어버린|도난|훔친|주운|주워|습득|남의).{0,60}카드.{0,60}(사용|썼|결제|긁|구입|샀)|(신용카드|체크카드|직불카드|카드).{0,20}(분실|잃어버|도난).{0,80}(구입|샀|결제)|속여|속이|속였|거짓말.{0,12}(돈|받|빌려)|먹튀|무전취식|돈.{0,6}(?:안|않)\s*내|돈\s*없이.{0,8}(먹|마시)/, why: '속여서 재물·이익을 얻음' },
  { name: '협박', law: '형법', article: '제283조 제1항', re: /죽여|죽인다|죽이겠|가만\s*안\s*둬|가만두지|협박|해치겠|불\s*지르겠/, why: '해악을 알림' },
  { name: '모욕', law: '형법', article: '제311조', re: /(사람들|손님들|여러\s*사람|공개|공연히).{0,25}(욕|모욕)|(욕|모욕).{0,25}(사람들|손님들|여러\s*사람)/, why: '여러 사람 앞에서 욕설' },
  { name: '공무집행방해', law: '형법', article: '제136조 제1항', re: /(경찰|경찰관|순경|경장|경사|구급대원).{0,15}(때리|때렸|폭행|밀치|밀쳐|발로|침을|멱살|걷어차)/, why: '직무 중 공무원에 대한 폭행' },
];
export function guessOffenses(text) {
  const t = String(text || '');
  const out = [];
  for (const r of OFFENSE_RULES) {
    if (!r.re.test(t)) continue;
    if (r.id === 'assault' && out.some((o) => o.id === 'injury')) continue; // 상처가 있으면 상해 우선
    out.push({ id: r.id || null, name: r.name || null, law: r.law || '', article: r.article || '', why: r.why });
  }
  return out;
}

/** 범행 방법 칸: 피해자 인적사항·장소 앞부분과 끝의 죄명 동사를 덜어낸다 ('…20살에게 주먹으로 얼굴을 2회 때려 폭행하였다' → '주먹으로 얼굴을 2회 때려') */
const ACT_STEM = /(때리|때려|때렸|걷어차|걷어찼|발로\s*차|밀치|밀쳐|밀쳤|던지|던져|던졌|부수|부숴|부쉈|훔치|훔쳐|훔쳤|깨뜨리|깨뜨려|깨뜨렸|찌르|찔러|찔렀|할퀴|물어|잡아당기|잡아당겨)/;
const ACT_CONNECT = { 때리: '때려', 때렸: '때려', 걷어찼: '걷어차', 밀치: '밀쳐', 밀쳤: '밀쳐', 던지: '던져', 던졌: '던져', 부수: '부숴', 부쉈: '부숴', 훔치: '훔쳐', 훔쳤: '훔쳐', 깨뜨리: '깨뜨려', 깨뜨렸: '깨뜨려', 찌르: '찔러', 찔렀: '찔러', 잡아당기: '잡아당겨' };
export function methodOnly(s) {
  let t = normalizeAct(s);
  // '…다고 피해자가 진술하였다' 같은 진술 표현 제거
  t = t.replace(/(?:다|라)고\s*(?:피해자|목격자|신고자|행인)[가-힣]{0,2}\s*(?:진술|말|얘기|그러)[가-힣]*$/, '다');
  // 앞부분 덜어내기: '…20살에게 주먹으로' → '주먹으로', 아니면 '…에서 ' 앞의 장소
  const i = t.lastIndexOf('에게 ');
  if (i > 0 && i < t.length - 6) t = t.slice(i + 3);
  else t = t.replace(/^.{0,40}?에서\s+/, '');
  // 주어 제거: '모르는 남자가 …', '피의자가 …'
  t = t.replace(/^(?:모르는|처음\s*보는|낯선)?\s*(?:남자|여자|남성|여성|사람|피의자|가해자|손님)(?:가|이|는)\s+/, '');
  // 피해자 인적사항은 '피해자의'로
  t = t.replace(/피해자\s+[가-힣]{2,4}(?:\s*\(?\d{1,3}\s*(?:살|세)\)?)?\s*의\s/, '피해자의 ');
  // 첫 행위 동사까지만 ('때리고 지하철역 쪽으로 도망갔다' → '때려')
  const m = ACT_STEM.exec(t);
  if (m) {
    const stem = m[1].replace(/\s/g, '');
    return (t.slice(0, m.index) + (ACT_CONNECT[stem] || m[1])).replace(/\s{2,}/g, ' ').trim();
  }
  return t.replace(/\s*(?:하여|하고)?\s*폭행(?:하였다|했다|했어|함)\.?$/, '').replace(/때리고$/, '때려').trim();
}

export function formalize(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim().replace(/[,.。!?~…]+$/, '').trim();
  for (let i = 0; i < 3; i++) t = t.replace(LEAD, '').replace(SUBJ, '');
  let hit = false;
  for (const [re, rep] of ENDINGS) if (re.test(t)) { t = t.replace(re, rep); hit = true; break; }
  if (!hit) {
    const m = /([가-힣])(어|고)$/.exec(t);
    if (m && (m[1].charCodeAt(0) - 0xac00) % 28 === 20) t = `${t.slice(0, -1)}다`; // ㅆ 받침: 졌어 → 졌다
  }
  return t;
}
const stripTimes = (s) => s.replace(TIME_RE, ' ').replace(CLOCK_RE, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:에|의|경|쯤)\s+/, '').trim();
const stripArrival = (s) => s.replace(/^.*?도착(?:하니|하자|했을\s*때도?|해\s*보니|했는데|해서)\s*/, '');

// ---------------------------------------------------------------- 시각 해석
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
function hourOptions(h, period) {
  if (period === '오후' || period === '저녁' || period === '밤') return [h === 12 ? 0 : (h < 12 ? h + 12 : h)];
  if (period === '새벽' || period === '오전' || period === '아침') return [h === 12 ? 0 : h];
  if (period === '낮') return [h < 7 ? h + 12 : h];
  if (h === 0 || h > 12) return [h % 24];
  return [h % 12, (h % 12) + 12];
}
/** 시각 → 날짜시각. anchor(앞 사건 시각)가 있으면 그 뒤로 가장 가까운 시각, 없으면 now 이전의 가장 최근 시각 */
function resolveTime({ h, m, period, day }, now, anchor) {
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let dayOffsets = [0, -1];
  if (day === '어제' || day === '어젯밤') dayOffsets = [-1];
  if (day === '그저께') dayOffsets = [-2];
  if (day === '오늘') dayOffsets = [0];
  if (day === '어젯밤' && !period) period = '밤';
  const opts = [];
  for (const off of dayOffsets) for (const hh of hourOptions(h, period)) {
    const d = new Date(base); d.setDate(d.getDate() + off); d.setHours(hh, m, 0, 0);
    opts.push(d);
  }
  let pick, sure;
  if (anchor) {
    const after = opts.filter((d) => d >= anchor - 30 * 60000).sort((a, b) => a - b);
    pick = after[0] || opts.sort((a, b) => b - a)[0];
    sure = !!after[0] && pick - anchor <= 4 * 3600000;
  } else {
    const past = opts.filter((d) => d <= now.getTime() + 5 * 60000).sort((a, b) => b - a);
    pick = past[0] || opts[0];
    sure = !!period || day === '어젯밤' || hourOptions(h, period).length === 1;
  }
  return { date: pick, sure };
}
/** 문장 안의 시각 표현을 순서대로 찾는다 (시 분 / HH:MM / 'N분'만 / 'N분 뒤') */
function findTimes(sentence) {
  const out = [];
  for (const m of sentence.matchAll(TIME_RE)) {
    const hw = m[3];
    const h = KNUM[hw] ?? Number(hw);
    out.push({ index: m.index, end: m.index + m[0].length, kind: 'abs', h, m: m[5] ? 30 : Number(m[4] || 0), period: m[2], day: m[1] });
  }
  for (const m of sentence.matchAll(CLOCK_RE)) {
    if (out.some((t) => m.index >= t.index && m.index < t.end)) continue;
    out.push({ index: m.index, end: m.index + m[0].length, kind: 'abs', h: Number(m[1]), m: Number(m[2]) });
  }
  for (const m of sentence.matchAll(REL_RE)) out.push({ index: m.index, end: m.index + m[0].length, kind: 'rel', add: Number(m[1]) });
  for (const m of sentence.matchAll(MIN_ONLY_RE)) {
    const idx = m.index + m[1].length;
    if (out.some((t) => idx >= t.index && idx < t.end)) continue;
    out.push({ index: idx, end: m.index + m[0].length, kind: 'min', m: Number(m[2]) });
  }
  return out.sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------- 분할
function sentences(text) {
  // 음성 인식 결과에는 마침표가 없으므로 문장 끝 어미에서도 자른다
  // 따옴표 안의 진술은 자르지 않는다 (안의 공백을 잠시 다른 글자로)
  const KEEP = '\uE000';
  const guarded = String(text || '').replace(/["“][^"”]{2,}["”]/g, (q) => q.replace(/\s+/g, KEEP));
  return guarded.replace(/\r/g, '')
    .replace(/(\d)\s*분의\s/g, '$1분에 ') // '42분의'(음성 인식 오류) → '42분에'
    .split(/(?<=[.!?。])\s+|\n+|(?<=(?:했어|었어|았어|였어|있어|없어|했다|었다|았다|였다|했음|어요|습니다|했지|거야|이야))\s+/)
    .map((s) => s.replace(new RegExp(KEEP, 'g'), ' ').trim()).filter(Boolean);
}
function clauses(sentence) {
  return sentence.split(/,\s*|(?<=(?:했고|했는데|했으며|었고|았고|였고|렸고|웠고|쳤고|졌고|겼고|갔고|왔고|봤고|났고|었는데|았는데|였는데|더니|했어|었어|았어|였어|려고 해서|해서))\s+/).map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- 장소: '~에서' + 행위
function placeBefore(clause, verbRe) {
  const toks = clause.split(/\s+/);
  const vi = toks.findIndex((t) => verbRe.test(t));
  if (vi < 0) return null;
  for (let i = vi; i >= 0; i--) {
    if (/에서$/.test(toks[i])) {
      const parts = [toks[i].replace(/에서$/, '')];
      for (let j = i - 1; j >= 0 && parts.length < 4; j--) {
        const t = toks[j];
        const roadNo = /^\d+(?:-\d+)?(?:번지|호)?$/.test(t) && j > 0 && /(?:로|길|동|리)$/.test(toks[j - 1]);
        if (!roadNo && (/(?:에|분에|시에|경|쯤|서|고|며|니|었|았|했|도|가|는|은|이|를|을|한테|에게)$/.test(t) || TIME_RE.test(t) || /^\d/.test(t))) { TIME_RE.lastIndex = 0; break; }
        TIME_RE.lastIndex = 0;
        parts.unshift(t);
      }
      const p = parts.join(' ').trim();
      return p.length >= 1 ? p : null;
    }
  }
  return null;
}

// ---------------------------------------------------------------- 한 번에 말하기
export function classifyNarrative(text, { now = new Date(), anchor = null } = {}) {
  now = now instanceof Date ? now : new Date(now);
  const cands = [];
  const add = (id, value, source, sentence, confidence = 'check', why = '') => {
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) return;
    cands.push({ id, value, source, sentence, confidence, why });
  };

  let last = anchor ? new Date(anchor) : null;
  const times = {}; // slot → Date

  for (const s of sentences(text)) {
    const isQuoteOnly = false;
    // ---- 시각: 핵심어 창 기준 배정
    const found = findTimes(s);
    found.forEach((t, i) => {
      let date, sure = true;
      if (t.kind === 'abs') ({ date, sure } = resolveTime(t, now, last));
      else if (t.kind === 'min') {
        if (!last) return;
        date = new Date(last); date.setMinutes(t.m);
        if (date < last - 60000) date.setHours(date.getHours() + 1);
      } else if (t.kind === 'rel') {
        if (!last) return;
        date = new Date(last.getTime() + t.add * 60000);
      }
      const winAfter = s.slice(t.end, found[i + 1] ? found[i + 1].index : s.length);
      const winBefore = s.slice(found[i - 1] ? found[i - 1].end : 0, t.index);
      const nearest = (w) => {
        let best = null;
        for (const k of TIME_KEYS) {
          if (k[0] === 'offense.occurred_at') continue;
          const m = k[1].exec(w);
          if (m && (!best || m.index < best.i)) best = { k, i: m.index };
        }
        return best ? best.k : (TIME_KEYS.find(([id, re]) => id === 'offense.occurred_at' && re.test(w)) || null);
      };
      let key = nearest(winAfter.slice(0, 40));
      if (!key) key = nearest(winBefore.slice(-15));
      // 시각 뒤 문장이 길어도 다른 핵심어 없이 범행 동사만 있으면 범행 일시로 본다
      if (!key) { const k2 = nearest(winAfter); if (k2 && k2[0] === 'offense.occurred_at') key = k2; }
      if (!key) return;
      const [sid] = key;
      // 체포 '하려고' 는 아직 체포 전
      const planned = sid === 'arrest.arrested_at' && /려고|려 해|할 예정/.test(winAfter);
      add(sid, iso(date), sid === 'report.received_at' ? 'document' : 'observed', s, sure && !planned ? 'high' : 'check',
        planned ? '체포 예정으로 말함' : sure ? '' : '오전·오후 확인');
      times[sid] = date;
      if (/넘겨받|인계받|인도받/.test(winAfter.slice(0, 40))) { add('arrest.handover_at', iso(date), 'observed', s, 'high'); }
      last = date;
    });

    // ---- 신고 내용·경로
    const rc = /(.+?(?:다|라))(?:는|고)\s*(?:112\s*)?신고/.exec(s);
    if (rc) {
      const content = stripTimes(rc[1]).replace(/^(?:에|경)\s*/, '');
      if (content.length >= 4) {
        add('report.content', formalize(content), 'statement:reporter', s, 'high');
        const pl = placeBefore(content, ACT);
        if (pl) add('offense.place', pl, 'statement:reporter', s, 'check', '신고 내용에서 추정');
      }
    }
    if (/112/.test(s)) add('report.channel', '112신고', 'document', s, 'high');
    else if (/신고/.test(s) && /받|접수|들어/.test(s)) add('report.channel', '112신고', 'document', s, 'check');
    if (/순찰\s*중|직접\s*(?:목격|봤|발견)/.test(s) && !/신고/.test(s)) add('report.channel', '현장 직접 인지', 'observed', s, 'check');

    // ---- 출동 경찰관
    for (const m of s.matchAll(/(순경|경장|경사|경위|경감)\s*([가-힣]{2,4})/g)) add('report.officers', `${m[1]} ${m[2]}`, 'observed', s, 'high');

    // ---- 진술
    const stmtSpans = [];
    for (const m of s.matchAll(STATEMENT_RE)) {
      const src = ROLE_SOURCE(m[1]);
      const val = tidyStatement(m[2]);
      stmtSpans.push([m.index, m.index + m[0].length]);
      if (src === 'statement:reporter') continue;
      const slot = ROLE_SLOT[src];
      add(slot, val, src, s, /점원|직원|주인|사장|업주|손님/.test(m[1]) ? 'check' : 'high', /점원|직원|주인|사장|업주|손님/.test(m[1]) ? `'${m[1]}' — 피해자인지 목격자인지 확인` : '');
      if (src === 'statement:suspect' && /먼저|때려서|맞아서|억울|정당방위|안 때렸|안 했|실수|모르|반말|쌍방/.test(val)) {
        add('statements.suspect_favorable', `피의자는 '${val}'라고 주장함`, 'statement:suspect', s, 'check', '피의자 주장');
      }
      if (INJURY.test(m[2])) add('victim.injury', formalize(m[2]), src, s, 'check');
    }
    for (const m of s.matchAll(POST_STMT_RE)) {
      if (stmtSpans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const src = ROLE_SOURCE(m[2]);
      const val = tidyStatement(m[1]);
      stmtSpans.push([m.index, m.index + m[0].length]);
      if (src === 'statement:reporter' || !ROLE_SLOT[src]) continue;
      add(ROLE_SLOT[src], val, src, s, 'high');
      if (INJURY.test(m[1])) add('victim.injury', formalize(m[1]), src, s, 'check');
    }
    for (const m of s.matchAll(HEARSAY_RE)) {
      const src = ROLE_SOURCE(m[1]);
      const val = formalize(`${m[2]}${m[3]}대`).replace(/다고 함$/, '다');
      stmtSpans.push([m.index, m.index + m[0].length]);
      if (src !== 'statement:reporter') add(ROLE_SLOT[src], val, src, s, 'check', '전해 들은 말');
      if (/붙잡|잡았|잡아|제압/.test(m[2])) {
        add('arrest.arrester', '사인(일반인)', 'statement:witness', s, 'high');
        add('arrest.handover_from', m[1], 'observed', s, 'high');
        const pl = placeBefore(`${m[2]}${m[3]}대`, /붙잡|잡았|잡아/);
        if (pl) add('arrest.place', pl, 'statement:witness', s, 'check');
      }
    }
    const inStatement = (idx) => stmtSpans.some(([a, b]) => idx >= a && idx < b);

    // ---- 절 단위 규칙
    for (const c of clauses(s)) {
      const ci = s.indexOf(c);
      const quoted = inStatement(ci) || /라고\s*(?:진술|했|말)|다고\s*(?:진술|했|말)/.test(c);

      // 도착 당시 상황
      const arr = /도착(?:하니|하자|했을\s*때도?|했을 때|해\s*보니|해서\s*보니|했는데|해서)\s*(.+)/.exec(c);
      if (arr && !quoted && !/라고|다고/.test(arr[1]) && arr[1].length > 4 && !/넘겨받|인계받/.test(arr[1])) {
        add('scene.on_arrival', formalize(arr[1]), 'observed', s, 'check');
        if (/있었|하고 있|중이었|계속/.test(arr[1]) && ACT.test(arr[1])) add('arrest.flagrant_type', '현행범(범죄 실행 중)', 'observed', s, 'check', '도착 당시 범행 계속');
      }

      // 범행 방법·장소 (경찰관이 직접 본 행위)
      if (ACT.test(c) && !/신고/.test(c)) {
        const body = formalize(stripArrival(stripTimes(c)));
        const speaker = /(피해자|목격자|행인|신고자)(?:가|는|도|이|은)?\s*(?:진술|말|얘기|그러)/.exec(s)?.[1];
        const stmtSrc = !quoted ? 'observed' : speaker === '피해자' ? 'statement:victim' : speaker === '신고자' ? 'statement:reporter' : 'statement:witness';
        if (body.length > 5) add('offense.method', methodOnly(body), stmtSrc, s, 'check', quoted ? '진술 속 행위' : '행위 표현');
        const vi = victimInfo(s);
        if (vi) add('victim.name', vi.text, 'observed', s, 'check', '피해자 인적사항');
        const pl = placeBefore(c, ACT);
        if (pl) add('offense.place', pl, 'observed', s, 'check');
      }

      // 도주 방향·인상착의 (미검거 사건)
      const fl = /([가-힣0-9]+)\s*(쪽|방향|방면)으로\s*(?:도망|달아나|달아났|도주|뛰어|걸어)/.exec(c);
      if (fl) add('suspect.flight', `${fl[1]} ${fl[2]}으로 도주`, quoted ? 'statement:victim' : 'observed', s, 'check');
      const who = /(모르는|처음\s*보는|낯선)\s*(남자|여자|남성|여성|사람)/.exec(c);
      if (who) {
        const cloth = /([가-힣]+\s*(?:옷|패딩|점퍼|잠바|모자|티셔츠|바지|후드|마스크)(?:를|을)?\s*(?:입은|쓴|착용한)?)/.exec(c);
        add('suspect.description', `${who[2]}${cloth ? `, ${cloth[1].trim()}` : ''} (성명 불상)`, quoted ? 'statement:victim' : 'observed', s, 'check', '인상착의');
      }

      // 상처
      if (INJURY.test(c) && !quoted) add('victim.injury', formalize(stripArrival(stripTimes(c))).replace(/^피해자(?:는|가|의|도)\s*/, ''), 'observed', s, 'check');

      // 체포 장소·체포자
      if (/체포|붙잡|검거/.test(c) && !/려고|려 해|체포하면서|체포와 동시에|체포 후|체포한 뒤/.test(c)) {
        const pl = placeBefore(c, /체포|붙잡|검거/);
        if (pl) add('arrest.place', pl, 'observed', s, 'check');
        if (!/(이웃|주민|시민|행인|손님|옆집|점원|직원|주인|경비)/.test(c)) add('arrest.arrester', '경찰관', 'observed', s, 'check');
      }
      if (/현행범/.test(c) && /체포/.test(c) && /하고 있|계속|중에/.test(s)) add('arrest.flagrant_type', '현행범(범죄 실행 중)', 'observed', s, 'check');

      // 저항
      if (/저항(?:은|이|도)?\s*(?:없|안\s*했|하지\s*않)/.test(c)) add('arrest.resistance', '저항 없음', 'observed', s, 'high');
      else if (/저항|뿌리치|발버둥|몸부림|버티/.test(c)) add('arrest.resistance', formalize(c), 'observed', s, 'check');
      if (/수갑/.test(c)) add('arrest.restraint', formalize(c), 'observed', s, 'check');

      // 체포 필요성 (판단 문구 제외, 실제 행동만)
      const otherSubject = /^(?:손님|피해자|목격자|점원|직원|주인|행인|이웃|옆집)/.test(c.replace(LEAD, ''));
      if (/도망|도주|달아나|나가려|빠져나가|가려고|자리를 뜨|뛰어/.test(c) && !/우려|염려|가능성|것 같/.test(c) && !otherSubject) {
        add('arrest.flight_risk_facts', formalize(stripTimes(c)), quoted ? 'statement:witness' : 'observed', s, 'check');
      }
      if (/신분증.{0,8}(?:안\s*주|거부|안\s*보여|달라니까)|주소.{0,12}(?:거부|안\s*알려|말\s*안|대답\s*안|답변\s*안)|이름.{0,6}(?:거부|말\s*안)/.test(c)) {
        add('arrest.flight_risk_facts', formalize(stripTimes(c)), 'observed', s, 'check', '신원 확인 거부');
      }
      if ((/(?:증거|영상|CCTV|cctv|흉기|칼|물건|휴대폰|사진|메시지|문자).{0,10}(?:지우|지웠|숨기|숨겼|버리|버렸)/.test(c) || /회유|협박|입을 맞추|말 맞추/.test(c)) && !/우려|염려/.test(c)) {
        add('arrest.evidence_destruction_facts', formalize(stripTimes(c)), 'observed', s, 'check');
      }
      if (/(?:도주|도망|증거인멸)\s*(?:의\s*)?(?:우려|염려)/.test(c)) {
        cands.push({ id: '_note', value: '“도주 우려” 같은 판단 문구는 넣지 않았습니다. 실제로 한 행동을 말해 주세요.', source: 'observed', sentence: s, confidence: 'check', why: '판단 문구' });
      }

      // 권리 고지
      if (/미란다|권리\s*고지|권리를\s*고지|진술거부권/.test(c)) {
        if (/다\s|모두|전부|미란다/.test(c)) add('rights.items', [...RIGHTS_ALL], 'observed', s, 'check', '고지 항목 확인');
        if (/그\s*자리|현장에서/.test(c)) add('rights.notified_place', '체포 현장', 'observed', s, 'check');
        if (/바로|즉시|그\s*자리|체포하면서|체포와 동시에/.test(c) && times['arrest.arrested_at']) add('rights.notified_at', iso(times['arrest.arrested_at']), 'observed', s, 'check', '체포 시각과 같게');
      }

      // 신원·주거
      if (/(?:신분증|주민등록증|운전면허증)/.test(c) && !/(?:신분증|주민등록증|면허증)이?\s*없/.test(c) && /확인|봤|조회/.test(c)) add('suspect.identified_by', '신분증', 'document', s, 'high');
      if (/지문/.test(c)) add('suspect.identified_by', '지문 조회', 'document', s, 'high');
      if (/본인이\s*말한|본인\s*진술|말한\s*걸로|불러준/.test(c)) add('suspect.identified_by', '본인 진술', 'statement:suspect', s, 'high');
      if (/근처\s*사는|주거\s*(?:가\s*)?일정|주소.{0,4}확인|집이\s*근처/.test(c)) add('suspect.residence_fixed', '일정', 'document', s, 'check');
      if (/주소.{0,6}(?:거부|모른|말\s*안|대답\s*안)|노숙|주거\s*(?:가\s*)?(?:없|불분명)/.test(c)) add('suspect.residence_fixed', '부정(不定)', 'observed', s, 'check');
      const nm = /(?:이름은|성명은|이름이)\s*([가-힣]{2,4})/.exec(c);
      if (nm && !/^본인/.test(nm[1]) && !(victimInfo(s)?.name === nm[1])) add('suspect.name', nm[1], /본인이|말한/.test(s) ? 'statement:suspect' : 'document', s, 'check');

      // 처벌 의사
      if (/처벌(?:을)?\s*(?:원하지\s*않|안\s*원|불원)|합의했/.test(c)) add('victim.punishment_wish', '처벌 불원', 'statement:victim', s, 'high');
      else if (/처벌(?:을)?\s*원/.test(c)) add('victim.punishment_wish', '처벌 원함', 'statement:victim', s, 'high');

      // 증거·조치·의료
      if (/CCTV|cctv|씨씨티비|블랙박스|사진|영상/.test(c)) add('evidence.list', formalize(stripTimes(c)), 'observed', s, 'check');
      if (/분리|귀가|인계|연행|후송|입건|임의동행/.test(c)) add('post.other_actions', formalize(stripTimes(c)), 'observed', s, 'check');
      if (/119|병원|이송|치료/.test(c)) add('post.medical', formalize(stripTimes(c)), 'observed', s, 'check');

      // 동기
      const mv = /(.{2,30}?)(?:때문에|라는 이유로|문제로|해서)\s*(?:시비|싸움|다툼|말다툼)/.exec(c);
      if (mv) add('offense.motive', `${stripTimes(mv[1])} 문제로 시비가 되어`, 'observed', s, 'check');
    }
    void isQuoteOnly;
  }
  return markConflicts(dedupe(cands));
}

function dedupe(cands) {
  const seen = new Map();
  for (const c of cands) {
    const k = `${c.id}|${JSON.stringify(c.value)}`;
    const prev = seen.get(k);
    if (!prev) seen.set(k, c);
    else if (prev.confidence !== 'high' && c.confidence === 'high') seen.set(k, c);
  }
  return [...seen.values()];
}
const MULTI = new Set(['report.officers', 'scene.observations', 'evidence.list', 'arrest.flight_risk_facts', 'arrest.evidence_destruction_facts', 'arrest.other_necessity_facts', 'post.other_actions', 'witness.list']);
function markConflicts(cands) {
  const by = {};
  for (const c of cands) (by[c.id] ||= []).push(c);
  for (const [id, list] of Object.entries(by)) {
    if (MULTI.has(id) || list.length < 2 || id === '_note') continue;
    // 같은 항목에 서로 다른 값 → 모두 확인 필요, 첫 번째만 기본 선택 후보
    list.forEach((c, i) => { c.conflict = true; if (i > 0 || c.confidence !== 'high') c.confidence = 'check'; });
  }
  return cands;
}

// ---------------------------------------------------------------- 질문별 답변
const ENUM_KEYS = {
  'arrest.arrester': [['사인(일반인)', /일반인|시민|주민|이웃|옆집|손님|행인|점원|직원|주인|경비/], ['경찰관', /경찰|제가|내가|우리가|직접/]],
  'suspect.residence_fixed': [['부정(不定)', /불분명|없|모른|거부|노숙|부정|대답\s*안|답변\s*안|말\s*안|안\s*알려/], ['확인 불가', /확인\s*(?:못|불가|안)/], ['일정', /일정|있|확인|근처|산다|살고/]],
  'suspect.identified_by': [['지문 조회', /지문/], ['본인 진술', /본인|말한|불러|진술/], ['신분증', /신분증|주민등록|면허/], ['확인 불가', /확인\s*(?:못|불가|안)/]],
  'victim.punishment_wish': [['처벌 불원', /원하지\s*않|안\s*원|불원|합의|됐다/], ['미정', /모르|생각|미정|나중/], ['처벌 원함', /원|처벌/]],
  'report.channel': [['사인 체포 후 인도', /인도|넘겨/], ['현장 직접 인지', /순찰|직접|목격/], ['112신고', /112|신고/]],
  'arrest.flagrant_type': [
    ['준현행범 1호(범인으로 불리며 추적)', /추적|쫓|따라가/], ['준현행범 2호(장물·흉기 등 소지)', /흉기|칼|장물|소지|들고/],
    ['준현행범 3호(신체·의복의 뚜렷한 흔적)', /흔적|혈흔|피가\s*묻|피 묻/], ['준현행범 4호(누구냐고 묻자 도망)', /묻자|누구냐|도망/],
    ['현행범(범죄 실행 중)', /하고\s*있|실행\s*중|계속|도착했을 때도|중이/], ['현행범(실행 직후)', /직후|방금|바로|끝나/]],
};

/**
 * 질문에 대한 답변 → { primary: [질문한 항목 후보], others: [다른 항목 후보] }
 * '지금 묻는 칸이 우선' — 분류기 판단보다 질문 맥락을 따른다.
 */
export function classifyAnswer(text, slotIds, { now = new Date(), anchor = null, slotDefs = {}, known = {} } = {}) {
  now = now instanceof Date ? now : new Date(now);
  const t = String(text || '').trim();
  const primary = [];
  const firstSlot = slotIds[0];
  let remaining = t;

  for (const sid of slotIds) {
    const def = slotDefs[sid] || {};
    if (def.type === 'datetime') {
      if (/^(?:지금|방금|현재)/.test(t)) { primary.push({ id: sid, value: iso(now), source: 'observed', confidence: 'high' }); continue; }
      const ft = findTimes(t).find((x) => x.kind === 'abs');
      if (ft) {
        const { date, sure } = resolveTime(ft, now, anchor ? new Date(anchor) : null);
        primary.push({ id: sid, value: iso(date), source: 'observed', confidence: sure ? 'high' : 'check', why: sure ? '' : '오전·오후 확인' });
      }
    } else if (def.type === 'enum') {
      const keys = ENUM_KEYS[sid];
      const hit = keys ? keys.find(([, re]) => re.test(t)) : null;
      const opt = hit ? hit[0] : (def.options || []).find((o) => t.includes(o));
      if (opt) primary.push({ id: sid, value: opt, source: 'observed', confidence: hit ? 'check' : 'high' });
    } else if (def.type === 'list:enum') {
      const all = /다\s|모두|전부|미란다|5개|다섯/.test(t);
      const opts = all ? [...(def.options || RIGHTS_ALL)] : (def.options || []).filter((o) =>
        (o === '변호인 선임권' && /변호인|변호사/.test(t)) || (o === '진술거부권' && /진술거부|묵비/.test(t)) ||
        (o === '변명 기회' && /변명/.test(t)) || (o === '체포 이유' && /이유/.test(t)) || (o === '범죄사실 요지' && /범죄사실|혐의/.test(t)));
      if (opts.length) primary.push({ id: sid, value: opts, source: 'observed', confidence: 'check' });
    } else if (def.type === 'date') {
      const m = /(\d{4})[.\-\s년]+(\d{1,2})[.\-\s월]+(\d{1,2})/.exec(t);
      if (m) primary.push({ id: sid, value: `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`, source: 'document', confidence: 'check' });
    }
  }
  // 권리 고지를 '체포하면서 바로/그 자리에서' 했다고 답하면 체포 시각·장소를 그대로 쓴다 (known: 이미 저장된 값)
  if (slotIds.includes('rights.notified_at') && !primary.some((p) => p.id === 'rights.notified_at') && known['arrest.arrested_at']
      && /바로|즉시|체포하면서|체포와 동시에|그\s*자리/.test(t)) {
    primary.push({ id: 'rights.notified_at', value: known['arrest.arrested_at'], source: 'observed', confidence: 'check', why: '체포 시각과 같게' });
  }
  if (slotIds.includes('rights.notified_place') && known['arrest.place'] && /그\s*자리|현장|체포하면서|체포한 곳/.test(t)) {
    primary.push({ id: 'rights.notified_place', value: known['arrest.place'], source: 'observed', confidence: 'check', why: '체포 장소와 같게' });
  }
  // 글자형 칸: 질문 맥락을 따라 첫 번째 글자형 칸에 답변 전체(다듬은 문장)
  const textSlot = slotIds.find((s) => (!slotDefs[s] || /text/.test(slotDefs[s].type || 'text')) && !primary.some((p) => p.id === s));
  if (textSlot && !primary.some((p) => p.id === textSlot)) {
    const def = slotDefs[textSlot] || {};
    if (primary.length) {
      // 시각 등 다른 칸을 이미 채웠으면, 장소 칸에만 나머지 말을 넣는다 (예: '5시 40분 술집 앞에서' → 술집 앞)
      if (/\.place$/.test(textSlot)) {
        const rest = stripTimes(t).replace(/에서.*$/, '').replace(/^(?:에|경|쯤)\s*/, '').trim();
        if (rest.length >= 2) primary.push({ id: textSlot, value: rest, source: null, confidence: 'check' });
      }
    } else if (/\.name$/.test(textSlot)) {
      // '피의자 이름은 홍가명입니다' → 홍가명
      const cleaned = t.replace(/[.,!?]/g, ' ').replace(/(?:피의자|피해자|가해자|상대방|사람)(?:의|는|은)?\s*/g, '').replace(/(?:이름|성명)(?:은|이|는)?\s*/g, '').trim();
      const m = /^([가-힣]{2,4}?)(?:\s*(?:입니다|이에요|예요|이고|이야|이요|요|씨|라고\s*합니다|라고\s*해|이래|래))?\s*$/.exec(cleaned);
      primary.push({ id: textSlot, value: m ? m[1] : formalize(t), source: null, confidence: m ? 'high' : 'check' });
    } else if (def.type === 'list:text') {
      for (const s of sentences(t)) primary.push({ id: textSlot, value: formalize(s), source: null, confidence: 'high' });
    } else if (t) {
      primary.push({ id: textSlot, value: formalize(t), source: null, confidence: 'high' });
    }
  }
  void firstSlot; void remaining;

  // 같은 답변 속 다른 항목
  const others = classifyNarrative(t, { now, anchor }).filter((c) => !slotIds.includes(c.id) && c.id !== '_note');
  return { primary, others };
}

/**
 * 진술 말투 정리 (규칙): 진술자의 말과 관점은 그대로 두고 구어만 문어로.
 * '분실했어 그런데 그 카드를 누군가 습득해 가지고 … 샀어' → '분실하였는데 그 카드를 누군가 습득하여 … 샀다.'
 */
const hasSsBatchim = (ch) => /[가-힣]/.test(ch) && (ch.charCodeAt(0) - 0xac00) % 28 === 20;
export function tidyStatement(s) {
  let t = normalizeAct(String(s || '')).replace(/\s+/g, ' ').trim().replace(/^["“'‘]|["”'’]$/g, '');
  t = t.replace(/(^|\s)(?:막|좀|그냥|뭐|약간|아니)(?=\s)/g, '$1').replace(/\s{2,}/g, ' ');
  t = t.replace(/됐/g, '되었').replace(/몰랐었/g, '몰랐').replace(/(\S*?)해\s*가지고/g, '$1하여').replace(/([가-힣]+[아어])\s*가지고/g, '$1서');
  // '…했어 그런데 …' → '…하였는데 …'
  t = t.replace(/([가-힣]+)어\s+그런데\s+/g, (all, w) => (hasSsBatchim(w.slice(-1)) ? `${w}는데 ` : all));
  t = t.replace(/모르겠는데/g, '모르겠으나');
  // 문장 중간의 '…했어 ', '…샀어 ' → '…다. '
  t = t.replace(/([가-힣]+)어\s+(?=\S)/g, (all, w) => (hasSsBatchim(w.slice(-1)) ? `${w}다. ` : all));
  t = t.replace(/했(?=[가-힣])/g, '하였').replace(/해서(?=\s)/g, '하여');
  t = t.replace(/(\d+)\s*만\s*(\d+)\s*천\s*원/g, (a, m, k) => `${(+m * 10000 + +k * 1000).toLocaleString('en-US')}원`)
    .replace(/(\d+)\s*(천|만)\s*원/g, (a, n, u) => `${(+n * (u === '천' ? 1000 : 10000)).toLocaleString('en-US')}원`)
    .replace(/(^|\s)그(편의점|가게|식당|카드|사람|남자|여자|차|집)/g, '$1그 $2');
  t = t.replace(/(^|\s)나는(?=\s)/g, '$1저는').replace(/(^|\s)내(?=\s)/g, '$1제').replace(/(^|\s)나도(?=\s)/g, '$1저도');
  // 마지막 끝맺음
  const parts = t.split(/(?<=\.)\s+/).map((x) => formalize(x).replace(/(았|었|였|했|겠)$/, '$1다'));
  return parts.filter(Boolean).join('. ').replace(/했다/g, '하였다').replace(/\s{2,}/g, ' ').trim();
}
