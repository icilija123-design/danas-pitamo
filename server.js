'use strict';
/*
  Danas pitamo — server (bez dodatnih paketa, samo Node 18+)

  Pokretanje:   node server.js        pa otvori   http://localhost:3000
  Opcije (neobavezno): PORT, DATA_DIR, ADMIN_USER, ADMIN_PASS, QUIZ_TZ, TRUST_PROXY=0
  VAŽNO: nalozi i bodovi se čuvaju u fajlu data/db.json pored server.js. Uvijek pokreni isti server.js iz istog
  foldera, a ako hosting briše fajlove pri svakom pokretanju, postavi DATA_DIR na trajni disk.
  Admin nalog se pravi sam pri prvom pokretanju (korisnik: beli, lozinka: beli123).
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(DIR, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PAGE = path.join(DIR, 'danas-pitamo.html');
const TZ = process.env.QUIZ_TZ || 'Europe/Podgorica';
const ADMIN_USER = process.env.ADMIN_USER || 'beli';
const ADMIN_PASS = process.env.ADMIN_PASS || 'beli123';
const LANGS = ['sr', 'en', 'ru'];
const DAY = 864e5;

/* ============ baza (JSON fajl) ============ */
let db, FRESH = false;
const readDb = f => JSON.parse(fs.readFileSync(f, 'utf8'));
function load() {
  fs.mkdirSync(DATA_DIR, {recursive: true});
  db = null;
  if (fs.existsSync(DB_FILE)) {
    try { db = readDb(DB_FILE); } catch (e) {
      // nikad ne počinji "od nule" preko oštećenog fajla: sačuvaj kopiju i pokušaj rezervnu verziju
      const bad = DB_FILE + '.corrupt-' + Date.now();
      try { fs.copyFileSync(DB_FILE, bad); } catch (_) {}
      console.error('[UPOZORENJE] db.json je oštećen. Kopija je sačuvana: ' + bad);
      try { db = readDb(DB_FILE + '.bak'); console.error('Podaci su vraćeni iz db.json.bak'); } catch (_) {}
    }
  }
  FRESH = !db; db = db || {};
  db.users = db.users || [];
  db.sessions = db.sessions || {};
  db.scores = db.scores || {};
  db.resets = db.resets || {};
  db.extra = db.extra || {};          // dodatni tačni odgovori: tekst pitanja -> [odgovori]
  db.complaints = db.complaints || [];
  db.settings = db.settings || {};
  db.settings.bonus = db.settings.bonus || {r1: 0, r3: 0};
}
function save() {
  const now = Date.now();
  for (const k of Object.keys(db.sessions)) if (db.sessions[k].exp < now) delete db.sessions[k];
  const tmp = DB_FILE + '.tmp', fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(db)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_FILE + '.bak'); } catch (_) {}
  fs.renameSync(tmp, DB_FILE);
}

/* ============ pomoćne ============ */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
function checkPw(pw, stored) {
  const [salt, h] = String(stored).split(':');
  const x = crypto.scryptSync(pw, salt, 64), y = Buffer.from(h, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const dateFmt = new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'});
const today = () => dateFmt.format(new Date());
const newId = () => crypto.randomBytes(6).toString('hex');
const int = (v, lo, hi) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
const E = (error, status = 400, extra = {}) => ({status, body: {error, ...extra}});
const OK = (body = {}) => ({status: 200, body: {ok: true, ...body}});

const hits = new Map();
function limited(key, max, winMs) {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < winMs);
  a.push(now); hits.set(key, a);
  return a.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

const userCaps = () => ({r1: 60, r2: 10, r3: 60 + db.settings.bonus.r3 + 600, r4: 20});
function publicUser(u) { return {username: u.username, role: u.role, lang: u.lang, bonus: u.bonus || {r1: 0, r3: 0}}; }
function createSession(u) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha(token)] = {uid: u.id, exp: Date.now() + 30 * DAY};
  return token;
}
function authOf(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = tok && db.sessions[sha(tok)];
  if (!s || s.exp < Date.now()) return {err: E('unauthorized', 401)};
  const u = db.users.find(x => x.id === s.uid);
  if (!u) return {err: E('unauthorized', 401)};
  if (u.banned) return {err: E('banned', 403)};
  return {u, tok};
}
const totalOf = s => s.r1 + s.r2 + s.r3 + s.r4;
function allTime(uid) {
  let total = 0, days = 0;
  for (const d of Object.keys(db.scores)) { const s = db.scores[d][uid]; if (s) { total += s.total; days++; } }
  return {total, days};
}

