// 터록 서버 (Pages 프로젝트 teorok 안의 _worker.js)
// /api/ 주소는 제보 처리, 나머지는 사이트 파일을 그대로 보여 줌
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
