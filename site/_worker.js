// 터록 서버 (Pages 프로젝트 teorok 안의 _worker.js)
// /api/ 주소는 제보 처리, /mcp 는 AI 연결(챗GPT·Claude·카카오 플레이MCP가 터록 자료를 직접 물어봄), 나머지는 사이트 파일을 그대로 보여 줌
// 필요한 연결: D1 데이터베이스 "테오록"을 변수 이름 DB로 연결 (이미 연결됨)

const KINDS = ['was', 'build', 'rent', 'shut'];
const MAX_PER_DAY = 20;
const ORIGINS = ['https://teorok.azi-vision.com'];

function cors(req) {
  const o = req.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

const json = (req, data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(req) },
  });

async function ensureTable(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS teorok_tips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      skey TEXT NOT NULL, kind TEXT NOT NULL, body TEXT, nick TEXT,
      iphash TEXT, at TEXT NOT NULL, hidden INTEGER DEFAULT 0)`),
    db.prepare('CREATE INDEX IF NOT EXISTS teorok_tips_key ON teorok_tips(skey, hidden)'),
    db.prepare('CREATE INDEX IF NOT EXISTS teorok_tips_ip ON teorok_tips(iphash, at)'),
  ]);
}

async function hashIP(ip) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('teorok|' + ip));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const clean = (s, n) => String(s || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/mcp' || url.pathname === '/mcp/') return handleMcp(req, env, url);
    if (url.pathname.startsWith('/api/before/')) return handleBeforeApi(req, env, url);
    if (url.hostname.startsWith('before.') || url.pathname === '/before' || url.pathname.startsWith('/before/')) return serveBefore(req, env, url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (!env.DB) return json(req, { error: 'no db' }, 503);
    await ensureTable(env.DB);

    if (url.pathname === '/api/tips' && req.method === 'GET') {
      const key = clean(url.searchParams.get('key'), 20);
      if (!key) return json(req, []);
      const { results } = await env.DB.prepare(
        'SELECT kind AS k, body AS t, nick, at FROM teorok_tips WHERE skey = ? AND hidden = 0 ORDER BY id DESC LIMIT 20'
      ).bind(key).all();
      return json(req, results);
    }

    if (url.pathname === '/api/recent' && req.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT skey AS key, kind AS k, body AS t, nick, at FROM teorok_tips WHERE hidden = 0 ORDER BY id DESC LIMIT 30'
      ).all();
      return json(req, results);
    }

    if (url.pathname === '/api/tip' && req.method === 'POST') {
      let b;
      try { b = await req.json(); } catch (e) { return json(req, { error: 'bad body' }, 400); }
      const key = clean(b.key, 20), kind = clean(b.k, 10);
      if (!key || !KINDS.includes(kind)) return json(req, { error: 'bad input' }, 400);
      const ip = await hashIP(req.headers.get('cf-connecting-ip') || '');
      const today = new Date().toISOString().slice(0, 10);
      const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM teorok_tips WHERE iphash = ? AND at >= ?').bind(ip, today).first();
      if (c && c.n >= MAX_PER_DAY) return json(req, { error: 'too many' }, 429);
      await env.DB.prepare('INSERT INTO teorok_tips (skey, kind, body, nick, iphash, at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(key, kind, clean(b.t, 60), clean(b.nick, 12), ip, new Date().toISOString()).run();
      return json(req, { ok: true });
    }

    return json(req, { error: 'not found' }, 404);
  },
};

// ───────────────────────── AI 연결 (MCP) ─────────────────────────
// 주소: https://teorok.azi-vision.com/mcp
// AI가 "이 자리에 전에 무슨 가게가 있었나", "이 동네 카페는 보통 몇 년 영업하나"를 물으면 터록 자료로 답함
// 읽기만 하고 아무것도 저장하지 않음

const SITE = 'https://teorok.azi-vision.com';
const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const CN = ['한식', '중식', '일식', '양식·외국', '분식', '치킨·호프', '주점', '패스트푸드', '카페', '빵집', '미용실', '이발소', '노래방', '헬스장', '빨래방', '스크린골프', '당구장', '기타', '약국', '병원·의원', '안경점', 'PC방', '숙박', '동물병원', '편의점·담배', '반찬·떡집', '애견미용', '영화관', '정육점', '안마원'];
const CAT_WORDS = [
  ['카페', 8], ['커피', 8], ['디저트', 8], ['치킨', 5], ['호프', 5], ['맥주', 5], ['술집', 6], ['주점', 6], ['포차', 6], ['이자카야', 6], ['바(bar)', 6],
  ['한식', 0], ['고깃집', 0], ['국밥', 0], ['중식', 1], ['중국', 1], ['중화', 1], ['일식', 2], ['초밥', 2], ['스시', 2], ['라멘', 2], ['양식', 3], ['외국', 3], ['피자', 3], ['파스타', 3],
  ['분식', 4], ['김밥', 4], ['떡볶이', 4], ['패스트푸드', 7], ['햄버거', 7], ['버거', 7], ['빵', 9], ['베이커리', 9], ['제과', 9], ['미용', 10], ['헤어', 10], ['이발', 11], ['바버', 11],
  ['노래', 12], ['코인노래', 12], ['헬스', 13], ['피트니스', 13], ['수영', 13], ['빨래', 14], ['세탁', 14], ['스크린골프', 15], ['골프', 15], ['당구', 16], ['약국', 18],
  ['병원', 19], ['의원', 19], ['치과', 19], ['한의원', 19], ['안경', 20], ['pc방', 21], ['피시방', 21], ['숙박', 22], ['모텔', 22], ['호텔', 22], ['동물병원', 23], ['편의점', 24], ['담배', 24],
  ['반찬', 25], ['떡집', 25], ['애견미용', 26], ['펫', 26], ['영화', 27], ['정육', 28], ['고기', 28], ['안마', 29], ['마사지', 29], ['음식점', -1], ['식당', -1],
];
const SIDO_ALIAS = [
  ['서울특별시', ['서울특별시', '서울시', '서울']], ['부산광역시', ['부산광역시', '부산시', '부산']], ['대구광역시', ['대구광역시', '대구시', '대구']],
  ['인천광역시', ['인천광역시', '인천시', '인천']], ['광주광역시', ['광주광역시']], ['대전광역시', ['대전광역시', '대전시', '대전']],
  ['울산광역시', ['울산광역시', '울산시', '울산']], ['세종특별자치시', ['세종특별자치시', '세종시', '세종']], ['경기도', ['경기도', '경기']],
  ['강원특별자치도', ['강원특별자치도', '강원도', '강원']], ['충청북도', ['충청북도', '충북']], ['충청남도', ['충청남도', '충남']],
  ['전북특별자치도', ['전북특별자치도', '전라북도', '전북']], ['전라남도', ['전라남도', '전남']], ['경상북도', ['경상북도', '경북']],
  ['경상남도', ['경상남도', '경남']], ['제주특별자치도', ['제주특별자치도', '제주도', '제주']],
];
const TEMP = 0.08;
const realT = (t, now) => t[2] > 1901 && (t[3] == null ? now : t[3]) - t[2] >= TEMP; // 한 달 안쪽으로 열었다 닫은 행사 부스 같은 기록은 통계에서 뺌

const TOOLS = [
  {
    name: 'teorok_place_history',
    title: '이 자리 이력 (터록)',
    description:
      '한국 상가 건물·호실에 예전에 어떤 가게가 들어왔다 나갔는지, 각 가게가 몇 년 영업했는지, 같은 동네 같은 업종과 비교하면 어떤지 알려 줍니다. ' +
      '행정안전부 인허가 공개데이터(음식점·카페·미용실·병원·약국·헬스장 등 30개 업종)를 터록이 자리별로 묶은 자료입니다. ' +
      '"이 자리 전에 뭐였어?", "이 건물 1층 장사 잘돼?", "이 상가 계약해도 될까?", "가게 자리 왜 자꾸 바뀌어?" 같은 질문에 쓰세요. ' +
      'address에는 시·군·구가 들어간 도로명 주소를 넣으세요(예: "서울 구로구 디지털로 300"). 지번 주소는 도로명으로 바꿔서 넣어야 정확합니다. 건물 이름이나 가게 이름은 keyword에 넣으세요.',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string', description: '시·군·구가 들어간 도로명 주소. 예: "서울 구로구 디지털로 300", "경기 성남시 분당구 판교역로 235". 층·호수를 알면 붙여도 됩니다(예: "1층").' },
        keyword: { type: 'string', description: '선택. 지금이나 예전 가게 이름, 또는 찾고 싶은 층·호수. 예: "스타벅스", "101호"' },
      },
      required: ['address'],
      additionalProperties: false,
    },
    annotations: { title: '이 자리 이력', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'teorok_area_survival',
    title: '동네 업종 생존율 (터록)',
    description:
      '한국의 시·군·구(원하면 길 이름까지)에서 업종별로 가게가 1년·3년·5년 뒤에도 남아 있을 확률, 절반이 문 닫기까지 걸리는 기간, 최근 3년 개업·폐업 수, 지금 영업 중인 수를 알려 줍니다. ' +
      '"구로디지털단지에 카페 차리면 얼마나 버텨?", "강남구 치킨집 몇 년 가?", "이 동네 무슨 업종이 오래 가?" 같은 창업·상권 질문에 쓰세요. ' +
      '2000년 이후 개업한 가게 기준이며, 아직 영업 중인 가게도 지금까지 영업한 기간만큼 계산에 넣는 생존분석(카플란-마이어) 값입니다.',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'string', description: '시·군·구. 예: "서울 구로구", "경기 수원시 영통구", "제주시"' },
        category: { type: 'string', description: '선택. 업종. 예: 카페, 치킨, 한식, 미용실, 헬스장, 약국. 비우면 업종별 표를 줍니다.' },
        road: { type: 'string', description: '선택. 길 이름으로 좁히기. 예: "디지털로", "연남로"' },
      },
      required: ['region'],
      additionalProperties: false,
    },
    annotations: { title: '동네 업종 생존율', readOnlyHint: true, openWorldHint: false },
  },
];

const MCP_INSTRUCTIONS =
  '터록(teorok.azi-vision.com)은 한국 상가 자리마다 들어왔다 나간 가게 이력을 보여 주는 서비스입니다. ' +
  '자리 하나를 물으면 teorok_place_history, 동네·업종의 생존 가능성을 물으면 teorok_area_survival을 쓰세요. ' +
  '답할 때는 "터록(행정안전부 인허가 데이터)" 기준이라고 밝히고, 인허가에 없는 업종(옷가게·사무실 등)은 나오지 않는다는 점을 기억하세요.';

const mcpHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
};

async function handleMcp(req, env, url) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: mcpHeaders });
  if (req.method === 'GET') {
    if ((req.headers.get('accept') || '').includes('text/event-stream')) return new Response(null, { status: 405, headers: { ...mcpHeaders, allow: 'POST' } });
    return new Response(
      '터록 AI 연결 주소입니다.\n챗GPT·Claude·카카오 플레이MCP에서 이 주소를 "MCP 서버(커넥터)"로 추가하면, AI가 상가 자리 이력과 동네 업종 생존율을 터록 자료로 답합니다.\n주소: ' + SITE + '/mcp\n',
      { headers: { ...mcpHeaders, 'content-type': 'text/plain; charset=utf-8' } }
    );
  }
  if (req.method === 'DELETE') return new Response(null, { status: 204, headers: mcpHeaders });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { ...mcpHeaders, allow: 'GET, POST' } });

  let body;
  try { body = await req.json(); } catch (e) { return rpcOut({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const list = Array.isArray(body) ? body : [body];
  const out = [];
  for (const m of list) {
    const r = await rpcOne(m, env, url);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202, headers: mcpHeaders });
  return rpcOut(Array.isArray(body) ? out : out[0]);
}

const rpcOut = (o) => new Response(JSON.stringify(o), { headers: mcpHeaders });

async function rpcOne(m, env, url) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
    return m && m.id !== undefined ? { jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'Invalid Request' } } : null;
  }
  const isNote = m.id === undefined || m.id === null;
  const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id: m.id, result });
  const err = (code, message) => (isNote ? null : { jsonrpc: '2.0', id: m.id, error: { code, message } });
  const p = m.params || {};
  switch (m.method) {
    case 'initialize': {
      const v = MCP_VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : MCP_VERSIONS[0];
      return ok({
        protocolVersion: v,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'teorok', title: '터록 - 이 자리, 몇 번 바뀌었을까', version: '1.0.0', websiteUrl: SITE },
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'resources/list': return ok({ resources: [] });
    case 'prompts/list': return ok({ prompts: [] });
    case 'tools/call': {
      const args = p.arguments || {};
      try {
        let text;
        if (p.name === 'teorok_place_history') text = await toolPlace(env, url, args);
        else if (p.name === 'teorok_area_survival') text = await toolArea(env, url, args);
        else return err(-32602, 'Unknown tool: ' + p.name);
        return ok({ content: [{ type: 'text', text }], isError: false });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: e && e.userMsg ? e.userMsg : '터록 자료를 읽는 중에 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.' }], isError: true });
      }
    }
    default:
      if (m.method.startsWith('notifications/')) return null;
      return err(-32601, 'Method not found');
  }
}

function userErr(msg) { const e = new Error(msg); e.userMsg = msg; return e; }

// ── 자료 읽기 (최근 본 지역 2곳만 기억해 메모리 아낌) ──
const DATA = new Map();
async function loadJson(env, url, path) {
  const r = await env.ASSETS.fetch(new Request(new URL(path, url.origin).toString()));
  if (!r.ok) throw userErr('터록 자료 파일을 찾지 못했어요.');
  return r.json();
}
let INDEX = null, INDEX_AT = 0;
async function getIndex(env, url) {
  if (!INDEX || Date.now() - INDEX_AT > 600000) { INDEX = await loadJson(env, url, '/data/index.json'); INDEX_AT = Date.now(); }
  return INDEX;
}
async function getRegion(env, url, code) {
  const hit = DATA.get(code);
  if (hit && Date.now() - hit.at < 1800000) { DATA.delete(code); DATA.set(code, hit); return hit; }
  const d = await loadJson(env, url, '/data/' + code + '.json');
  const o = { at: Date.now(), d, stats: new Map() };
  DATA.set(code, o);
  while (DATA.size > 2) DATA.delete(DATA.keys().next().value);
  return o;
}

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const squash = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

// 입력 글에서 지역 찾기. 돌려주는 값: { rg, rest } 또는 { candidates }
function findRegion(idx, text) {
  let t = ' ' + norm(text) + ' ';
  let sido = null;
  for (const [full, al] of SIDO_ALIAS) {
    for (const a of al) {
      const re = new RegExp('(^|\\s)' + a + '(?=\\s|$)');
      if (re.test(t)) { sido = full; t = t.replace(re, ' '); break; }
    }
    if (sido) break;
  }
  const regs = idx.regions.map((r) => {
    const parts = (r.prefix || (r.sido + ' ' + r.name.replace(/^\S+\s/, ''))).split(' ');
    return { r, parts };
  });
  let best = [], bestScore = 0;
  for (const { r, parts } of regs) {
    if (sido && r.sido !== sido) continue;
    const sub = parts.slice(1); // 시도 뒤 (예: 용인시 수지구 / 구로구)
    if (!sub.length) { if (sido === r.sido) { best = [{ r, sub }]; bestScore = 9; } continue; } // 세종처럼 시도 하나뿐인 곳
    let sc = 0;
    for (const w of sub) if (new RegExp('(^|\\s)' + w + '(?=\\s|$)').test(t)) sc += 2;
    const last = sub[sub.length - 1];
    const stem = last.replace(/[구시군]$/, '');
    if (!new RegExp('(^|\\s)' + last + '(?=\\s|$)').test(t) && stem.length >= 2 && new RegExp('(^|\\s)' + stem + '(?=\\s|$)').test(t)) { t = t.replace(new RegExp('(^|\\s)' + stem + '(?=\\s|$)'), ' ' + last); sc += 2; }
    if (!new RegExp('(^|\\s)' + last + '(?=\\s|$)').test(t)) {
      // 구가 없고 시만 있을 때(예: "용인시")는 후보로만
      if (sc > 0) sc = 1; else continue;
    }
    if (sc > bestScore) { best = [{ r, sub }]; bestScore = sc; }
    else if (sc === bestScore) best.push({ r, sub });
  }
  if (!best.length) return { candidates: [] };
  if (best.length > 1 || bestScore < 2) return { candidates: best.map((b) => b.r) };
  let rest = t;
  for (const w of best[0].sub) rest = rest.replace(new RegExp('(^|\\s)' + w + '(?=\\s|$)'), ' ');
  return { rg: best[0].r, rest: norm(rest) };
}

function regionMiss(idx, res, text) {
  if (res.candidates && res.candidates.length) {
    return userErr('"' + text + '"에 해당하는 지역이 여러 곳이에요. 시·군·구를 더 정확히 적어 주세요. 후보: ' + res.candidates.slice(0, 12).map(fullName).join(', '));
  }
  return userErr('"' + text + '"에서 시·군·구를 찾지 못했어요. "서울 구로구 디지털로 300"처럼 시·군·구를 넣어 주세요. 터록은 지금 전국 ' + idx.regions.length + '개 시·군·구를 다루고, 나머지 지역은 차례로 채우는 중이에요.');
}
const fullName = (r) => (r.prefix || r.sido + ' ' + r.name);

const yr = (g) => Math.floor(g);
const ym = (g) => { const y = Math.floor(g); const m = Math.min(12, Math.floor((g - y) * 12) + 1); return y + '.' + String(m).padStart(2, '0'); };
const dur = (a) => {
  if (a < 1 / 12) return '한 달이 안 됨';
  const y = Math.floor(a), m = Math.round((a - y) * 12);
  if (y === 0) return m + '개월';
  return m ? y + '년 ' + m + '개월' : y + '년';
};

// 생존분석(카플란-마이어): rows = [[기간, 닫았나]]
function km(rows) {
  rows.sort((a, b) => a[0] - b[0]);
  let n = rows.length, S = 1, i = 0;
  const pts = [];
  while (i < rows.length) {
    const t = rows[i][0]; let d = 0, c = 0;
    while (i < rows.length && rows[i][0] === t) { if (rows[i][1]) d++; else c++; i++; }
    if (d) { S *= 1 - d / n; pts.push([t, S]); }
    n -= d + c;
  }
  const at = (x) => { let s = 1; for (const [t, v] of pts) { if (t <= x) s = v; else break; } return s; };
  let med = null; for (const [t, v] of pts) if (v <= 0.5) { med = t; break; }
  return { s1: at(1), s3: at(3), s5: at(5), med };
}

function regionStats(o, cat, road) {
  const k = cat + '|' + (road || '');
  if (o.stats.has(k)) return o.stats.get(k);
  const now = o.d.now, rows = [];
  let open = 0, opened3 = 0, closed3 = 0;
  for (const sp of o.d.spots) {
    if (road && !squash(sp[3]).includes(road)) continue;
    for (const [, c, s, e] of sp[6]) {
      if (cat >= 0 && c !== cat) continue;
      const end = e == null ? now : e;
      if (end - s < TEMP) continue;
      if (e == null) open++;
      if (s >= now - 3) opened3++;
      if (e != null && e >= now - 3) closed3++;
      if (s >= 2000) rows.push([end - s, e != null]);
    }
  }
  const r = { n: rows.length, open, opened3, closed3, ...(rows.length >= 8 ? km(rows) : {}) };
  o.stats.set(k, r);
  return r;
}

const pct = (v) => (v == null ? '-' : Math.round(v * 100) + '%');

function matchCat(text) {
  const t = squash(text);
  if (!t) return null;
  const exact = CN.findIndex((c) => squash(c) === t);
  if (exact >= 0) return exact;
  for (const [w, c] of CAT_WORDS) if (t.includes(squash(w))) return c;
  const part = CN.findIndex((c) => squash(c).includes(t) || t.includes(squash(c)));
  return part >= 0 ? part : null;
}

function tokRe(tok) {
  const e = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return /^\d/.test(tok) ? new RegExp('(^|[^\\d])' + e + '(?![\\d])') : new RegExp(e);
}


// 주소 나머지(길 이름·번호·층호)와 가게 이름으로 맞는 자리를 찾아 건물별로 묶음 — AI 창구와 BEFORE가 같이 씀
function matchBuildings(o, restText, keyword) {
  // 주소 나머지를 길 이름·번호·층호로 나눔
  let rest = String(restText || '').replace(/\([^)]*\)/g, ' ').replace(/,/g, ' ');
  rest = rest.replace(/(\S+(?:로|길))\s*(\d+(?:-\d+)?)/, '$1 $2');
  const toks = norm(rest + ' ' + keyword).split(' ').filter(Boolean)
    .map((w) => w.replace(/번지$/, ''));
  const roadTok = toks.find((w) => /(로|길)$/.test(w) && !/^\d/.test(w));
  const numTok = roadTok ? toks[toks.indexOf(roadTok) + 1] : null;
  // 지번 주소(구로동 106-9)
  let lotRe = null;
  if (!roadTok) {
    const m = norm(rest).replace(/(\S+?(?:동|가|리))\s*(산?\d+(?:-\d+)?)/, '$1 $2').match(/(\S+?(?:\d가|동|리))\s(산?\d+(?:-\d+)?)(?![\d-])/);
    if (m) lotRe = new RegExp('(^|\\s)' + m[1] + '\\s' + m[2].replace('-', '\\-') + '(?![\\d-])');
  }
  if (lotRe) {
    const hits = o.d.spots.filter((sp) => lotRe.test(sp[8] || '') || lotRe.test(sp[3].split(',')[0]));
    if (hits.length) {
      const byBk0 = bkIndex(o), B0 = new Map();
      for (const sp of hits) { const k = sp[7] || cleanBase(sp[3]); if (!B0.has(k)) B0.set(k, sp[7] ? byBk0.get(sp[7]) || [sp] : hits.filter((x) => cleanBase(x[3]) === k)); }
      return [...B0.values()].map((sps) => [bestBase(sps), sps]).sort((x, y) => y[1].length - x[1].length);
    }
    return [];
  }

  const scored = [];
  for (const sp of o.d.spots) {
    const addr = sp[3];
    if (roadTok) {
      const base = norm(addr.split(',')[0]);
      const re = new RegExp('\\s' + roadTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s' + (numTok && /^\d/.test(numTok) ? numTok.replace('-', '\\-') + '(?![\\d-])' : ''));
      if (!re.test(base + ' ')) continue;
    }
    const hay = addr + ' ' + sp[6].map((t) => t[0]).join(' ');
    const hayS = squash(hay);
    let sc = 0, miss = 0;
    for (const w of toks) {
      if (w === roadTok || w === numTok) continue;
      if (tokRe(w).test(hay) || hayS.includes(squash(w))) sc++; else miss++;
    }
    if (!roadTok && sc === 0) continue;
    scored.push({ sp, sc, miss });
  }
  if (!scored.length) return [];
  const best = Math.max(...scored.map((x) => x.sc - x.miss));
  let hits = scored.filter((x) => x.sc - x.miss === best).map((x) => x.sp);

  // 같은 건물(좌표가 같은 곳)의 옛 기록(지번 주소만 있는 것)까지 함께 묶음
  const byBk = bkIndex(o);
  const B = new Map();
  for (const sp of hits) {
    const k = sp[7] || cleanBase(sp[3]);
    if (B.has(k)) continue;
    const all = sp[7] ? byBk.get(sp[7]) || [sp] : hits.filter((x) => cleanBase(x[3]) === k);
    B.set(k, all);
  }
  return [...B.values()].map((sps) => [bestBase(sps), sps]).sort((x, y) => y[1].length - x[1].length);
}

function bkIndex(o) {
  if (o.bk) return o.bk;
  const M = new Map();
  for (const sp of o.d.spots) if (sp[7]) { if (!M.has(sp[7])) M.set(sp[7], []); M.get(sp[7]).push(sp); }
  o.bk = M;
  return M;
}
// 도로명 주소가 있는 기록을 건물 대표 주소로
function bestBase(sps) {
  const road = sps.map((sp) => cleanBase(sp[3])).filter((b) => /(로|길)\s*\d/.test(b));
  const pick = road.length ? road : sps.map((sp) => cleanBase(sp[3]));
  const cnt = {};
  for (const b of pick) cnt[b] = (cnt[b] || 0) + 1;
  return Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0];
}
// 호수가 적히지 않은 옛 기록 줄을, 바로 뒤를 이은 호실 줄에 붙임(그 줄이 하나뿐일 때만)
function mergeUnits(units) {
  const named = units.filter((u) => u.label), bare = units.filter((u) => !u.label);
  const keep = [];
  for (const u of bare) {
    const end = Math.max(...u.t.map((t) => t[3] == null ? 9999 : t[3]));
    if (end > 9000) { keep.push(u); continue; }
    const cand = named.filter((n) => { const st = Math.min(...n.t.map((t) => t[2])); return st >= end - 0.05 && st - end < 3; });
    if (cand.length === 1) { const n = cand[0]; n.t = u.t.map((t) => t.length > 4 ? t : t.concat(1)).concat(n.t).sort((a, b) => a[2] - b[2]); n.merged = true; }
    else keep.push(u);
  }
  return named.concat(keep);
}

async function toolPlace(env, url, a) {
  const address = norm(a.address), keyword = norm(a.keyword);
  if (!address) throw userErr('주소를 넣어 주세요. 예: "서울 구로구 디지털로 300"');
  const idx = await getIndex(env, url);
  const fr = findRegion(idx, address);
  if (!fr.rg) throw regionMiss(idx, fr, address);
  const o = await getRegion(env, url, fr.rg.code);
  const now = o.d.now;

  const blds = matchBuildings(o, fr.rest, keyword);
  if (!blds.length) {
    throw userErr(fullName(fr.rg) + '에서 "' + norm(fr.rest + ' ' + keyword) + '"에 맞는 자리를 찾지 못했어요. 도로명 주소(길 이름과 건물 번호)로 다시 물어봐 주세요. 터록은 인허가가 필요한 업종(음식점·카페·미용실·병원·약국·헬스장 등)만 담고 있어요.');
  }
  const lines = [];
  lines.push('터록 자료 기준 (' + fullName(fr.rg) + ', 행정안전부 인허가 공개데이터, ' + (o.d.upd || '').slice(0, 10) + ' 갱신)');
  if (blds.length > 1) lines.push('맞는 건물이 ' + blds.length + '곳이라 앞의 ' + Math.min(3, blds.length) + '곳만 보여 줍니다. 더 정확히 하려면 건물 번호나 층·호수를 넣어 주세요.');
  for (const [base, sps] of blds.slice(0, 3)) {
    lines.push('');
    lines.push('■ ' + base);
    // 자리(같은 호실에서 차례로 바뀐 가게 줄)별로 정리
    let allTen = [], temp = 0;
    const seen = {};
    const units = mergeUnits(sps.map((sp) => {
      const real = sp[6].filter((t) => (t[3] == null ? now : t[3]) - t[2] >= TEMP);
      temp += sp[6].length - real.length;
      allTen.push(...real);
      return { label: unitLabel(sp), t: real };
    }).filter((u) => u.t.length)).map((u) => {
      const l = u.label || '층·호 미상';
      seen[l] = (seen[l] || 0) + 1;
      return [l, u.t];
    }).sort((x, y) => y[1].length - x[1].length);
    const cnt = {};
    for (const x of units) if (seen[x[0]] > 1) { cnt[x[0]] = (cnt[x[0]] || 0) + 1; x[0] += ' (' + cnt[x[0]] + ')'; }

    const closed = allTen.filter((t) => t[3] != null);
    const openNow = allTen.filter((t) => t[3] == null);
    const avgClosed = closed.length ? closed.reduce((s, t) => s + (t[3] - t[2]), 0) / closed.length : null;
    const first = allTen.length ? Math.min(...allTen.map((t) => t[2])) : null;
    lines.push('요약: 이 건물에서 가게가 들어선 자리 ' + units.length + '곳, ' + (first ? yr(first) + '년부터 ' : '') + '인허가 가게 ' + allTen.length + '곳 기록, 그중 ' + closed.length + '곳 폐업, 지금 영업 중 ' + openNow.length + '곳' +
      (avgClosed != null ? ', 문 닫은 가게는 평균 ' + dur(avgClosed) + ' 영업' : '') + (temp ? ' (한 달 안쪽 행사·임시 기록 ' + temp + '건은 뺌)' : ''));

    // 업종 비교: 이 건물에서 문 닫은 가게들의 업종 기준 동네 중앙값과 비교
    const catCount = {};
    for (const t of allTen) catCount[t[1]] = (catCount[t[1]] || 0) + 1;
    const topCats = Object.entries(catCount).filter(([c]) => +c !== 17).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([c]) => +c);
    const cmp = [];
    for (const c of topCats) {
      const st = regionStats(o, c, null);
      const here = closed.filter((t) => t[1] === c);
      if (st.med != null && here.length) {
        const h = here.reduce((s, t) => s + (t[3] - t[2]), 0) / here.length;
        cmp.push(CN[c] + ': 이 건물 폐업 가게 평균 ' + dur(h) + ' / ' + fr.rg.name + ' 같은 업종 절반이 닫는 시점 ' + dur(st.med));
      } else if (st.s3 != null) {
        cmp.push(CN[c] + ': ' + fr.rg.name + ' 같은 업종 3년 생존 ' + pct(st.s3));
      }
    }
    if (cmp.length) lines.push('동네 비교: ' + cmp.join(' · '));

    let shown = 0;
    for (const [u, ts] of units) {
      if (shown >= 12) { lines.push('…외 ' + (units.length - shown) + '자리 더 있음'); break; }
      shown++;
      const kw = keyword ? squash(keyword) : '';
      const list = ts.slice(-8).map((t) => {
        const end = t[3] == null ? now : t[3];
        const mark = kw && squash(t[0]).includes(kw) ? ' ◀' : '';
        return t[0] + '(' + CN[t[1]] + ', ' + ym(t[2]) + '~' + (t[3] == null ? '영업 중' : ym(t[3])) + ', ' + dur(end - t[2]) + ')' + mark;
      });
      lines.push('- ' + u + ': ' + (ts.length > 8 ? '앞선 ' + (ts.length - 8) + '곳 생략 → ' : '') + list.join(' → '));
    }
  }
  lines.push('');
  lines.push('참고: 인허가가 필요 없는 업종(옷가게·사무실·학원 등)은 빠져 있고, 같은 건물이라도 층·호수가 신고되지 않은 가게는 따로 묶일 수 있어요.');
  lines.push('지도에서 보기: ' + SITE + '/');
  return lines.join('\n');
}

async function toolArea(env, url, a) {
  const region = norm(a.region);
  if (!region) throw userErr('시·군·구를 넣어 주세요. 예: "서울 구로구"');
  const idx = await getIndex(env, url);
  const fr = findRegion(idx, region);
  if (!fr.rg) throw regionMiss(idx, fr, region);
  const o = await getRegion(env, url, fr.rg.code);
  const road = squash(a.road || '') || null;
  const lines = [];
  const where = fullName(fr.rg) + (road ? ' ' + norm(a.road) : '');
  lines.push('터록 자료 기준 (' + where + ', 행정안전부 인허가 공개데이터, ' + (o.d.upd || '').slice(0, 10) + ' 갱신)');
  lines.push('2000년 이후 개업 가게 기준 생존분석. "1년 생존"은 문 연 가게가 1년 뒤에도 남아 있을 확률, "절반 폐업"은 절반이 문 닫기까지 걸리는 기간입니다.');

  if (a.category) {
    const c = matchCat(a.category);
    if (c == null) throw userErr('"' + a.category + '" 업종을 찾지 못했어요. 터록 업종: ' + CN.join(', '));
    const cats = c === -1 ? [0, 1, 2, 3, 4, 5, 6, 7] : [c];
    for (const ci of cats) {
      const st = regionStats(o, ci, road);
      lines.push('');
      lines.push('■ ' + CN[ci]);
      if (st.n < 8) { lines.push('기록이 ' + st.n + '건뿐이라 확률을 내기 어려워요. 지금 영업 중 ' + st.open + '곳.'); continue; }
      lines.push('1년 생존 ' + pct(st.s1) + ' · 3년 생존 ' + pct(st.s3) + ' · 5년 생존 ' + pct(st.s5) + ' · 절반 폐업 ' + (st.med != null ? dur(st.med) : '5년 넘게 절반 이상 남음'));
      lines.push('지금 영업 중 ' + st.open + '곳 · 최근 3년 개업 ' + st.opened3 + '곳 / 폐업 ' + st.closed3 + '곳 · 계산에 쓴 가게 ' + st.n + '곳');
      if (!road) {
        const all = regionStats(o, -1, null);
        if (all.s3 != null && st.s3 != null) lines.push('같은 지역 전체 업종 3년 생존 ' + pct(all.s3) + '와 비교: ' + (st.s3 >= all.s3 ? '더 오래 가는 편' : '더 빨리 바뀌는 편'));
      }
    }
  } else {
    const rows = [];
    for (let ci = 0; ci < CN.length; ci++) {
      if (ci === 17) continue;
      const st = regionStats(o, ci, road);
      if (st.n >= 20 && st.s3 != null) rows.push([ci, st]);
    }
    rows.sort((x, y) => y[1].s3 - x[1].s3);
    lines.push('');
    lines.push('업종 | 1년 생존 | 3년 생존 | 5년 생존 | 절반 폐업 | 지금 영업 | 최근3년 개업/폐업');
    for (const [ci, st] of rows) {
      lines.push(CN[ci] + ' | ' + pct(st.s1) + ' | ' + pct(st.s3) + ' | ' + pct(st.s5) + ' | ' + (st.med != null ? dur(st.med) : '5년+') + ' | ' + st.open + ' | ' + st.opened3 + '/' + st.closed3);
    }
    if (!rows.length) lines.push('이 범위에는 계산할 만큼 기록이 많지 않아요.');
  }
  lines.push('');
  lines.push('참고: 인허가 업종만 담겨 있고(옷가게·학원 등 제외), 같은 사장이 이름만 바꾼 경우 따로 셀 수 있어요.');
  lines.push('지도에서 보기: ' + SITE + '/');
  return lines.join('\n');
}


// ───────────────────────── BEFORE (이 자리, 전에는?) ─────────────────────────
// before.azi-vision.com (또는 teorok.azi-vision.com/before/) — 주소 몇 글자로 바로 결과가 나오는 가벼운 화면
// 화면 파일은 /before/ 폴더, 자료는 아래 /api/before/* 에서 주소 하나 몫만 보냄

const B_ORIGINS = ['https://before.azi-vision.com', 'https://teorok.azi-vision.com'];
function bHeaders(req, extra) {
  const o = req.headers.get('origin') || '';
  return {
    'content-type': 'application/json; charset=utf-8',
    // 대표님 다른 앱(누수 등 *.azi-vision.com)에서도 BEFORE 자료를 불러 쓸 수 있게
    'access-control-allow-origin': B_ORIGINS.includes(o) || /^https:\/\/[a-z0-9-]+\.azi-vision\.com$/.test(o) ? o : B_ORIGINS[0],
    vary: 'origin',
    ...extra,
  };
}
const bJson = (req, data, status = 200, cache = 'public, max-age=600') =>
  new Response(JSON.stringify(data), { status, headers: bHeaders(req, { 'cache-control': cache }) });

async function serveBefore(req, env, url) {
  const onSub = url.hostname.startsWith('before.');
  let path = url.pathname;
  if (!onSub && (path === '/before')) return Response.redirect(url.origin + '/before/' + url.search, 301);
  if (onSub) path = '/before' + (path === '/' ? '/' : path);
  if (path === '/before/sitemap.xml' || /^\/before\/sitemap-[a-z0-9_-]+\.xml$/.test(path)) return beforeSitemap(env, url, path, onSub);
  if (path === '/before/robots.txt') {
    const base = onSub ? 'https://before.azi-vision.com/' : SITE + '/before/';
    return new Response('User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ' + base + 'sitemap.xml\n', { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400' } });
  }
  if (path === '/before/' || path === '/before/index.html') {
    const r = await env.ASSETS.fetch(new Request(new URL('/before/index.html', url.origin).toString()));
    let html = await r.text();
    const a = norm(url.searchParams.get('a')).replace(/[<>"&]/g, '').slice(0, 60);
    const base = onSub ? 'https://before.azi-vision.com/' : SITE + '/before/';
    const canon = a ? base + '?' + new URLSearchParams({ r: (url.searchParams.get('r') || '').slice(0, 20), a }).toString() : base;
    if (a) {
      const t = a + ', 전에 무슨 가게가 있었을까?';
      html = html.replace(/<title>[^<]*<\/title>/, '<title>' + t + ' | BEFORE</title>')
        .replace(/(<meta property="og:title" content=")[^"]*/, '$1' + t)
        .replace(/(<meta name="description" content=")[^"]*/, '$1' + a + ' 자리에 들어왔다 나간 가게와 각각의 영업 기간을 바로 확인해요.');
    }
    html = html.replace(/(<meta property="og:url" content=")[^"]*/, '$1' + canon).replace(/(<link rel="canonical" href=")[^"]*/, '$1' + canon);
    if (a) {
      // 검색 로봇도 읽을 수 있게 결과 요약을 화면 파일에 미리 넣어 둠 (앱이 뜨면 바로 실제 화면으로 바뀜)
      try {
        const q = new URL(url.origin + '/api/before/place');
        q.searchParams.set('q', a); const rc = url.searchParams.get('r'); if (rc) q.searchParams.set('r', rc.slice(0, 20));
        const pr = await handleBeforeApi(new Request(q.toString()), env, q);
        const d = await pr.json();
        const b = d && d.buildings && d.buildings[0];
        if (b) {
          const e = (x) => String(x == null ? '' : x).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
          const ym = (v) => { const y = Math.floor(v), m = Math.min(12, Math.floor((v - y) * 12) + 1); return y + '.' + String(m).padStart(2, '0'); };
          const cats = (typeof CN !== 'undefined' ? CN : {});
          const li = (b.units || []).slice(0, 30).map((u) => '<li><b>' + e(u.label || '층·호 표시 없음') + '</b> ' + u.t.map((t) => e(t[0]) + '(' + e(cats[t[1]] || '') + ', ' + ym(t[2]) + '~' + (t[3] == null ? '영업 중' : ym(t[3])) + ')').join(', ') + '</li>').join('');
          const ssr = '<article class="ssr"><h1>' + e(b.a) + ' 자리 이력</h1><p>' + e(d.region ? d.region.full : '') + ' · 기록된 가게 ' + (b.total || 0) + '곳</p><ul>' + li + '</ul></article>';
          html = html.replace('<main class="wrap" id="main"></main>', '<main class="wrap" id="main">' + ssr + '</main>');
          const names = [...new Set((b.units || []).flatMap((u) => u.t.map((t) => t[0])))].slice(0, 6).join(', ');
          if (names) html = html.replace(/(<meta name="description" content=")[^"]*/, '$1' + e(a) + ' 자리 가게 이력: ' + e(names) + ' 등 ' + (b.total || 0) + '곳과 각각의 영업 기간.');
        }
      } catch (err) { /* 요약을 못 만들어도 화면은 그대로 */ }
    }
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' } });
  }
  return env.ASSETS.fetch(new Request(new URL(path + url.search, url.origin).toString(), req));
}

// 검색 노출용 주소 목록 (지역별로 나눠서, 가게 기록 2곳 이상인 건물만)
async function beforeSitemap(env, url, path, onSub) {
  const base = onSub ? 'https://before.azi-vision.com/' : SITE + '/before/';
  const xe = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const hdr = { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=86400' };
  const idx = await getIndex(env, url);
  if (path.endsWith('/sitemap.xml')) {
    const body = (idx.regions || []).map((r) => '<sitemap><loc>' + base + 'sitemap-' + r.code + '.xml</loc></sitemap>').join('');
    return new Response('<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + body + '</sitemapindex>', { headers: hdr });
  }
  const code = path.match(/sitemap-([a-z0-9_-]+)\.xml$/)[1];
  if (!(idx.regions || []).some((r) => r.code === code)) return new Response('not found', { status: 404 });
  let o; try { o = await getRegion(env, url, code); } catch (e) { return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', { headers: hdr }); }
  const L = regionBases(o).filter((b) => b.n >= 2).slice(0, 45000);
  const body = L.map((b) => '<url><loc>' + xe(base + '?' + new URLSearchParams({ r: code, a: b.base }).toString()) + '</loc></url>').join('');
  return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + body + '</urlset>', { headers: hdr });
}

// 층·호 표시: 도로명 주소의 층호가 없으면 지번 주소의 건물명 뒤 호수라도
const unitLabel = (sp) => {
  const l = norm(sp[5] || '');
  if (l && /층|호/.test(l)) return l;
  const m = String(sp[3]).match(/(지하\s*\d+층|\d+층)?\s*(\d+)\s*호/);
  return m ? norm((m[1] || '') + ' ' + m[2] + '호') : norm(sp[4] && /\d/.test(sp[4]) ? sp[4] : '');
};
// 주소 끝의 '(원효로2가' 같은 괄호 꼬리와 겹친 띄어쓰기를 정리
const cleanBase = (addr) => String(addr).split(',')[0].replace(/\s*[(\[].*$/, '').replace(/[)\]\s]+$/, '').replace(/\s+/g, ' ').trim();

function regionBases(o) {
  if (o.bases) return o.bases;
  const M = new Map();
  for (const sp of o.d.spots) {
    const base = cleanBase(sp[3]);
    let b = M.get(base);
    if (!b) { b = { base, n: 0, open: [], names: [] }; M.set(base, b); }
    for (const t of sp[6]) {
      if ((t[3] == null ? o.d.now : t[3]) - t[2] < TEMP) continue;
      b.n++;
      b.names.push(t[0]);
      if (t[3] == null) b.open.push(t[0]);
    }
  }
  o.bases = [...M.values()].filter((b) => b.n);
  for (const b of o.bases) b.key = squash(b.base);
  return o.bases;
}

async function regionFor(env, url, req) {
  const idx = await getIndex(env, url);
  const code = (url.searchParams.get('r') || '').slice(0, 20);
  let rg = idx.regions.find((r) => r.code === code) || null;
  let rest = norm(url.searchParams.get('q') || url.searchParams.get('a') || '');
  const fr = findRegion(idx, rest);
  if (fr.rg) { rg = fr.rg; rest = fr.rest; }
  return { idx, rg, rest };
}

async function handleBeforeApi(req, env, url) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: bHeaders(req, { 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' }) });
  if (req.method !== 'GET') return bJson(req, { error: 'method' }, 405, 'no-store');
  const name = url.pathname.slice('/api/before/'.length);
  try {
    if (name === 'bld') return beforeBld(req, env, url);
    if (name === 'stores') return beforeStores(req, env, url);
    if (name === 'trade') return beforeTrade(req, env, url);
    if (name === 'regions') {
      const idx = await getIndex(env, url);
      return bJson(req, {
        cats: CN, upd: idx.upd,
        regions: idx.regions.map((r) => ({ code: r.code, name: r.name, sido: r.sido, prefix: fullName(r), c: r.c, n: r.n })),
        pending: (idx.pending || []).map((r) => ({ code: r.code, name: r.name, sido: r.sido, prefix: fullName(r) })),
      });
    }
    const { idx, rg, rest } = await regionFor(env, url, req);
    if (!rg) return bJson(req, { error: 'region', msg: '지역을 먼저 골라 주세요.' }, 200, 'no-store');
    const o = await getRegion(env, url, rg.code);
    const region = { code: rg.code, name: rg.name, full: fullName(rg) };

    if (name === 'suggest') {
      const toks = norm(rest).split(' ').filter(Boolean).map(squash).slice(0, 5);
      if (!toks.length) return bJson(req, { region, items: [] });
      if (/(?:동|가|리)\s*산?\d/.test(norm(rest)) && !/(?:로|길)\s*\d/.test(norm(rest))) {
        const mb = matchBuildings(o, rest, '');
        if (mb.length) return bJson(req, { region, items: mb.slice(0, 8).map(([base, sps]) => ({ a: base.slice(fullName(rg).length).trim(), full: base, n: sps.reduce((v, sp) => v + sp[6].length, 0), now: sps.flatMap((sp) => sp[6]).filter((t) => t[3] == null).slice(-2).map((t) => t[0]), hit: null })) });
      }
      const pre = squash(fullName(rg));
      const out = [];
      for (const b of regionBases(o)) {
        const addrPart = b.key.slice(pre.length);
        if (!b.words) b.words = b.base.slice(fullName(rg).length).trim().toLowerCase().split(/\s+/);
        let sc = 0, ok = true, hitName = null;
        for (const w of toks) {
          if (addrPart.includes(w)) { sc += b.words.includes(w) ? 4 : b.words.some((x) => x.startsWith(w)) ? 3 : 1; continue; }
          const nm = b.names.find((x) => squash(x).includes(w));
          if (nm) { sc += 1; hitName = hitName || nm; continue; }
          ok = false; break;
        }
        if (!ok) continue;
        out.push({ sc: sc + Math.min(b.n, 30) / 100, a: b.base.slice(fullName(rg).length).trim(), full: b.base, n: b.n, now: b.open.slice(-2), hit: hitName });
        if (out.length > 400) break;
      }
      out.sort((x, y) => y.sc - x.sc || y.n - x.n);
      return bJson(req, { region, items: out.slice(0, 8).map(({ sc, ...x }) => x) });
    }

    if (name === 'place') {
      const blds = matchBuildings(o, rest, norm(url.searchParams.get('k')));
      if (!blds.length) {
        // 길 이름은 맞는데 그 번호에 기록이 없으면, 같은 길의 가까운 번호를 골라 보게
        const m = norm(rest).replace(/(\S+(?:로|길))\s*(\d+)/, '$1 $2').match(/(\S+(?:로|길))\s(\d+)/);
        if (m) {
          const near = matchBuildings(o, m[1], '');
          const want = +m[2], numOf = (b) => { const x = b.slice(fullName(rg).length).trim().match(/(?:로|길)\s(\d+)/); return x ? +x[1] : 1e9; };
          const L = near.map(([base, sps]) => ({ a: base.slice(fullName(rg).length).trim(), full: base, n: sps.flatMap((sp) => sp[6]).filter((t) => realT(t, o.d.now)).length, hit: '', open: sps.flatMap((sp) => sp[6]).filter((t) => t[3] == null).slice(-2).map((t) => t[0]), d: Math.abs(numOf(base) - want) }))
            .filter((x) => x.a.startsWith(m[1])).sort((x, y) => x.d - y.d).slice(0, 12);
          if (L.length) return bJson(req, { region, now: o.d.now, buildings: [], choices: L, total: L.length, nearMiss: m[1] + ' ' + m[2] });
        }
      }
      const now = o.d.now;
      const area = regionStats(o, -1, null);
      const out = blds.slice(0, 3).map(([base, sps]) => {
        const allUnits = mergeUnits(sps.map((sp) => ({
          label: unitLabel(sp),
          t: sp[6].filter((t) => t[2] > 1901 && (t[3] == null ? now : t[3]) - t[2] >= TEMP),
        })).filter((u) => u.t.length)).map((u) => {
          // 같은 이름으로 곧바로 다시 신고한 기록(주인 바뀜·재신고)은 한 가게로 이어 붙임
          const T = u.t.slice().sort((a, b) => a[2] - b[2]), M = [];
          for (const t of T) {
            const p = M[M.length - 1];
            if (p && p[3] != null && Math.abs(t[2] - p[3]) < 0.5) {
              const x = squash(p[0]).replace(/[()（）주식회사㈜]/g, ''), y = squash(t[0]).replace(/[()（）주식회사㈜]/g, '');
              let c = 0; while (c < x.length && c < y.length && x[c] === y[c]) c++;
              // 같은 이름 재신고, 또는 '스타벅스한강진역점→스타벅스한강진역R점'처럼 이름만 살짝 바꾼 경우(한 달 안에 이어짐)
              if (x === y || (Math.abs(t[2] - p[3]) < 0.1 && c >= 5 && c >= Math.min(x.length, y.length) - 2)) { M[M.length - 1] = [t[0], t[1], p[2], t[3], ...t.slice(4)]; continue; }
            }
            M.push(t);
          }
          return { ...u, t: M };
        }).sort((x, y) => y.t.length - x.t.length);
        // 찾는 가게(이름·층호)가 있는 자리를 앞으로
        const kw = squash(url.searchParams.get('k') || '') , qs = norm(rest).split(' ').filter((w) => w.length >= 2 && !/^\d/.test(w) && !/(로|길)$/.test(w)).map(squash);
        const want = [kw, ...qs].filter(Boolean);
        let focus = -1;
        if (want.length) focus = allUnits.findIndex((u) => want.some((w) => squash(u.label + ' ' + u.t.map((t) => t[0]).join(' ')).includes(w)));
        if (focus > 0) allUnits.unshift(allUnits.splice(focus, 1)[0]), focus = 0;
        if (focus < 0 && allUnits.length && allUnits.length <= 3) focus = 0;
        const units = allUnits.slice(0, 60);
        const all = allUnits.flatMap((u) => u.t);
        const closed = all.filter((t) => t[3] != null);
        const cats = {};
        for (const t of all) cats[t[1]] = (cats[t[1]] || 0) + 1;
        const cmp = Object.keys(cats).map(Number).filter((c) => c !== 17).sort((a, b) => cats[b] - cats[a]).slice(0, 4).map((c) => {
          const st = regionStats(o, c, null), here = closed.filter((t) => t[1] === c);
          return { c, med: st.med, s3: st.s3, here: here.length ? here.reduce((s, t) => s + t[3] - t[2], 0) / here.length : null, n: here.length };
        });
        const lat = sps.reduce((v, sp) => v + sp[1], 0) / sps.length, lng = sps.reduce((v, sp) => v + sp[2], 0) / sps.length;
        return {
          base, a: base.slice(fullName(rg).length).trim(), units, unitCount: allUnits.length, cmp, lat: +lat.toFixed(6), lng: +lng.toFixed(6), focus,
          lot: sps.map((sp) => sp[8]).find(Boolean) || '',
          total: all.length, closed: closed.length, open: all.length - closed.length,
          // 화면에는 자리 60곳까지만 보내므로, 요약 숫자는 모든 자리로 여기서 셈
          stat: (() => { const op = all.filter((t) => t[3] == null).sort((x, y) => x[2] - y[2]), rc = closed.filter((t) => t[3] >= now - 10);
            return { lo: op[0] ? [op[0][0], op[0][2]] : null, rc: rc.length, rAvg: rc.length ? rc.reduce((v, t) => v + t[3] - t[2], 0) / rc.length : null, lastClose: closed.length ? Math.max(...closed.map((t) => t[3])) : null }; })(),
          avg: closed.length ? closed.reduce((s, t) => s + t[3] - t[2], 0) / closed.length : null,
          first: all.length ? Math.min(...all.map((t) => t[2])) : null,
        };
      });
      // 번호 없이 이름·동네만 친 경우, 여러 건물이 걸리면 하나를 멋대로 고르지 않고 고르게 함
      const hasNum = /\d/.test(rest) || !!url.searchParams.get('k');
      if (!hasNum && blds.length > 1) {
        const qn = squash(rest);
        const choices = blds.slice(0, 30).map(([base, sps]) => {
          const ts = sps.flatMap((sp) => sp[6]).filter((t) => realT(t, now));
          const hit = ts.find((t) => qn && squash(t[0]).includes(qn));
          return { a: base.slice(fullName(rg).length).trim(), full: base, n: ts.length, hit: hit ? hit[0] : '', open: ts.filter((t) => t[3] == null).slice(-2).map((t) => t[0]) };
        });
        return bJson(req, { region, now, upd: o.d.upd, areaMed: area.med, areaS3: area.s3, buildings: [], choices, total: blds.length });
      }
      return bJson(req, { region, now, upd: o.d.upd, areaMed: area.med, areaS3: area.s3, buildings: out, more: Math.max(0, blds.length - 3) });
    }

    if (name === 'near') {
      const lat = +url.searchParams.get('lat'), lng = +url.searchParams.get('lng');
      const rad = Math.min(1000, Math.max(100, +url.searchParams.get('rad') || 300));
      const c = matchCat(url.searchParams.get('c') || '');
      const last = +url.searchParams.get('last');
      const now = o.d.now, out = { region };
      if (lat && lng && c != null) {
        const ky = 110540, kx = 111320 * Math.cos(lat * Math.PI / 180);
        let open = 0, opened3 = 0, closed3 = 0, life = 0, nc = 0; const names = [];
        for (const sp of o.d.spots) {
          const dy = (sp[1] - lat) * ky, dx = (sp[2] - lng) * kx;
          if (dy * dy + dx * dx > rad * rad) continue;
          for (const t of sp[6]) {
            if (c >= 0 && t[1] !== c) continue;
            const end = t[3] == null ? now : t[3];
            if (end - t[2] < TEMP) continue;
            if (t[3] == null) { open++; names.push([t[0], t[2], Math.round(Math.sqrt(dx * dx + dy * dy))]); }
            if (t[2] >= now - 3) opened3++;
            if (t[3] != null && t[3] >= now - 3) { closed3++; }
            if (t[3] != null) { life += t[3] - t[2]; nc++; }
          }
        }
        names.sort((a, b) => a[2] - b[2]);
        out.local = { cat: c >= 0 ? CN[c] : '전체 업종', rad, open, opened3, closed3, avg: nc ? life / nc : null, near: names.slice(0, 5) };
      }
      if (!isNaN(last) && url.searchParams.has('last')) {
        if (!o.trans) {
          const T = {};
          for (const sp of o.d.spots) { const L = sp[6]; for (let i = 0; i + 1 < L.length; i++) { const a = L[i][1], b = L[i + 1][1]; if (L[i + 1][2] - (L[i][3] || 0) > 3) continue; (T[a] = T[a] || {})[b] = (T[a][b] || 0) + 1; } }
          o.trans = T;
        }
        const row = o.trans[last] || {}, tot = Object.values(row).reduce((a, b) => a + b, 0);
        out.next = { from: CN[last], n: tot, top: Object.entries(row).filter(([k]) => +k !== 17).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => ({ cat: CN[k], p: v / tot })) };
      }
      return bJson(req, out);
    }

    if (name === 'hood') {
      // 지역 한눈에: 지금 영업 중·최근 1년 생기고 닫은 곳·오래된 가게·업종 구성
      const now = o.d.now; let open = 0, op1 = 0, cl1 = 0, total = 0; const oldest = [], newest = [], cat = {};
      for (const sp of o.d.spots) {
        const base = cleanBase(sp[3] || '').replace(/\s*\(.*$/, '');
        for (const t of sp[6]) {
          total++;
          if (!(t[2] > 1901)) continue; // 날짜가 비어 1900년으로 찍힌 기록은 빼기
          if (t[3] == null) { open++; cat[t[1]] = (cat[t[1]] || 0) + 1; oldest.push([t[0], CN[t[1]] || '', t[2], base]); if (t[2] >= now - 1) newest.push([t[0], CN[t[1]] || '', t[2], base]); }
          if (t[2] >= now - 1) op1++;
          if (t[3] != null && t[3] >= now - 1) cl1++;
        }
      }
      oldest.sort((x, y) => x[2] - y[2]); newest.sort((x, y) => y[2] - x[2]);
      const cats = Object.entries(cat).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([c, n]) => [CN[c] || '', n]);
      return bJson(req, { region, now, total, open, op1, cl1, oldest: oldest.slice(0, 5), newest: newest.slice(0, 5), cats, med: regionStats(o, -1, null).med });
    }
    if (name === 'area') {
      const c = matchCat(url.searchParams.get('c') || '');
      const road = squash(url.searchParams.get('road') || '') || null;
      if (c == null) return bJson(req, { region, error: 'cat' });
      const st = regionStats(o, c, road), all = regionStats(o, -1, road);
      return bJson(req, { region, c, cat: c >= 0 ? CN[c] : '전체 업종', ...st, allS3: all.s3, allMed: all.med });
    }
    return bJson(req, { error: 'not found' }, 404, 'no-store');
  } catch (e) {
    return bJson(req, { error: 'fail', msg: e && e.userMsg ? e.userMsg : '잠시 뒤 다시 시도해 주세요.' }, 200, 'no-store');
  }
}


// ── 건물 정보(건축물대장): 준공연도·층수·용도·호실별 면적 ──
// 주소의 법정동코드(b)·번(bun)·지(ji)는 화면이 카카오 주소 검색으로 알아내서 보냄
async function bldApi(env, op, q) {
  const u = 'https://apis.data.go.kr/1613000/BldRgstHubService/' + op + '?' + new URLSearchParams({ serviceKey: env.DATA_GO_KR_KEY, _type: 'json', numOfRows: '100', pageNo: '1', ...q });
  // 실패(null)와 '기록 없음'([])을 구분하고, 실패하면 한 번 더 물어봄
  let j = null;
  for (let k = 0; k < 2 && !j; k++) {
    try { const r = await fetch(u, { cf: { cacheTtl: 86400 } }); if (r.ok) { const x = await r.json(); if (x && x.response && x.response.body) j = x; } } catch (e) {}
  }
  if (!j) return null;
  const it = j && j.response && j.response.body && j.response.body.items;
  const a = it && it.item;
  return Array.isArray(a) ? a : a ? [a] : [];
}
async function beforeBld(req, env, url) {
  if (!env.DATA_GO_KR_KEY) return bJson(req, { error: 'nokey' }, 200, 'no-store');
  const b = (url.searchParams.get('b') || '').replace(/\D/g, '');
  const bun = (url.searchParams.get('bun') || '').replace(/\D/g, '');
  const ji = (url.searchParams.get('ji') || '0').replace(/\D/g, '') || '0';
  if (b.length !== 10 || !bun) return bJson(req, { error: 'addr' }, 200, 'no-store');
  const hos = (url.searchParams.get('ho') || '').split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean).slice(0, 12);
  const cacheKey = new Request('https://cache.before/bld/' + b + '/' + bun + '/' + ji + '/' + hos.join('_'));
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return new Response(hit.body, { headers: bHeaders(req, { 'cache-control': 'public, max-age=86400' }) });
  const base = { sigunguCd: b.slice(0, 5), bjdongCd: b.slice(5), platGbCd: '0', bun: bun.padStart(4, '0'), ji: ji.padStart(4, '0') };
  if (url.searchParams.get('dbg') === '1') {
    const u = 'https://apis.data.go.kr/1613000/BldRgstHubService/getBrTitleInfo?' + new URLSearchParams({ serviceKey: env.DATA_GO_KR_KEY, _type: 'json', numOfRows: '100', pageNo: '1', ...base });
    const a1 = await fetch(u, { cf: { cacheTtl: 86400 } }).then((r) => r.status + ' ' + r.headers.get('cf-cache-status') + ' ' + r.text().then((t) => t)).catch((e) => 'err ' + e);
    const t1 = await fetch(u, { cf: { cacheTtl: 86400 } }).then(async (r) => r.status + ' ' + r.headers.get('cf-cache-status') + ' ' + (await r.text()).slice(0, 300)).catch((e) => 'err ' + e);
    const t2 = await fetch(u + '&_=' + Date.now()).then(async (r) => r.status + ' ' + (await r.text()).slice(0, 300)).catch((e) => 'err ' + e);
    return bJson(req, { cached: t1, fresh: t2, a1: String(a1).slice(0, 10) }, 200, 'no-store');
  }
  const t0 = await bldApi(env, 'getBrTitleInfo', base);
  const titles = t0 || [];
  const main = titles.filter((t) => String(t.mainAtchGbCdNm || '').includes('주')).sort((x, y) => (+y.totArea || 0) - (+x.totArea || 0))[0] || titles[0];
  const out = { ok: true, ho: {}, fail: t0 === null };
  if (main) {
    out.name = main.bldNm || '';
    out.done = String(main.useAprDay || '').trim();
    out.use = main.mainPurpsCdNm || '';
    out.up = +main.grndFlrCnt || 0;
    out.down = +main.ugrndFlrCnt || 0;
    out.area = +main.totArea || 0;
    out.dongs = titles.length;
    out.elev = (+main.rideUseElvtCnt || 0) + (+main.emgenUseElvtCnt || 0);
    out.park = (+main.indrMechUtcnt || 0) + (+main.indrAutoUtcnt || 0) + (+main.oudrMechUtcnt || 0) + (+main.oudrAutoUtcnt || 0);
    out.quake = main.rserthqkDsgnApplyYn === '1' ? 'Y' : main.rserthqkDsgnApplyYn === '0' ? 'N' : '';
    out.strct = main.strctCdNm || '';
    out.etc = (main.etcPurps || '').trim().slice(0, 60);
    for (const k of Object.keys(main)) if (/viol|wibang|위반/i.test(k)) out.viol = main[k];
  }
  // 호실별 전용면적(전유부)
  await Promise.all(hos.map(async (h) => {
    const rows = (await bldApi(env, 'getBrExposPubuseAreaInfo', { ...base, hoNm: h + '호' })) || [];
    let rs = rows.filter((r) => String(r.exposPubuseGbCdNm || '').includes('전유'));
    if (!rs.length) rs = ((await bldApi(env, 'getBrExposPubuseAreaInfo', { ...base, hoNm: h })) || []).filter((r) => String(r.exposPubuseGbCdNm || '').includes('전유'));
    const area = rs.reduce((v, r) => v + (+r.area || 0), 0);
    if (area) out.ho[h] = { area: +area.toFixed(1), use: (rs[0].mainPurpsCdNm || rs[0].etcPurps || '').trim(), flr: (rs[0].flrNoNm || '').trim() };
  }));
  const body = JSON.stringify(out);
  if (main || Object.keys(out.ho).length) await cache.put(cacheKey, new Response(body, { headers: { 'cache-control': 'public, max-age=604800' } }));
  return new Response(body, { headers: bHeaders(req, { 'cache-control': out.fail ? 'no-store' : main ? 'public, max-age=86400' : 'public, max-age=3600' }) });
}


// ── 지금 영업 중인 모든 가게(소상공인시장진흥공단 상가정보): 인허가에 없는 옷가게·학원·사무실까지 ──
async function beforeStores(req, env, url) {
  if (!env.DATA_GO_KR_KEY) return bJson(req, { error: 'nokey' }, 200, 'no-store');
  const lat = +url.searchParams.get('lat'), lng = +url.searchParams.get('lng');
  if (!lat || !lng) return bJson(req, { error: 'pos' }, 200, 'no-store');
  const u = 'https://apis.data.go.kr/B553077/api/open/sdsc2/storeListInRadius?' + new URLSearchParams({ serviceKey: env.DATA_GO_KR_KEY, radius: '60', cx: String(lng), cy: String(lat), type: 'json', numOfRows: '500', pageNo: '1' });
  try {
    const r = await fetch(u, { cf: { cacheTtl: 86400 } });
    const t = await r.text();
    if (url.searchParams.get('dbg') === '1') return bJson(req, { raw: t.slice(0, 800) }, 200, 'no-store');
    let j; try { j = JSON.parse(t); } catch (e) { return bJson(req, { error: 'format' }, 200, 'no-store'); }
    const items = (j && j.body && j.body.items) || [];
    if (!Array.isArray(items) || !items.length) return bJson(req, { error: (j && j.header && j.header.resultMsg) || 'none' });
    // 반경 검색이라 옆 건물 가게도 섞여 옴 → 이 건물 주소(도로명 또는 지번)가 정확히 같은 가게만 남김
    const sq = (v) => String(v || '').replace(/\s+/g, '');
    const road = sq(url.searchParams.get('a')), lot = sq(url.searchParams.get('lot'));
    const same = (x) => {
      if (road) { const r2 = sq(x.rdnmAdr); const i = r2.lastIndexOf(road); if (i >= 0 && !/^[\d-]/.test(r2.slice(i + road.length))) return true; }
      if (lot) { const l2 = sq(x.lnoAdr); const i = l2.lastIndexOf(lot); if (i >= 0 && !/^[\d-]/.test(l2.slice(i + lot.length))) return true; }
      return false;
    };
    const mine = road || lot ? items.filter(same) : items;
    if (!mine.length) return bJson(req, { error: 'none', other: items.length }, 200, 'public, max-age=86400');
    return bJson(req, { ok: true, total: mine.length, other: items.length - mine.length, items: mine.slice(0, 80).map((x) => ({ n: x.bizesNm, b: x.brchNm || '', cat: x.indsSclsNm || x.indsMclsNm || '', flr: x.flrNo || '', ho: x.hoNo || '', bld: x.bldNm || '', addr: x.rdnmAdr || '' })) }, 200, 'public, max-age=86400');
  } catch (e) { return bJson(req, { error: 'fail' }, 200, 'no-store'); }
}

// ── 상가 매매 실거래가(국토부 상업업무용): 이 동네(법정동) 최근 12개월 ──
async function beforeTrade(req, env, url) {
  if (!env.DATA_GO_KR_KEY) return bJson(req, { error: 'nokey' }, 200, 'no-store');
  const b = (url.searchParams.get('b') || '').replace(/\D/g, '');
  const dong = norm(url.searchParams.get('dong') || '');
  const bun = (url.searchParams.get('bun') || '').replace(/\D/g, '');
  if (b.length !== 10) return bJson(req, { error: 'addr' }, 200, 'no-store');
  const cacheKey = new Request('https://cache.before/trade2/' + b + '/' + bun + '/' + encodeURIComponent(dong));
  const hit = await caches.default.match(cacheKey);
  if (hit) return new Response(hit.body, { headers: bHeaders(req, { 'cache-control': 'public, max-age=86400' }) });
  const now = new Date(), months = [];
  for (let i = 1; i <= 12; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push(d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0')); }
  const rows = [];
  let err = null, dbgOut = '', all = 0;
  const dbg = url.searchParams.get('dbg') === '1';
  await Promise.all(months.map(async (m) => {
    const u = 'https://apis.data.go.kr/1613000/RTMSDataSvcNrgTrade/getRTMSDataSvcNrgTrade?' + new URLSearchParams({ serviceKey: env.DATA_GO_KR_KEY, LAWD_CD: b.slice(0, 5), DEAL_YMD: m, numOfRows: '1000', pageNo: '1', _type: 'json' });
    try {
      const r = await fetch(u, { cf: { cacheTtl: 86400 } });
      const t = await r.text();
      if (dbg && !dbgOut) dbgOut = t.slice(0, 600);
      let j; try { j = JSON.parse(t); } catch (e) { err = 'format'; return; }
      const h = j.response && j.response.header;
      if (h && h.resultCode && h.resultCode !== '00' && h.resultCode !== '000') { err = h.resultMsg || h.resultCode; return; }
      let it = j.response && j.response.body && j.response.body.items && j.response.body.items.item;
      it = Array.isArray(it) ? it : it ? [it] : [];
      all += it.length;
      for (const x of it) { const u = norm(x.umdNm); if (!dong || u === dong || u.split(' ').pop() === dong.split(' ').pop()) rows.push(x); }
    } catch (e) { err = 'fail'; }
  }));
  if (dbg) return bJson(req, { all, rows: rows.length, err, dongs: [], raw: dbgOut.replace(/serviceKey=[^&"]*/g, '') }, 200, 'no-store');
  if (!rows.length) return bJson(req, { error: err || 'none' }, 200, 'no-store');
  const list = rows.map((x) => {
    const price = +String(x.dealAmount || '').replace(/,/g, '') || 0, area = +x.buildingAr || +x.plottageAr || 0;
    return { ym: String(x.dealYear) + '.' + String(x.dealMonth).padStart(2, '0'), price, area, use: x.buildingUse || '', flr: String(x.floor || '').trim(), jibun: x.jibun || '', type: x.buildingType || '', same: bun && String(x.jibun || '').replace(/\*/g, '').split('-')[0] === bun };
  }).filter((x) => x.price && x.area);
  const pp = list.map((x) => x.price / (x.area / 3.3058)).sort((a, b) => a - b);
  const out = { ok: true, dong, n: list.length, median: pp.length ? Math.round(pp[Math.floor(pp.length / 2)]) : null, recent: list.sort((a, b) => (a.ym < b.ym ? 1 : -1)).slice(0, 6) };
  const body = JSON.stringify(out);
  await caches.default.put(cacheKey, new Response(body, { headers: { 'cache-control': 'public, max-age=604800' } }));
  return new Response(body, { headers: bHeaders(req, { 'cache-control': 'public, max-age=86400' }) });
}