/* ============ API ============ */
const routes = {};
const route = (method, p, fn) => { routes[method + ' ' + p] = fn; };

route('GET', '/api/config', async () => OK({date: today(), bonus: db.settings.bonus}));

route('POST', '/api/register', async ({body: b, ip}) => {
  if (limited('reg:' + ip, 20, 3600e3)) return E('too_many', 429);
  const username = String(b.username || '').trim(), pw = String(b.password || '');
  const lang = LANGS.includes(b.lang) ? b.lang : 'sr';
  if (!/^[A-Za-z0-9_.-]{3,20}$/.test(username)) return E('bad_username');
  if (pw.length < 4 || pw.length > 100) return E('weak_password');
  const uname = username.toLowerCase();
  if (db.users.some(u => u.uname === uname)) return E('exists', 409);
  const u = {id: newId(), username, uname, pass: hashPw(pw), lang, role: 'user', banned: false, bonus: {r1: 0, r3: 0}, createdAt: Date.now()};
  db.users.push(u);
  const token = createSession(u);
  save();
  return OK({token, user: publicUser(u)});
});

route('POST', '/api/login', async ({body: b, ip}) => {
  if (limited('lg:' + ip, 60, 600e3)) return E('too_many', 429);
  const id = String(b.id || '').trim().toLowerCase(), pw = String(b.password || '');
  if (limited('lgu:' + id, 15, 600e3)) return E('too_many', 429);
  const u = db.users.find(x => x.uname === id);
  if (!u) return E('no_user', 401);
  if (!checkPw(pw, u.pass)) return E('bad_password', 401);
  if (u.banned) return E('banned', 403);
  const token = createSession(u);
  save();
  return OK({token, user: publicUser(u)});
});

// zaboravljena lozinka: zahtjev odlazi adminu, on postavlja novu
route('POST', '/api/forgot', async ({body: b, ip}) => {
  if (limited('fg:' + ip, 10, 3600e3)) return E('too_many', 429);
  const u = db.users.find(x => x.uname === String(b.username || '').trim().toLowerCase());
  if (u && u.role !== 'admin') { db.resets[u.id] = Date.now(); save(); }
  return OK(); // isti odgovor i kad nalog ne postoji
});

route('POST', '/api/logout', async ({req}) => {
  const a = authOf(req);
  if (a.tok) { delete db.sessions[sha(a.tok)]; save(); }
  return OK();
});

route('GET', '/api/me', async ({req}) => {
  const a = authOf(req); if (a.err) return a.err;
  const s = (db.scores[today()] || {})[a.u.id] || null;
  return OK({user: publicUser(a.u), today: s, date: today(), bonus: db.settings.bonus});
});

route('POST', '/api/lang', async ({req, body: b}) => {
  const a = authOf(req); if (a.err) return a.err;
  if (LANGS.includes(b.lang)) { a.u.lang = b.lang; save(); }
  return OK();
});

route('POST', '/api/score', async ({req, body: b}) => {
  const a = authOf(req); if (a.err) return a.err;
  const d = today(), caps = userCaps(), s = {};
  for (const k of ['r1', 'r2', 'r3', 'r4']) { s[k] = int(b[k], 0, caps[k]); if (s[k] === null) return E('bad_score'); }
  db.scores[d] = db.scores[d] || {};
  if (db.scores[d][a.u.id]) return E('already_played', 409);
  db.scores[d][a.u.id] = {...s, total: totalOf(s), at: Date.now()};
  save();
  return OK();
});

route('GET', '/api/leaderboard', async ({req, url}) => {
  const a = authOf(req); if (a.err) return a.err;
  const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'today';
  const byId = Object.fromEntries(db.users.map(u => [u.id, u]));
  let rows = [];
  if (scope === 'today') {
    const day = db.scores[today()] || {};
    rows = Object.entries(day).filter(([id]) => byId[id] && !byId[id].banned)
      .map(([id, s]) => ({username: byId[id].username, total: s.total, parts: [s.r1, s.r2, s.r3, s.r4], at: s.at}));
  } else {
    rows = db.users.filter(u => !u.banned).map(u => ({username: u.username, ...allTime(u.id), at: 0})).filter(r => r.days > 0);
  }
  rows.sort((x, y) => y.total - x.total || (x.at || 0) - (y.at || 0) || x.username.localeCompare(y.username));
  return OK({scope, rows: rows.slice(0, 200).map((r, i) => ({rank: i + 1, username: r.username, total: r.total, parts: r.parts, days: r.days}))});
});

/* ---------- admin ---------- */
function adminOf(req) {
  const a = authOf(req); if (a.err) return a;
  if (a.u.role !== 'admin') return {err: E('forbidden', 403)};
  return a;
}
const findUser = id => db.users.find(u => u.id === id);

route('GET', '/api/admin/users', async ({req}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const d = today();
  const users = db.users.map(u => ({
    id: u.id, username: u.username, lang: u.lang, role: u.role, banned: u.banned, reset: db.resets[u.id] || 0,
    bonus: u.bonus || {r1: 0, r3: 0}, today: (db.scores[d] || {})[u.id] || null, ...allTime(u.id)
  })).sort((x, y) => (y.role === 'admin') - (x.role === 'admin') || (!!y.reset - !!x.reset) || y.total - x.total);
  return OK({users, bonus: db.settings.bonus, date: d});
});
route('POST', '/api/admin/ban', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const u = findUser(b.id); if (!u) return E('not_found', 404);
  if (u.role === 'admin') return E('forbidden', 403);
  u.banned = !!b.banned;
  if (u.banned) for (const k of Object.keys(db.sessions)) if (db.sessions[k].uid === u.id) delete db.sessions[k];
  save(); return OK();
});
route('POST', '/api/admin/score', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const u = findUser(b.id); if (!u) return E('not_found', 404);
  const caps = userCaps(), s = {};
  for (const k of ['r1', 'r2', 'r3', 'r4']) { s[k] = int(b[k], 0, caps[k]); if (s[k] === null) return E('bad_score'); }
  const d = today();
  db.scores[d] = db.scores[d] || {};
  db.scores[d][u.id] = {...s, total: totalOf(s), at: Date.now()};
  save(); return OK();
});
route('POST', '/api/admin/clearscore', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const u = findUser(b.id); if (!u) return E('not_found', 404);
  const day = db.scores[today()]; if (day) delete day[u.id];
  save(); return OK();
});
route('POST', '/api/admin/bonus', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const r1 = int(b.r1, 0, 600), r3 = int(b.r3, 0, 600);
  if (r1 === null || r3 === null) return E('bad_score');
  if (b.id) { const u = findUser(b.id); if (!u) return E('not_found', 404); u.bonus = {r1, r3}; }
  else db.settings.bonus = {r1, r3};
  save(); return OK();
});
route('POST', '/api/admin/resetpw', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const u = findUser(b.id); if (!u) return E('not_found', 404);
  if (u.role === 'admin') return E('forbidden', 403);
  const pw = String(b.password || '');
  if (pw.length < 4 || pw.length > 100) return E('weak_password');
  u.pass = hashPw(pw); delete db.resets[u.id];
  for (const k of Object.keys(db.sessions)) if (db.sessions[k].uid === u.id) delete db.sessions[k];
  save(); return OK();
});
route('POST', '/api/admin/dismiss', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  delete db.resets[b.id]; save(); return OK();
});
route('GET', '/api/answers', async ({req}) => {
  const a = authOf(req); if (a.err) return a.err;
  return OK({extra: db.extra});
});
route('POST', '/api/complaint', async ({req, body: b}) => {
  const a = authOf(req); if (a.err) return a.err;
  if (limited('cp:' + a.u.id, 20, 24 * 3600e3)) return E('too_many', 429);
  const text = String(b.text || '').trim().slice(0, 500), q = String(b.q || '').slice(0, 200);
  const answers = (Array.isArray(b.answers) ? b.answers : []).slice(0, 3).map(x => String(x).slice(0, 40));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date)) ? b.date : today();
  if (!text && !q) return E('empty');
  db.complaints.push({id: newId(), uid: a.u.id, date, q, answers, text, at: Date.now()});
  if (db.complaints.length > 500) db.complaints = db.complaints.slice(-500);
  save(); return OK();
});
route('GET', '/api/admin/complaints', async ({req}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const names = Object.fromEntries(db.users.map(u => [u.id, u.username]));
  return OK({complaints: db.complaints.map(c => ({...c, username: names[c.uid] || '?'})).reverse()});
});
route('POST', '/api/admin/addanswer', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const q = String(b.q || '').trim().slice(0, 200), ans = String(b.answer || '').trim().slice(0, 60);
  if (!q || !ans) return E('empty');
  const arr = db.extra[q] = db.extra[q] || [];
  if (!arr.some(x => x.toLowerCase() === ans.toLowerCase())) { if (arr.length >= 100) return E('too_many'); arr.push(ans); }
  save(); return OK();
});
route('POST', '/api/admin/delanswer', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const q = String(b.q || ''), arr = db.extra[q];
  if (arr) { db.extra[q] = arr.filter(x => x !== String(b.answer)); if (!db.extra[q].length) delete db.extra[q]; }
  save(); return OK();
});
// prihvati žalbu: odgovor postaje tačan za to pitanje (i za sve buduće dane); po želji igraču se dodaju bodovi
route('POST', '/api/admin/resolve', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const c = db.complaints.find(x => x.id === b.id); if (!c) return E('not_found', 404);
  const accept = (Array.isArray(b.accept) ? b.accept : []).map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 3);
  if (!c.q || !accept.length) return E('empty');
  const arr = db.extra[c.q] = db.extra[c.q] || [];
  for (const x of accept) if (!arr.some(y => y.toLowerCase() === x.toLowerCase())) arr.push(x);
  let awarded = 0;
  if (b.award) {
    const s = (db.scores[c.date] || {})[c.uid];
    if (s) { const before = s.r1; s.r1 = Math.min(60, s.r1 + accept.length * 2); s.total = totalOf(s); awarded = s.r1 - before; }
  }
  db.complaints = db.complaints.filter(x => x !== c);
  save(); return OK({awarded});
});
route('POST', '/api/admin/dropcomplaint', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  db.complaints = db.complaints.filter(x => x.id !== b.id);
  save(); return OK();
});
// rezervna kopija: admin je preuzme prije ponovnog pokretanja/objave i vrati poslije
route('GET', '/api/admin/export', async ({req}) => {
  const a = adminOf(req); if (a.err) return a.err;
  return OK({backup: {v: 1, at: new Date().toISOString(), users: db.users, scores: db.scores, extra: db.extra, settings: db.settings}});
});
route('POST', '/api/admin/import', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const bk = b.backup;
  if (!bk || !Array.isArray(bk.users) || typeof bk.scores !== 'object' || bk.scores === null) return E('bad_backup');
  const idMap = {}; let addedUsers = 0, addedScores = 0;
  for (const u of bk.users) {
    if (!u || typeof u.username !== 'string' || !/^[A-Za-z0-9_.-]{3,20}$/.test(u.username) || typeof u.pass !== 'string' || !u.pass.includes(':')) continue;
    const uname = u.username.toLowerCase(), ex = db.users.find(x => x.uname === uname);
    if (ex) { idMap[u.id] = ex.id; continue; }              // postojeći nalog se ne dira
    if (u.role === 'admin') continue;
    const id = db.users.some(x => x.id === u.id) || typeof u.id !== 'string' ? newId() : u.id;
    db.users.push({id, username: u.username, uname, pass: u.pass, lang: LANGS.includes(u.lang) ? u.lang : 'sr', role: 'user', banned: !!u.banned,
      bonus: {r1: int(u.bonus && u.bonus.r1, 0, 600) || 0, r3: int(u.bonus && u.bonus.r3, 0, 600) || 0}, createdAt: +u.createdAt || Date.now()});
    idMap[u.id] = id; addedUsers++;
  }
  const caps = userCaps();
  for (const d of Object.keys(bk.scores)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !bk.scores[d] || typeof bk.scores[d] !== 'object') continue;
    for (const oid of Object.keys(bk.scores[d])) {
      const uid = idMap[oid]; if (!uid) continue;
      const sc = bk.scores[d][oid], s = {};
      let ok = true; for (const k of ['r1', 'r2', 'r3', 'r4']) { s[k] = int(sc && sc[k], 0, caps[k]); if (s[k] === null) ok = false; }
      if (!ok) continue;
      db.scores[d] = db.scores[d] || {};
      if (!db.scores[d][uid]) { db.scores[d][uid] = {...s, total: totalOf(s), at: +sc.at || Date.now()}; addedScores++; }
    }
  }
  if (bk.extra && typeof bk.extra === 'object') for (const q of Object.keys(bk.extra)) {
    if (!Array.isArray(bk.extra[q])) continue;
    const arr = db.extra[q] = db.extra[q] || [];
    for (const x of bk.extra[q].slice(0, 100)) { const t = String(x).trim().slice(0, 60); if (t && !arr.some(y => y.toLowerCase() === t.toLowerCase())) arr.push(t); }
  }
  save(); return OK({users: addedUsers, scores: addedScores});
});
route('POST', '/api/admin/delete', async ({req, body: b}) => {
  const a = adminOf(req); if (a.err) return a.err;
  const u = findUser(b.id); if (!u) return E('not_found', 404);
  if (u.role === 'admin') return E('forbidden', 403);
  db.users = db.users.filter(x => x !== u); delete db.resets[u.id];
  for (const k of Object.keys(db.sessions)) if (db.sessions[k].uid === u.id) delete db.sessions[k];
  for (const d of Object.keys(db.scores)) delete db.scores[d][u.id];
  save(); return OK();
});

/* ============ HTTP ============ */
const SEC = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
};
function readBody(req, max = 20000) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > max) { req.destroy(); reject(new Error('big')); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(new Error('json')); } });
    req.on('error', reject);
  });
}
const server = http.createServer(async (req, res) => {
  const ip = (process.env.TRUST_PROXY !== '0' && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const url = new URL(req.url, 'http://x');
  const sendJson = (status, obj) => { res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC}); res.end(JSON.stringify(obj)); };
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...SEC});
      return res.end(fs.readFileSync(PAGE));
    }
    const fn = routes[req.method + ' ' + url.pathname];
    if (!fn) return sendJson(404, {error: 'not_found'});
    if (limited('all:' + ip, 300, 60e3)) return sendJson(429, {error: 'too_many'});
    const body = req.method === 'POST' ? await readBody(req, url.pathname === '/api/admin/import' ? 8e6 : 20000) : {};
    const r = await fn({req, body, url, ip});
    sendJson(r.status, r.body);
  } catch (e) {
    console.error('[err]', e.message);
    sendJson(e.message === 'big' || e.message === 'json' ? 400 : 500, {error: 'generic'});
  }
});

load();
if (!db.users.some(u => u.uname === ADMIN_USER.toLowerCase())) {
  db.users.push({id: newId(), username: ADMIN_USER, uname: ADMIN_USER.toLowerCase(), pass: hashPw(ADMIN_PASS), lang: 'sr', role: 'admin', banned: false, bonus: {r1: 0, r3: 0}, createdAt: Date.now()});
  save();
  console.log(`Napravljen admin nalog "${ADMIN_USER}". Promijeni lozinku prije objave na internetu (ADMIN_PASS).`);
}
server.listen(PORT, () => {
  console.log(`Danas pitamo radi na http://localhost:${PORT}`);
  console.log(`Podaci se čuvaju u: ${DB_FILE} (naloga: ${db.users.length})${FRESH ? '  <-- NOVA prazna baza. Ako su nalozi ranije postojali, pokrećeš server iz drugog foldera.' : ''}`);
});
