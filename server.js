const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOST = process.env.HOST || '0.0.0.0';
const FALLBACK_PORTS = process.env.PORT ? [Number(process.env.PORT)] : [3000, 3001, 8080, 0];
const ROOT_DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const DB_TMP_PATH = path.join(DATA_DIR, 'db.json.tmp');
const SQLITE_PATH = path.join(DATA_DIR, 'studymate.db');

function resolveTursoConfig() {
  const rawUrl = String(process.env.TURSO_DATABASE_URL || '').trim();
  if (!rawUrl) return null;
  const baseUrl = rawUrl.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '');
  return {
    baseUrl,
    pipelineUrl: `${baseUrl}/v2/pipeline`,
    authToken: String(process.env.TURSO_AUTH_TOKEN || '').trim(),
  };
}

const tursoConfig = resolveTursoConfig();
let tursoConnected = false;
let tursoLastSyncAt = null;
let tursoLastError = null;
let tursoSyncTimer = null;
let tursoSyncInFlight = false;
let tursoSyncPending = false;
let tursoActivePromise = null;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CHAT_ITEMS = 60;
const MAX_VISITS = 1000;
const MAX_ACTIVITY_LOGS = 800;
const ADMIN_KEY = process.env.ADMIN_KEY || 'studymate-admin';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const DEFAULT_SUBJECTS = [
  { id: 'subj-1', name: '전공/코딩', emoji: '💻', color: '#ccff00', seconds: 0 },
  { id: 'subj-2', name: '수학/알고리즘', emoji: '📐', color: '#ff2e93', seconds: 0 },
  { id: 'subj-3', name: '외국어/영어', emoji: '📖', color: '#ff5500', seconds: 0 },
  { id: 'subj-4', name: '자격증/독서', emoji: '📝', color: '#a855f7', seconds: 0 },
];

const CATEGORIES = [
  '수능/고등',
  '대학생/전공',
  '개발/코딩',
  '공무원/고시',
  '자격증/어학',
  '취업/이직',
  '자율 학습',
];

const STUDY_DAY_RESET_HOUR_KST = 4; // 매일 한국 시간(KST, UTC+9) 새벽 4시에 공부 날짜 초기화
const STUDY_DAY_SHIFT_MS = (9 - STUDY_DAY_RESET_HOUR_KST) * 60 * 60 * 1000; // UTC + 5h => 새벽 4시(KST)가 UTC 00:00에 해당

function getTodayKey(date = new Date()) {
  const ms = date instanceof Date ? date.getTime() : Number(date) || Date.now();
  const shifted = new Date(ms + STUDY_DAY_SHIFT_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/* =========================================================
 * 비밀번호 해싱 (scrypt) & 토큰 생성
 * ========================================================= */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, originalHex] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 32);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function sanitizeUsername(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '')
    .slice(0, 24);
}

function sanitizeRoomId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  return cleaned || `ROOM-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

const ADMIN_USERNAMES = new Set(
  (process.env.ADMIN_USERNAMES || 'chb0825')
    .split(',')
    .map((s) => sanitizeUsername(s))
    .filter(Boolean)
);

/* =========================================================
 * 영구 DB (SQLite WAL 우선 + db.json 자동 마이그레이션/폴백)
 * ========================================================= */
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {}

let sqliteDb = null;
let db = {
  users: {},
  tokens: {},
  rooms: {},
  visits: [],
  activityLogs: [],
  pushSubs: {},
  vapidKeys: null,
};

function generateVapidKeys() {
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = kp.publicKey.export({ format: 'jwk' });
  const rawPub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);
  return {
    publicKey: rawPub.toString('base64url'),
    privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function initSqliteIfAvailable() {
  if (!DatabaseSync) return false;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    sqliteDb = new DatabaseSync(SQLITE_PATH);
    sqliteDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT,
        is_guest INTEGER DEFAULT 0,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        endpoint TEXT UNIQUE NOT NULL,
        pull_secret TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    return true;
  } catch (err) {
    console.warn('SQLite init failed, falling back to JSON:', err.message);
    sqliteDb = null;
    return false;
  }
}

function writeAllToStorageSync() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (sqliteDb) {
    const now = Date.now();
    sqliteDb.exec('BEGIN');
    try {
      sqliteDb.exec('DELETE FROM users');
      const insUser = sqliteDb.prepare('INSERT INTO users (id, username, is_guest, data, updated_at) VALUES (?, ?, ?, ?, ?)');
      for (const [id, u] of Object.entries(db.users || {})) {
        insUser.run(id, String(u.username || ''), u.isGuest ? 1 : 0, JSON.stringify(u), Number(u.updatedAt) || now);
      }

      sqliteDb.exec('DELETE FROM tokens');
      const insTok = sqliteDb.prepare('INSERT INTO tokens (token, user_id) VALUES (?, ?)');
      for (const [tok, uid] of Object.entries(db.tokens || {})) {
        insTok.run(tok, String(uid));
      }

      sqliteDb.exec('DELETE FROM rooms');
      const insRoom = sqliteDb.prepare('INSERT INTO rooms (id, data, updated_at) VALUES (?, ?, ?)');
      for (const [id, r] of Object.entries(db.rooms || {})) {
        insRoom.run(id, JSON.stringify(r), Number(r.createdAt) || now);
      }

      sqliteDb.exec('DELETE FROM push_subscriptions');
      const insSub = sqliteDb.prepare('INSERT INTO push_subscriptions (id, user_id, endpoint, pull_secret, data, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const [id, s] of Object.entries(db.pushSubs || {})) {
        insSub.run(id, String(s.userId || ''), String(s.endpoint || ''), String(s.pullSecret || ''), JSON.stringify(s), Number(s.createdAt) || now);
      }

      const upKv = sqliteDb.prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)');
      upKv.run('visits', JSON.stringify(db.visits || []), now);
      upKv.run('activityLogs', JSON.stringify(db.activityLogs || []), now);
      if (db.vapidKeys) upKv.run('vapidKeys', JSON.stringify(db.vapidKeys), now);

      sqliteDb.exec('COMMIT');
      return;
    } catch (err) {
      try { sqliteDb.exec('ROLLBACK'); } catch (_) {}
      console.error('SQLite save failed:', err.message);
    }
  }
  fs.writeFileSync(DB_TMP_PATH, JSON.stringify(db), 'utf8');
  fs.renameSync(DB_TMP_PATH, DB_PATH);
}

function ensureDbLoaded() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const useSqlite = initSqliteIfAvailable();
    if (useSqlite) {
      const countRow = sqliteDb.prepare('SELECT COUNT(*) AS c FROM users').get();
      if ((countRow?.c || 0) === 0 && fs.existsSync(DB_PATH)) {
        const raw = fs.readFileSync(DB_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        db.users = parsed.users || {};
        db.tokens = parsed.tokens || {};
        db.rooms = parsed.rooms || {};
        db.visits = Array.isArray(parsed.visits) ? parsed.visits : [];
        db.activityLogs = Array.isArray(parsed.activityLogs) ? parsed.activityLogs : [];
        db.pushSubs = parsed.pushSubs || {};
        db.vapidKeys = parsed.vapidKeys || generateVapidKeys();
        writeAllToStorageSync();
        console.log(`Migrated ${Object.keys(db.users).length} users and ${Object.keys(db.rooms).length} rooms from db.json to SQLite.`);
        return;
      }

      for (const row of sqliteDb.prepare('SELECT id, data FROM users').all()) {
        try { db.users[row.id] = JSON.parse(row.data); } catch (_) {}
      }
      for (const row of sqliteDb.prepare('SELECT token, user_id FROM tokens').all()) {
        db.tokens[row.token] = row.user_id;
      }
      for (const row of sqliteDb.prepare('SELECT id, data FROM rooms').all()) {
        try { db.rooms[row.id] = JSON.parse(row.data); } catch (_) {}
      }
      for (const row of sqliteDb.prepare('SELECT id, data FROM push_subscriptions').all()) {
        try { db.pushSubs[row.id] = JSON.parse(row.data); } catch (_) {}
      }
      const getKv = sqliteDb.prepare('SELECT value FROM kv_store WHERE key = ?');
      const vRow = getKv.get('visits');
      const aRow = getKv.get('activityLogs');
      const kRow = getKv.get('vapidKeys');
      if (vRow) db.visits = JSON.parse(vRow.value);
      if (aRow) db.activityLogs = JSON.parse(aRow.value);
      if (kRow) db.vapidKeys = JSON.parse(kRow.value);
      if (!db.vapidKeys) {
        db.vapidKeys = generateVapidKeys();
        writeAllToStorageSync();
      }
      return;
    }

    if (fs.existsSync(DB_PATH)) {
      const raw = fs.readFileSync(DB_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      db.users = parsed.users || {};
      db.tokens = parsed.tokens || {};
      db.rooms = parsed.rooms || {};
      db.visits = Array.isArray(parsed.visits) ? parsed.visits : [];
      db.activityLogs = Array.isArray(parsed.activityLogs) ? parsed.activityLogs : [];
      db.pushSubs = parsed.pushSubs || {};
      db.vapidKeys = parsed.vapidKeys || generateVapidKeys();
    } else {
      db.vapidKeys = generateVapidKeys();
    }
  } catch (err) {
    console.error('Failed to load DB, starting fresh:', err.message);
    if (!db.vapidKeys) db.vapidKeys = generateVapidKeys();
  }
}

let saveTimer = null;
function scheduleSaveDb() {
  scheduleTursoSync();
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeAllToStorageSync();
    } catch (err) {
      console.error('Failed to save DB:', err.message);
    }
  }, 700);
}

function flushSaveDbSync() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    writeAllToStorageSync();
  } catch (_) {}
}

async function tursoPipeline(statements) {
  if (!tursoConfig) throw new Error('Turso is not configured');
  const headers = { 'Content-Type': 'application/json' };
  if (tursoConfig.authToken) {
    headers.Authorization = `Bearer ${tursoConfig.authToken}`;
  }
  const requests = statements.map((stmt) => ({ type: 'execute', stmt }));
  requests.push({ type: 'close' });

  const res = await fetch(tursoConfig.pipelineUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ requests }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Turso HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const json = JSON.parse(text || '{}');
  const results = Array.isArray(json.results) ? json.results : [];
  for (const r of results) {
    if (r?.type === 'error') {
      throw new Error(r.error?.message || 'Turso pipeline statement failed');
    }
  }
  return results;
}

function tursoArg(val) {
  if (val === null || val === undefined) return { type: 'null' };
  if (typeof val === 'number' && Number.isInteger(val)) {
    return { type: 'integer', value: String(val) };
  }
  return { type: 'text', value: String(val) };
}

const tursoSyncedUsers = new Map();
const tursoSyncedRooms = new Map();
const tursoSyncedTokens = new Map();
const tursoSyncedPushSubs = new Map();
const tursoSyncedKv = new Map();

function buildTursoDiffStatements(now = Date.now(), forceFull = false) {
  const stmts = [];
  const nextUsers = new Map();
  const nextRooms = new Map();
  const nextTokens = new Map();
  const nextPushSubs = new Map();
  const nextKv = new Map();

  for (const [id, u] of Object.entries(db.users || {})) {
    const val = JSON.stringify(u);
    nextUsers.set(id, val);
    if (forceFull || tursoSyncedUsers.get(id) !== val) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO studymate_users (id, data, updated_at) VALUES (?, ?, ?)',
        args: [tursoArg(id), tursoArg(val), tursoArg(now)],
      });
    }
  }
  for (const oldId of tursoSyncedUsers.keys()) {
    if (!nextUsers.has(oldId)) {
      stmts.push({ sql: 'DELETE FROM studymate_users WHERE id = ?', args: [tursoArg(oldId)] });
    }
  }

  for (const [id, r] of Object.entries(db.rooms || {})) {
    const val = JSON.stringify(r);
    nextRooms.set(id, val);
    if (forceFull || tursoSyncedRooms.get(id) !== val) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO studymate_rooms (id, data, updated_at) VALUES (?, ?, ?)',
        args: [tursoArg(id), tursoArg(val), tursoArg(now)],
      });
    }
  }
  for (const oldId of tursoSyncedRooms.keys()) {
    if (!nextRooms.has(oldId)) {
      stmts.push({ sql: 'DELETE FROM studymate_rooms WHERE id = ?', args: [tursoArg(oldId)] });
    }
  }

  for (const [tok, uid] of Object.entries(db.tokens || {})) {
    const val = String(uid);
    nextTokens.set(tok, val);
    if (forceFull || tursoSyncedTokens.get(tok) !== val) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO studymate_tokens (token, user_id) VALUES (?, ?)',
        args: [tursoArg(tok), tursoArg(val)],
      });
    }
  }
  for (const oldTok of tursoSyncedTokens.keys()) {
    if (!nextTokens.has(oldTok)) {
      stmts.push({ sql: 'DELETE FROM studymate_tokens WHERE token = ?', args: [tursoArg(oldTok)] });
    }
  }

  for (const [id, sub] of Object.entries(db.pushSubs || {})) {
    const val = JSON.stringify(sub);
    nextPushSubs.set(id, val);
    if (forceFull || tursoSyncedPushSubs.get(id) !== val) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO studymate_push_subs (id, data, updated_at) VALUES (?, ?, ?)',
        args: [tursoArg(id), tursoArg(val), tursoArg(now)],
      });
    }
  }
  for (const oldId of tursoSyncedPushSubs.keys()) {
    if (!nextPushSubs.has(oldId)) {
      stmts.push({ sql: 'DELETE FROM studymate_push_subs WHERE id = ?', args: [tursoArg(oldId)] });
    }
  }

  const kvEntries = [
    ['visits', db.visits || []],
    ['activityLogs', db.activityLogs || []],
    ['vapidKeys', db.vapidKeys || generateVapidKeys()],
  ];
  for (const [key, obj] of kvEntries) {
    const val = JSON.stringify(obj);
    nextKv.set(key, val);
    if (forceFull || tursoSyncedKv.get(key) !== val) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO studymate_kv (key, value, updated_at) VALUES (?, ?, ?)',
        args: [tursoArg(key), tursoArg(val), tursoArg(now)],
      });
    }
  }

  return { stmts, nextUsers, nextRooms, nextTokens, nextPushSubs, nextKv };
}

function commitTursoSnapshotCaches({ nextUsers, nextRooms, nextTokens, nextPushSubs, nextKv }) {
  tursoSyncedUsers.clear();
  nextUsers.forEach((v, k) => tursoSyncedUsers.set(k, v));
  tursoSyncedRooms.clear();
  nextRooms.forEach((v, k) => tursoSyncedRooms.set(k, v));
  tursoSyncedTokens.clear();
  nextTokens.forEach((v, k) => tursoSyncedTokens.set(k, v));
  tursoSyncedPushSubs.clear();
  nextPushSubs.forEach((v, k) => tursoSyncedPushSubs.set(k, v));
  tursoSyncedKv.clear();
  nextKv.forEach((v, k) => tursoSyncedKv.set(k, v));
}

async function writeAllToTurso(forceFull = false) {
  if (!tursoConfig) return;
  const now = Date.now();
  const plan = buildTursoDiffStatements(now, forceFull);
  if (plan.stmts.length > 0) {
    await tursoPipeline(plan.stmts);
    commitTursoSnapshotCaches(plan);
    tursoLastSyncAt = now;
  }
  tursoConnected = true;
  tursoLastError = null;
}

async function runSerializedTursoSync() {
  if (!tursoConfig) return;
  if (tursoSyncInFlight) {
    tursoSyncPending = true;
    return tursoActivePromise;
  }
  tursoSyncInFlight = true;
  tursoActivePromise = (async () => {
    try {
      await writeAllToTurso(false);
    } catch (err) {
      tursoLastError = err?.message || String(err);
      console.error('Turso sync failed:', tursoLastError);
    } finally {
      tursoSyncInFlight = false;
      tursoActivePromise = null;
      if (tursoSyncPending) {
        tursoSyncPending = false;
        scheduleTursoSync(200);
      }
    }
  })();
  return tursoActivePromise;
}

function scheduleTursoSync(delayMs = 2500) {
  if (!tursoConfig || tursoSyncTimer) return;
  tursoSyncTimer = setTimeout(() => {
    tursoSyncTimer = null;
    runSerializedTursoSync().catch(() => {});
  }, delayMs);
}

async function flushTursoSync() {
  if (!tursoConfig) return;
  if (tursoSyncTimer) {
    clearTimeout(tursoSyncTimer);
    tursoSyncTimer = null;
  }
  if (tursoActivePromise) {
    await Promise.race([tursoActivePromise, new Promise((r) => setTimeout(r, 3000))]);
  }
  try {
    await writeAllToTurso(false);
  } catch (err) {
    tursoLastError = err?.message || String(err);
    console.error('Turso flush failed:', tursoLastError);
  }
}

async function initAndLoadFromTurso() {
  if (!tursoConfig) return false;
  try {
    const results = await tursoPipeline([
      { sql: 'CREATE TABLE IF NOT EXISTS studymate_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)', args: [] },
      { sql: 'CREATE TABLE IF NOT EXISTS studymate_users (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)', args: [] },
      { sql: 'CREATE TABLE IF NOT EXISTS studymate_rooms (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)', args: [] },
      { sql: 'CREATE TABLE IF NOT EXISTS studymate_tokens (token TEXT PRIMARY KEY, user_id TEXT NOT NULL)', args: [] },
      { sql: 'CREATE TABLE IF NOT EXISTS studymate_push_subs (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)', args: [] },
      { sql: 'SELECT id, data FROM studymate_users', args: [] },
      { sql: 'SELECT id, data FROM studymate_rooms', args: [] },
      { sql: 'SELECT token, user_id FROM studymate_tokens', args: [] },
      { sql: 'SELECT id, data FROM studymate_push_subs', args: [] },
      { sql: 'SELECT key, value FROM studymate_kv', args: [] },
    ]);

    const usersRows = results[5]?.response?.result?.rows || [];
    const roomsRows = results[6]?.response?.result?.rows || [];
    const tokensRows = results[7]?.response?.result?.rows || [];
    const subsRows = results[8]?.response?.result?.rows || [];
    const kvRows = results[9]?.response?.result?.rows || [];

    const kv = new Map();
    for (const row of kvRows) {
      const k = row?.[0]?.value ?? row?.[0];
      const v = row?.[1]?.value ?? row?.[1];
      if (k !== undefined && v !== undefined) kv.set(String(k), String(v));
    }

    if (usersRows.length > 0 || roomsRows.length > 0) {
      db.users = {};
      db.rooms = {};
      db.tokens = {};
      db.pushSubs = {};
      tursoSyncedUsers.clear();
      tursoSyncedRooms.clear();
      tursoSyncedTokens.clear();
      tursoSyncedPushSubs.clear();
      tursoSyncedKv.clear();

      for (const row of usersRows) {
        const id = String(row?.[0]?.value ?? row?.[0]);
        const val = String(row?.[1]?.value ?? row?.[1]);
        try {
          db.users[id] = JSON.parse(val);
          tursoSyncedUsers.set(id, val);
        } catch (_) {}
      }
      for (const row of roomsRows) {
        const id = String(row?.[0]?.value ?? row?.[0]);
        const val = String(row?.[1]?.value ?? row?.[1]);
        try {
          db.rooms[id] = JSON.parse(val);
          tursoSyncedRooms.set(id, val);
        } catch (_) {}
      }
      for (const row of tokensRows) {
        const tok = String(row?.[0]?.value ?? row?.[0]);
        const uid = String(row?.[1]?.value ?? row?.[1]);
        db.tokens[tok] = uid;
        tursoSyncedTokens.set(tok, uid);
      }
      for (const row of subsRows) {
        const id = String(row?.[0]?.value ?? row?.[0]);
        const val = String(row?.[1]?.value ?? row?.[1]);
        try {
          db.pushSubs[id] = JSON.parse(val);
          tursoSyncedPushSubs.set(id, val);
        } catch (_) {}
      }
      db.visits = kv.has('visits') ? JSON.parse(kv.get('visits') || '[]') : [];
      db.activityLogs = kv.has('activityLogs') ? JSON.parse(kv.get('activityLogs') || '[]') : [];
      db.vapidKeys = kv.has('vapidKeys') ? JSON.parse(kv.get('vapidKeys') || 'null') || generateVapidKeys() : generateVapidKeys();
      tursoSyncedKv.set('visits', JSON.stringify(db.visits));
      tursoSyncedKv.set('activityLogs', JSON.stringify(db.activityLogs));
      tursoSyncedKv.set('vapidKeys', JSON.stringify(db.vapidKeys));
      writeAllToStorageSync();
    } else {
      const legacyUsers = kv.has('users') ? JSON.parse(kv.get('users') || '{}') : {};
      const legacyRooms = kv.has('rooms') ? JSON.parse(kv.get('rooms') || '{}') : {};
      const hasLegacyData =
        Object.keys(legacyUsers).length > 0 ||
        Object.keys(legacyRooms).length > 0 ||
        kv.has('vapidKeys');

      if (hasLegacyData) {
        db.users = legacyUsers;
        db.tokens = kv.has('tokens') ? JSON.parse(kv.get('tokens') || '{}') : {};
        db.rooms = legacyRooms;
        db.visits = kv.has('visits') ? JSON.parse(kv.get('visits') || '[]') : [];
        db.activityLogs = kv.has('activityLogs') ? JSON.parse(kv.get('activityLogs') || '[]') : [];
        db.pushSubs = kv.has('pushSubs') ? JSON.parse(kv.get('pushSubs') || '{}') : {};
        db.vapidKeys = kv.has('vapidKeys') ? JSON.parse(kv.get('vapidKeys') || 'null') || generateVapidKeys() : generateVapidKeys();
        writeAllToStorageSync();
        await writeAllToTurso(true);
      } else {
        if (!db.vapidKeys) db.vapidKeys = generateVapidKeys();
        await writeAllToTurso(true);
      }
    }

    tursoConnected = true;
    tursoLastSyncAt = Date.now();
    tursoLastError = null;
    console.log(`Turso normalized DB connected (${Object.keys(db.users).length} users, ${Object.keys(db.rooms).length} rooms)`);
    return true;
  } catch (err) {
    tursoConnected = false;
    tursoLastError = err?.message || String(err);
    console.error('Turso cloud DB init failed, continuing with local storage:', tursoLastError);
    return false;
  }
}

ensureDbLoaded();

/* =========================================================
 * 실시간 SSE 연결 & 사용자 프레즌스 관리
 * ========================================================= */
/** @type {Map<string, Set<{ res: http.ServerResponse, userId: string, roomId: string|null }>>} */
const activeClients = new Map(); // userId -> Set<clientEntry>
/** @type {Map<string, object>} */
const livePresence = new Map(); // userId -> { status, subjectName, subjectColor, baseSeconds, startedAt, isOnline, updatedAt }
/** @type {Set<string>} */
const adminTokens = new Set();
/** @type {Set<{ res: http.ServerResponse }>} */
const adminClients = new Set();

function createDefaultUserState(options = {}) {
  const target = new Date();
  target.setDate(target.getDate() + 14);
  const category = CATEGORIES.includes(options.category) ? options.category : '자율 학습';
  return {
    dateKey: getTodayKey(),
    theme: 'dark',
    accent: 'lime',
    timerStyle: 'ring', // 'ring' | 'digital' | 'compact'
    profile: {
      name: String(options.name || '스터디메이트').slice(0, 20),
      avatar: String(options.avatar || '⚡').slice(0, 8),
      category,
      quote: String(options.quote || '오늘 목표 끝까지 집중하자!').slice(0, 50),
    },
    dday: {
      title: String(options.ddayTitle || '목표 달성').slice(0, 24),
      date: options.ddayDate || getTodayKey(target),
    },
    dailyGoalSeconds: Math.max(600, Number(options.dailyGoalSeconds) || 6 * 3600),
    subjects: DEFAULT_SUBJECTS.map((s) => ({ ...s })),
    activeSubjectId: 'subj-1',
    todos: [
      { id: 'todo-1', text: '핵심 개념 정리 및 요약 노트 작성', subjectId: 'subj-1', done: false },
      { id: 'todo-2', text: '기출/알고리즘 문제 풀기', subjectId: 'subj-2', done: false },
    ],
    pinnedTodoId: null,
    sessions: [],
    dailyHistory: {},
    scratchpad: '',
    totalBreakSeconds: 0,
    longestFocusSeconds: 0,
    notificationsEnabled: false,
    soundEffectsEnabled: false,
    wakeLockEnabled: true,
    timer: {
      mode: 'stopwatch',
      status: 'idle',
      pomodoroFocusMin: 25,
      pomodoroBreakMin: 5,
      pomodoroCycle: 1,
      countdownMinutes: 30,
      sessionBaseSeconds: 0,
      sessionStartedAt: null,
      sessionWallStart: null,
      breakBaseSeconds: 0,
      breakStartedAt: null,
    },
  };
}

function normalizeUserDailyState(user) {
  const today = getTodayKey();
  if (!user.state) {
    user.state = createDefaultUserState();
  }
  const st = user.state;
  if (st.dateKey && st.dateKey < today) {
    const prevSum =
      (st.subjects || []).reduce((acc, s) => acc + (Number(s.seconds) || 0), 0) +
      (Number(st.timer?.sessionBaseSeconds) || 0);
    if (st.dateKey && prevSum > 0) {
      st.dailyHistory = st.dailyHistory || {};
      st.dailyHistory[st.dateKey] = Math.max(Number(st.dailyHistory[st.dateKey]) || 0, prevSum);
    }
    st.dateKey = today;
    st.subjects = (st.subjects || DEFAULT_SUBJECTS).map((s) => ({ ...s, seconds: 0 }));
    st.sessions = [];
    st.totalBreakSeconds = 0;
    st.longestFocusSeconds = 0;
    if (st.timer) {
      st.timer.status = 'idle';
      st.timer.sessionBaseSeconds = 0;
      st.timer.sessionStartedAt = null;
      st.timer.sessionWallStart = null;
      st.timer.breakBaseSeconds = 0;
      st.timer.breakStartedAt = null;
    }
    scheduleSaveDb();
  }
}

function computePeriodAndStreak(user, todaySec, isStudying, now = Date.now()) {
  const st = user.state || {};
  const history = st.dailyHistory || {};
  const todayKey = getTodayKey(new Date(now));

  let past6 = 0;
  for (let i = 1; i < 7; i += 1) {
    past6 += Math.max(0, Number(history[getTodayKey(new Date(now - i * 86400000))]) || 0);
  }
  let past29 = past6;
  for (let i = 7; i < 30; i += 1) {
    past29 += Math.max(0, Number(history[getTodayKey(new Date(now - i * 86400000))]) || 0);
  }

  let streakDays = 0;
  const studiedToday = todaySec > 0 || isStudying;
  const startOffset = studiedToday ? 0 : 1;
  for (let i = startOffset; i < 365; i += 1) {
    const k = getTodayKey(new Date(now - i * 86400000));
    const sec = k === todayKey ? todaySec : Math.max(0, Number(history[k]) || 0);
    if (sec > 0) streakDays += 1;
    else break;
  }

  return {
    weeklyBaseSeconds: past6 + todaySec,
    monthlyBaseSeconds: past29 + todaySec,
    streakDays,
  };
}

function getUserPublicSummary(user) {
  normalizeUserDailyState(user);
  const st = user.state;
  const presence = livePresence.get(user.id);
  const isOnline = activeClients.has(user.id) && activeClients.get(user.id).size > 0;

  const committedToday = (st.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
  const timerBase = committedToday + (Number(st.timer?.sessionBaseSeconds) || 0);
  const activeSubj = (st.subjects || []).find((s) => s.id === st.activeSubjectId) || (st.subjects || [])[0];
  const isTimerStudying = st.timer?.status === 'studying' && Boolean(st.timer.sessionStartedAt);
  const effectiveStatus = presence && isOnline ? (presence.status || 'idle') : isTimerStudying ? 'studying' : 'offline';
  const periodMeta = computePeriodAndStreak(user, timerBase, effectiveStatus === 'studying');

  if (presence && isOnline) {
    return {
      userId: user.id,
      username: user.username,
      isGuest: Boolean(user.isGuest),
      name: st.profile?.name || user.username,
      avatar: st.profile?.avatar || '⚡',
      category: st.profile?.category || '자율 학습',
      quote: st.profile?.quote || '',
      dailyGoalSeconds: st.dailyGoalSeconds || 6 * 3600,
      isOnline: true,
      isBackgroundStudying: false,
      status: presence.status || 'idle',
      subjectName: presence.subjectName || (activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : '자율 학습'),
      subjectColor: presence.subjectColor || activeSubj?.color || '#ccff00',
      baseSeconds: Number(presence.baseSeconds ?? timerBase),
      startedAt: presence.status === 'studying' ? presence.startedAt : null,
      updatedAt: presence.updatedAt || user.updatedAt || Date.now(),
      ...periodMeta,
    };
  }

  if (isTimerStudying) {
    return {
      userId: user.id,
      username: user.username,
      isGuest: Boolean(user.isGuest),
      name: st.profile?.name || user.username,
      avatar: st.profile?.avatar || '⚡',
      category: st.profile?.category || '자율 학습',
      quote: st.profile?.quote || '',
      dailyGoalSeconds: st.dailyGoalSeconds || 6 * 3600,
      isOnline: true,
      isBackgroundStudying: true,
      status: 'studying',
      subjectName: activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : '자율 학습',
      subjectColor: activeSubj?.color || '#ccff00',
      baseSeconds: timerBase,
      startedAt: Number(st.timer.sessionStartedAt),
      updatedAt: user.updatedAt || user.createdAt || Date.now(),
      ...periodMeta,
    };
  }

  return {
    userId: user.id,
    username: user.username,
    isGuest: Boolean(user.isGuest),
    name: st.profile?.name || user.username,
    avatar: st.profile?.avatar || '⚡',
    category: st.profile?.category || '자율 학습',
    quote: st.profile?.quote || '',
    dailyGoalSeconds: st.dailyGoalSeconds || 6 * 3600,
    isOnline: false,
    isBackgroundStudying: false,
    status: 'offline',
    subjectName: activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : '자율 학습',
    subjectColor: activeSubj?.color || '#71717a',
    baseSeconds: timerBase,
    startedAt: null,
    updatedAt: user.updatedAt || user.createdAt || Date.now(),
    ...periodMeta,
  };
}

function getAllUsersLive(includeGuests = false) {
  return Object.values(db.users)
    .filter((u) => includeGuests || !u.isGuest)
    .map(getUserPublicSummary);
}

function getRoomListSummary(currentUserId = null, includeGuests = false) {
  const now = Date.now();
  return Object.values(db.rooms)
    .map((room) => {
      if (room.sprint && room.sprint.endsAt <= now) {
        room.sprint = null;
      }
      const memberIds = room.memberIds || [];
      let visibleMembers = 0;
      let onlineCount = 0;
      let studyingCount = 0;
      for (const uid of memberIds) {
        const memberUser = db.users[uid];
        if (!memberUser || (!includeGuests && memberUser.isGuest)) continue;
        visibleMembers += 1;
        const summary = getUserPublicSummary(memberUser);
        if (summary.isOnline) onlineCount += 1;
        if (summary.status === 'studying') studyingCount += 1;
      }
      return {
        roomId: room.id,
        name: room.name,
        category: room.category || '자율 학습',
        description: room.description || '',
        hasPassword: Boolean(room.passwordHash),
        maxMembers: room.maxMembers || 20,
        memberCount: visibleMembers,
        onlineCount,
        studyingCount,
        coopGoalSeconds: room.coopGoalSeconds || 10 * 3600,
        sprintActive: Boolean(room.sprint && room.sprint.endsAt > now),
        ownerId: room.ownerId,
        isJoined: currentUserId ? memberIds.includes(currentUserId) : false,
        createdAt: room.createdAt || now,
      };
    })
    .sort((a, b) => b.studyingCount - a.studyingCount || b.onlineCount - a.onlineCount || b.createdAt - a.createdAt);
}

function getRoomDetail(room, currentUserId) {
  const now = Date.now();
  if (room.sprint && room.sprint.endsAt <= now) {
    room.sprint = null;
  }
  const members = (room.memberIds || [])
    .map((uid) => db.users[uid])
    .filter((u) => Boolean(u && !u.isGuest))
    .map(getUserPublicSummary);

  return {
    roomId: room.id,
    name: room.name,
    category: room.category || '자율 학습',
    description: room.description || '',
    notice: room.notice || '',
    hasPassword: Boolean(room.passwordHash),
    maxMembers: room.maxMembers || 20,
    ownerId: room.ownerId,
    coopGoalSeconds: room.coopGoalSeconds || 10 * 3600,
    sprint: room.sprint || null,
    chat: (room.chat || []).slice(-MAX_CHAT_ITEMS),
    members,
    isJoined: currentUserId ? (room.memberIds || []).includes(currentUserId) : false,
  };
}

function sendSse(res, eventName, data) {
  if (res.writableEnded) return;
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function broadcastAllClients(eventName, data, filterFn = null) {
  for (const clientSet of activeClients.values()) {
    for (const entry of clientSet) {
      if (filterFn && !filterFn(entry)) continue;
      sendSse(entry.res, eventName, data);
    }
  }
}

function broadcastRoomClients(roomId, eventName, data) {
  const room = db.rooms[roomId];
  if (!room) return;
  const memberSet = new Set(room.memberIds || []);
  broadcastAllClients(eventName, data, (entry) => entry.roomId === roomId || memberSet.has(entry.userId));
}

function broadcastAdminEvent(eventName, data) {
  for (const client of adminClients) {
    sendSse(client.res, eventName, data);
  }
}

/* =========================================================
 * 유입 경로 추적, 활동 로그 & 사용도 평가 엔진
 * ========================================================= */
function parseUserAgent(uaRaw = '') {
  const ua = String(uaRaw || '');
  let device = 'Desktop';
  if (/ipad|tablet|playbook|silk/i.test(ua)) device = 'Tablet';
  else if (/mobi|iphone|ipod|android|blackberry|opera mini|iemobile/i.test(ua)) device = 'Mobile';

  let os = 'Unknown';
  if (/windows nt/i.test(ua)) os = 'Windows';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Unknown';
  if (/kakaotalk/i.test(ua)) browser = 'KakaoTalk';
  else if (/samsungbrowser/i.test(ua)) browser = 'Samsung';
  else if (/edg\//i.test(ua)) browser = 'Edge';
  else if (/opr\//i.test(ua) || /opera/i.test(ua)) browser = 'Opera';
  else if (/chrome|crios/i.test(ua) && !/edg\//i.test(ua)) browser = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua) && !/chrome|crios/i.test(ua)) browser = 'Safari';

  return { device, os, browser };
}

function maskIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  const xff = req.headers['x-forwarded-for'];
  let raw = '';
  if (cfIp) raw = String(cfIp).trim();
  else if (xff) raw = String(xff).split(',')[0].trim();
  else raw = String(req.socket?.remoteAddress || '');

  raw = raw.replace(/^::ffff:/, '');
  if (!raw || raw === '127.0.0.1' || raw === '::1') return 'localhost';
  if (raw.includes('.')) {
    const parts = raw.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (raw.includes(':')) {
    const parts = raw.split(':').filter(Boolean);
    return parts.length >= 2 ? `${parts[0]}:${parts[1]}:*:*` : 'ipv6';
  }
  return 'masked';
}

function classifyChannel({ referrer = '', utmSource = '', utmMedium = '', ref = '', host = '', ua = '' } = {}) {
  const srcToken = String(utmSource || ref || '').trim().toLowerCase();
  const refStr = String(referrer || '').trim();
  let refHost = '';
  if (refStr) {
    try {
      refHost = new URL(refStr).hostname.replace(/^www\./, '').toLowerCase();
    } catch (_) {
      refHost = refStr.slice(0, 60).toLowerCase();
    }
  }

  const uaLower = String(ua || '').toLowerCase();
  const combined = `${srcToken} ${refHost} ${uaLower}`;

  let channel = '직접 접속 (Direct)';
  if (/kakaotalk|kakao/.test(combined)) channel = '카카오톡';
  else if (/naver\.com|naver/.test(combined)) channel = '네이버';
  else if (/google\.|google/.test(combined)) channel = '구글';
  else if (/instagram|l\.instagram|\big\b/.test(combined)) channel = '인스타그램';
  else if (/discord/.test(combined)) channel = '디스코드';
  else if (/youtube|youtu\.be/.test(combined)) channel = '유튜브';
  else if (/twitter|x\.com|t\.co/.test(combined)) channel = 'X/트위터';
  else if (/github/.test(combined)) channel = 'GitHub';
  else if (/facebook|fb\.com|\bfb\b/.test(combined)) channel = '페이스북';
  else if (/everytime/.test(combined)) channel = '에브리타임';
  else if (utmSource || ref) channel = `공유 링크 (${String(utmSource || ref).slice(0, 24)})`;
  else if (refHost && host && !refHost.includes(String(host).split(':')[0].toLowerCase())) {
    channel = `외부 링크 (${refHost.slice(0, 30)})`;
  }

  const cleanHost = String(host || '').toLowerCase();
  let accessType = '웹 도메인';
  if (cleanHost.includes('trycloudflare.com')) accessType = '외부 공유 (Cloudflare)';
  else if (!cleanHost || cleanHost.includes('localhost') || cleanHost.includes('127.0.0.1')) accessType = '로컬 접속';

  return { channel, refHost, accessType };
}

function extractRequestTracking(req, trackingPayload = {}) {
  const payload = trackingPayload && typeof trackingPayload === 'object' ? trackingPayload : {};
  const touch = payload.currentTouch && typeof payload.currentTouch === 'object' ? payload.currentTouch : payload;
  const firstTouch = payload.firstTouch && typeof payload.firstTouch === 'object' ? payload.firstTouch : null;

  const ua = String(req.headers['user-agent'] || '');
  const host = String(touch.host || req.headers['x-forwarded-host'] || req.headers.host || '').slice(0, 120);
  const referrer = String(touch.referrer || req.headers.referer || '').slice(0, 300);
  const utmSource = String(touch.utmSource || '').trim().slice(0, 48);
  const utmMedium = String(touch.utmMedium || '').trim().slice(0, 48);
  const utmCampaign = String(touch.utmCampaign || '').trim().slice(0, 64);
  const utmContent = String(touch.utmContent || '').trim().slice(0, 64);
  const ref = String(touch.ref || '').trim().slice(0, 48);
  const landingPath = String(touch.landingPath || '/').slice(0, 160);
  const visitorId = String(payload.visitorId || '').trim().slice(0, 64);

  const deviceInfo = parseUserAgent(ua);
  const ipMasked = maskIp(req);
  const currentClassified = classifyChannel({ referrer, utmSource, utmMedium, ref, host, ua });

  let acquisition = {
    visitorId,
    referrer,
    refHost: currentClassified.refHost,
    utmSource,
    utmMedium,
    utmCampaign,
    utmContent,
    ref,
    landingPath,
    host,
    channel: currentClassified.channel,
    accessType: currentClassified.accessType,
    ipMasked,
    ...deviceInfo,
    capturedAt: Date.now(),
  };

  if (firstTouch && (firstTouch.utmSource || firstTouch.ref || firstTouch.referrer || firstTouch.host)) {
    const fHost = String(firstTouch.host || host).slice(0, 120);
    const fReferrer = String(firstTouch.referrer || '').slice(0, 300);
    const fUtmSource = String(firstTouch.utmSource || '').trim().slice(0, 48);
    const fUtmMedium = String(firstTouch.utmMedium || '').trim().slice(0, 48);
    const fUtmCampaign = String(firstTouch.utmCampaign || '').trim().slice(0, 64);
    const fUtmContent = String(firstTouch.utmContent || '').trim().slice(0, 64);
    const fRef = String(firstTouch.ref || '').trim().slice(0, 48);
    const fClassified = classifyChannel({
      referrer: fReferrer,
      utmSource: fUtmSource,
      utmMedium: fUtmMedium,
      ref: fRef,
      host: fHost,
      ua,
    });
    acquisition = {
      visitorId,
      referrer: fReferrer,
      refHost: fClassified.refHost,
      utmSource: fUtmSource,
      utmMedium: fUtmMedium,
      utmCampaign: fUtmCampaign,
      utmContent: fUtmContent,
      ref: fRef,
      landingPath: String(firstTouch.landingPath || landingPath).slice(0, 160),
      host: fHost,
      channel: fClassified.channel,
      accessType: fClassified.accessType,
      ipMasked,
      ...deviceInfo,
      capturedAt: Number(firstTouch.firstSeenAt) || Date.now(),
    };
  }

  return {
    visitorId,
    acquisition,
    currentVisit: {
      visitorId,
      referrer,
      refHost: currentClassified.refHost,
      utmSource,
      utmMedium,
      utmCampaign,
      utmContent,
      ref,
      landingPath,
      host,
      channel: currentClassified.channel,
      accessType: currentClassified.accessType,
      ipMasked,
      ...deviceInfo,
      seenAt: Date.now(),
    },
  };
}

function ensureUserTrackingFields(user) {
  if (!user) return;
  if (!user.stateVersion || typeof user.stateVersion !== 'number') {
    user.stateVersion = 1;
  }
  if (!user.metrics || typeof user.metrics !== 'object') {
    user.metrics = {
      loginCount: 1,
      stateSyncCount: 0,
      roomJoinCount: 0,
      roomCreateCount: 0,
      chatCount: 0,
      cheerCount: 0,
      sprintCount: 0,
      lastActiveAt: user.updatedAt || user.createdAt || Date.now(),
    };
  }
  if (!user.acquisition) {
    user.acquisition = {
      visitorId: '',
      referrer: '',
      refHost: '',
      utmSource: '',
      utmMedium: '',
      utmCampaign: '',
      utmContent: '',
      ref: '',
      landingPath: '/',
      host: '',
      channel: '직접 접속 (Direct)',
      accessType: '로컬 접속',
      ipMasked: 'localhost',
      device: 'Desktop',
      os: 'Unknown',
      browser: 'Unknown',
      capturedAt: user.createdAt || Date.now(),
    };
  }
}

function recordActivity({ type, user = null, detail = '', meta = {} }) {
  const now = Date.now();
  const entry = {
    id: `act-${now}-${crypto.randomBytes(3).toString('hex')}`,
    type: String(type || 'system'),
    userId: user ? user.id : null,
    username: user ? user.username : null,
    userName: user ? user.state?.profile?.name || user.username : meta.userName || '방문자',
    avatar: user ? user.state?.profile?.avatar || '⚡' : meta.avatar || '👀',
    detail: String(detail || '').slice(0, 160),
    meta,
    createdAt: now,
  };
  db.activityLogs.push(entry);
  if (db.activityLogs.length > MAX_ACTIVITY_LOGS) {
    db.activityLogs.splice(0, db.activityLogs.length - MAX_ACTIVITY_LOGS);
  }
  scheduleSaveDb();
  broadcastAdminEvent('admin-activity', { activity: entry, serverTime: now });
  return entry;
}

function evaluateUserUsage(user, userRooms = [], recent24hEvents = 0, now = Date.now()) {
  normalizeUserDailyState(user);
  ensureUserTrackingFields(user);
  const st = user.state || {};
  const summary = getUserPublicSummary(user);
  const todayKey = getTodayKey(new Date(now));

  let todaySeconds = summary.baseSeconds || 0;
  if (summary.status === 'studying' && summary.startedAt) {
    todaySeconds += Math.max(0, Math.floor((now - summary.startedAt) / 1000));
  }

  const history = st.dailyHistory || {};
  let pastHistorySeconds = 0;
  let activeDays = todaySeconds > 0 ? 1 : 0;
  for (const [k, v] of Object.entries(history)) {
    const val = Math.max(0, Number(v) || 0);
    if (k !== todayKey) {
      pastHistorySeconds += val;
      if (val > 0) activeDays += 1;
    }
  }
  const totalStudySeconds = pastHistorySeconds + todaySeconds;
  const sessionsCount = Array.isArray(st.sessions) ? st.sessions.length : 0;
  const todos = Array.isArray(st.todos) ? st.todos : [];
  const totalTodos = todos.length;
  const completedTodos = todos.filter((t) => t.done).length;
  const customSubjectsCount = (st.subjects || []).filter((s) => !String(s.id || '').startsWith('subj-')).length;
  const metrics = user.metrics || {};

  // 1. 학습 몰입도 (0~35)
  const studyHours = totalStudySeconds / 3600;
  const timePts = Math.min(20, studyHours >= 10 ? 20 : studyHours * 2);
  const sessionPts = Math.min(10, sessionsCount * 2.5);
  const goalRatio = (st.dailyGoalSeconds || 1) > 0 ? Math.min(1, todaySeconds / (st.dailyGoalSeconds || 21600)) : 0;
  const goalPts = goalRatio * 5;
  const studyScore = Math.round(timePts + sessionPts + goalPts);

  // 2. 지속성 & 리텐션 (0~25)
  const lastActiveAt = metrics.lastActiveAt || user.updatedAt || user.createdAt || now;
  const hoursSinceActive = Math.max(0, (now - lastActiveAt) / 3600000);
  let recencyPts = 1;
  if (summary.isOnline || hoursSinceActive <= 1) recencyPts = 10;
  else if (hoursSinceActive <= 24) recencyPts = 8;
  else if (hoursSinceActive <= 72) recencyPts = 5;
  else if (hoursSinceActive <= 168) recencyPts = 3;
  const daysPts = Math.min(10, activeDays * 2.5);
  const loginPts = Math.min(5, (Number(metrics.loginCount) || 1) * 1.25);
  const retentionScore = Math.round(recencyPts + daysPts + loginPts);

  // 3. 기능 활용도 (0~25, 8개 핵심 기능)
  const usedTimer = totalStudySeconds > 0 || sessionsCount > 0 || summary.status === 'studying';
  const usedSubjects = customSubjectsCount > 0 || (st.subjects || []).some((s) => (Number(s.seconds) || 0) > 0);
  const usedTodos = totalTodos > 2 || completedTodos > 0 || Boolean(st.pinnedTodoId);
  const usedRooms = userRooms.length > 0 || (metrics.roomJoinCount || 0) > 0 || (metrics.roomCreateCount || 0) > 0;
  const usedSocial = (metrics.chatCount || 0) > 0 || (metrics.cheerCount || 0) > 0 || (metrics.sprintCount || 0) > 0;
  const usedCustomize = (st.accent && st.accent !== 'lime') || (st.timerStyle && st.timerStyle !== 'ring') || (st.theme && st.theme !== 'dark');
  const usedMemo = Boolean(String(st.scratchpad || '').trim());
  const isRegistered = !user.isGuest;

  const features = [
    { id: 'timer', label: '타이머 측정', used: usedTimer },
    { id: 'subjects', label: '과목 관리', used: usedSubjects },
    { id: 'todos', label: '할 일/핀', used: usedTodos },
    { id: 'rooms', label: '스터디룸', used: usedRooms },
    { id: 'social', label: '채팅/응원', used: usedSocial },
    { id: 'customize', label: '테마 설정', used: usedCustomize },
    { id: 'memo', label: '메모장', used: usedMemo },
    { id: 'registered', label: '정식 회원', used: isRegistered },
  ];
  const usedCount = features.filter((f) => f.used).length;
  const featureScore = Math.round((usedCount / features.length) * 25);

  // 4. 실시간 활동성 (0~15)
  const statusPts = summary.status === 'studying' ? 10 : summary.isOnline ? 7 : 0;
  const eventPts = Math.min(5, recent24hEvents * 1);
  const liveScore = Math.round(statusPts + eventPts);

  const score = Math.min(100, Math.max(0, studyScore + retentionScore + featureScore + liveScore));
  let grade = 'D';
  let tierLabel = '⚠️ 이탈 위험';
  if (score >= 85) {
    grade = 'S';
    tierLabel = '🔥 핵심 열공러';
  } else if (score >= 65) {
    grade = 'A';
    tierLabel = '⚡ 활발 사용자';
  } else if (score >= 40) {
    grade = 'B';
    tierLabel = '📘 일반 사용자';
  } else if (score >= 20) {
    grade = 'C';
    tierLabel = '🌱 탐색 중';
  }

  let diagnosis = '초기 탐색 단계의 사용자입니다.';
  const tags = [];
  if (user.isGuest) tags.push('게스트 전환 필요');
  if (!usedTimer) {
    diagnosis = '가입 후 첫 타이머를 아직 시작하지 않았습니다 (온보딩 가이드 권장).';
    tags.push('타이머 미실행');
  } else if (score >= 85) {
    diagnosis = '타이머·스터디룸·소셜 기능을 고르게 활용하는 최상위 핵심 사용자입니다.';
    tags.push('고몰입', '다기능 활용');
  } else if (!usedRooms && totalStudySeconds >= 1800) {
    diagnosis = '개인 타이머 몰입도는 좋으나 스터디룸 미참여 상태입니다. 방 초대 유도가 효과적입니다.';
    tags.push('솔로 스터디', '방 참여 추천');
  } else if (hoursSinceActive > 72) {
    diagnosis = '최근 3일 이상 접속 기록이 없어 이탈 위험이 높습니다.';
    tags.push('장기 미접속');
  } else if (summary.isOnline) {
    diagnosis = '현재 실시간 접속 중이며 핵심 기능을 정상적으로 탐색·활용하고 있습니다.';
    tags.push('현재 활성');
  } else {
    diagnosis = '기본 학습 흐름을 경험한 상태이며 재방문 및 스터디룸 참여 시 점수가 크게 상승합니다.';
    tags.push('성장 잠재');
  }

  return {
    score,
    grade,
    tierLabel,
    diagnosis,
    tags,
    breakdown: {
      study: studyScore,       // / 35
      retention: retentionScore, // / 25
      feature: featureScore,   // / 25
      live: liveScore,         // / 15
    },
    features,
    usedFeaturesCount: usedCount,
    todaySeconds,
    totalStudySeconds,
    activeDays,
    sessionsCount,
    totalTodos,
    completedTodos,
    lastActiveAt,
  };
}

function buildAdminOverview() {
  const now = Date.now();
  const oneDayAgo = now - 24 * 3600 * 1000;
  const allRooms = Object.values(db.rooms || {});

  const userRoomsMap = new Map();
  for (const room of allRooms) {
    for (const uid of room.memberIds || []) {
      if (!userRoomsMap.has(uid)) userRoomsMap.set(uid, []);
      userRoomsMap.get(uid).push({ roomId: room.id, name: room.name });
    }
  }

  const recentEventCounts = new Map();
  for (const log of db.activityLogs || []) {
    if (log.userId && log.createdAt >= oneDayAgo) {
      recentEventCounts.set(log.userId, (recentEventCounts.get(log.userId) || 0) + 1);
    }
  }

  const users = Object.values(db.users || {})
    .map((user) => {
      ensureUserTrackingFields(user);
      const summary = getUserPublicSummary(user);
      const userRooms = userRoomsMap.get(user.id) || [];
      const recent24h = recentEventCounts.get(user.id) || 0;
      const usage = evaluateUserUsage(user, userRooms, recent24h, now);
      return {
        userId: user.id,
        username: user.username,
        name: summary.name,
        avatar: summary.avatar,
        category: summary.category,
        isGuest: Boolean(user.isGuest),
        isAdmin: isAdminUser(user),
        createdAt: user.createdAt || now,
        updatedAt: user.updatedAt || user.createdAt || now,
        isOnline: summary.isOnline,
        isBackgroundStudying: Boolean(summary.isBackgroundStudying),
        status: summary.status,
        subjectName: summary.subjectName,
        baseSeconds: summary.baseSeconds,
        startedAt: summary.startedAt,
        dailyGoalSeconds: summary.dailyGoalSeconds,
        rooms: userRooms,
        metrics: user.metrics,
        acquisition: user.acquisition,
        lastVisit: user.lastVisit || user.acquisition,
        usage,
      };
    })
    .sort((a, b) => (b.isOnline - a.isOnline) || (b.usage.lastActiveAt - a.usage.lastActiveAt));

  // 채널별 통계 집계
  const channelMap = new Map();
  const ensureChan = (chName) => {
    const key = chName || '직접 접속 (Direct)';
    if (!channelMap.has(key)) {
      channelMap.set(key, {
        channel: key,
        visits: 0,
        signups: 0,
        guests: 0,
        scoreSum: 0,
        studySecondsSum: 0,
        activeUsers: 0,
      });
    }
    return channelMap.get(key);
  };

  for (const v of db.visits || []) {
    const row = ensureChan(v.channel);
    row.visits += 1;
  }
  for (const u of users) {
    const row = ensureChan(u.acquisition?.channel);
    if (u.isGuest) row.guests += 1;
    else row.signups += 1;
    row.scoreSum += u.usage.score;
    row.studySecondsSum += u.usage.totalStudySeconds;
    if (u.usage.todaySeconds > 0 || u.isOnline) row.activeUsers += 1;
  }

  const channelStats = Array.from(channelMap.values())
    .map((c) => {
      const totalAccounts = c.signups + c.guests;
      const denom = Math.max(c.visits, totalAccounts, 1);
      return {
        channel: c.channel,
        visits: c.visits,
        signups: c.signups,
        guests: c.guests,
        conversionRate: Math.min(100, Math.round((totalAccounts / denom) * 100)),
        avgScore: totalAccounts > 0 ? Math.round(c.scoreSum / totalAccounts) : 0,
        avgStudySeconds: totalAccounts > 0 ? Math.round(c.studySecondsSum / totalAccounts) : 0,
        activeUsers: c.activeUsers,
      };
    })
    .sort((a, b) => (b.signups + b.guests) - (a.signups + a.guests) || b.visits - a.visits);

  // 기기/접속 방식 통계
  const deviceCounts = {};
  const accessTypeCounts = {};
  for (const u of users) {
    const dev = u.lastVisit?.device || u.acquisition?.device || 'Unknown';
    const acc = u.lastVisit?.accessType || u.acquisition?.accessType || '로컬 접속';
    deviceCounts[dev] = (deviceCounts[dev] || 0) + 1;
    accessTypeCounts[acc] = (accessTypeCounts[acc] || 0) + 1;
  }

  // 서비스 전체 사용도 평가 요약
  const tierDist = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  const featureTotals = new Map();
  let totalScoreSum = 0;
  let totalTodaySeconds = 0;
  let registeredCount = 0;
  let guestCount = 0;
  let newSignups24h = 0;

  for (const u of users) {
    tierDist[u.usage.grade] = (tierDist[u.usage.grade] || 0) + 1;
    totalScoreSum += u.usage.score;
    totalTodaySeconds += u.usage.todaySeconds;
    if (u.isGuest) guestCount += 1;
    else registeredCount += 1;
    if (u.createdAt >= oneDayAgo) newSignups24h += 1;

    for (const f of u.usage.features) {
      if (!featureTotals.has(f.id)) featureTotals.set(f.id, { id: f.id, label: f.label, count: 0 });
      if (f.used) featureTotals.get(f.id).count += 1;
    }
  }

  const userCount = users.length;
  const avgScore = userCount > 0 ? Math.round(totalScoreSum / userCount) : 0;
  let overallGrade = 'D';
  let overallLabel = '초기 활성화 필요';
  if (avgScore >= 85) { overallGrade = 'S'; overallLabel = '최고 수준의 활성도'; }
  else if (avgScore >= 65) { overallGrade = 'A'; overallLabel = '우수한 사용자 참여'; }
  else if (avgScore >= 40) { overallGrade = 'B'; overallLabel = '안정적 성장 단계'; }
  else if (avgScore >= 20) { overallGrade = 'C'; overallLabel = '온보딩·재방문 강화 권장'; }

  const featureAdoption = Array.from(featureTotals.values()).map((f) => ({
    ...f,
    rate: userCount > 0 ? Math.round((f.count / userCount) * 100) : 0,
  }));

  const insights = [];
  if (userCount === 0) {
    insights.push('아직 등록된 사용자가 없습니다. 상단의 🔗 공유 링크 생성기로 친구를 초대해보세요.');
  } else {
    const timerUsers = featureAdoption.find((f) => f.id === 'timer')?.count || 0;
    const roomUsers = featureAdoption.find((f) => f.id === 'rooms')?.count || 0;
    if (timerUsers < userCount) {
      insights.push(`전체 ${userCount}명 중 ${userCount - timerUsers}명이 아직 타이머를 시작하지 않았습니다. 첫 1분 시작 유도가 효과적입니다.`);
    }
    if (roomUsers < Math.ceil(userCount * 0.5)) {
      insights.push('스터디룸 참여율이 50% 미만입니다. 공개 스터디룸이나 초대 링크(?join=코드)를 공유해보세요.');
    }
    if (channelStats.length > 0 && channelStats[0].channel !== '직접 접속 (Direct)') {
      insights.push(`주요 유입 채널은 '${channelStats[0].channel}' (${channelStats[0].signups + channelStats[0].guests}명)입니다.`);
    }
    if (insights.length === 0) {
      insights.push('핵심 기능(타이머·스터디룸·과목 관리) 활용도와 활성도가 고르게 유지되고 있습니다.');
    }
  }

  const onlineUsers = users.filter((u) => u.isOnline).length;
  const studyingUsers = users.filter((u) => u.status === 'studying').length;
  const rooms = getRoomListSummary(null, true).map((r) => ({
    ...r,
    ownerUsername: db.users[r.ownerId]?.username || '-',
    ownerName: db.users[r.ownerId]?.state?.profile?.name || '-',
  }));

  return {
    serverTime: now,
    systemInfo: {
      storage: tursoConfig ? (tursoConnected ? 'turso+local' : 'turso-error+local') : (sqliteDb ? 'sqlite' : 'json'),
      tursoSchema: tursoConfig ? 'normalized' : null,
      resetHourKst: STUDY_DAY_RESET_HOUR_KST,
      usingDefaultAdminKey: !process.env.ADMIN_KEY,
    },
    kpis: {
      totalUsers: userCount,
      registeredUsers: registeredCount,
      guestUsers: guestCount,
      onlineUsers,
      studyingUsers,
      newSignups24h,
      totalVisits: (db.visits || []).length,
      totalRooms: rooms.length,
      totalTodaySeconds,
    },
    usageSummary: {
      avgScore,
      overallGrade,
      overallLabel,
      tierDistribution: tierDist,
      featureAdoption,
      insights,
    },
    channelStats,
    deviceStats: {
      devices: deviceCounts,
      accessTypes: accessTypeCounts,
    },
    users,
    rooms,
    recentVisits: (db.visits || []).slice(-60).reverse(),
    activityLogs: (db.activityLogs || []).slice(-120).reverse(),
  };
}

/* =========================================================
 * HTTP 헬퍼 & 인증 미들웨어
 * ========================================================= */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function getAuthUser(req, searchParams = null) {
  const authHeader = req.headers.authorization || '';
  let token = '';
  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (searchParams && searchParams.get('token')) {
    token = String(searchParams.get('token')).trim();
  }
  if (!token) return null;
  const userId = db.tokens[token];
  if (!userId || !db.users[userId]) return null;
  return { user: db.users[userId], token };
}

function isAdminUser(user) {
  return Boolean(user && !user.isGuest && ADMIN_USERNAMES.has(user.username));
}

function getAdminAuth(req, searchParams = null) {
  const authHeader = req.headers.authorization || '';
  let token = '';
  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (searchParams && searchParams.get('token')) {
    token = String(searchParams.get('token')).trim();
  }
  if (!token) return null;
  if (adminTokens.has(token)) {
    return { mode: 'key', token, adminName: '관리자 키 세션', user: null };
  }
  const auth = getAuthUser(req, searchParams);
  if (auth && isAdminUser(auth.user)) {
    return {
      mode: 'user',
      token: auth.token,
      adminName: auth.user.state?.profile?.name || auth.user.username,
      user: auth.user,
    };
  }
  return null;
}

function sanitizeUserResponse(user) {
  normalizeUserDailyState(user);
  ensureUserTrackingFields(user);
  const unreadNotifications = Array.isArray(user.notifications) ? user.notifications.filter((n) => !n.read).slice(0, 10) : [];
  return {
    id: user.id,
    username: user.username,
    isGuest: Boolean(user.isGuest),
    isAdmin: isAdminUser(user),
    stateVersion: user.stateVersion || 1,
    serverTime: Date.now(),
    pwaInstalled: Boolean(user.pwaInstalled),
    unreadNotifications,
    notificationsCount: unreadNotifications.length,
    state: user.state,
  };
}

/* =========================================================
 * 영구 알림함 + 무의존성 VAPID Web Push (빈 페이로드 + Pull)
 * ========================================================= */
function buildVapidAuthHeader(endpoint, subject = 'mailto:admin@studymate.app') {
  if (!db.vapidKeys) db.vapidKeys = generateVapidKeys();
  const origin = new URL(endpoint).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ aud: origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const sig = crypto
    .sign('sha256', Buffer.from(unsigned), { key: db.vapidKeys.privateKeyPem, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `vapid t=${unsigned}.${sig}, k=${db.vapidKeys.publicKey}`;
}

async function sendWebPushTickle(targetUserId) {
  const subs = Object.values(db.pushSubs || {}).filter((s) => s.userId === targetUserId);
  if (!subs.length) return;
  let pruned = false;
  await Promise.allSettled(
    subs.map(async (sub) => {
      try {
        const res = await fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            TTL: '120',
            Urgency: 'high',
            Authorization: buildVapidAuthHeader(sub.endpoint),
            'Content-Length': '0',
          },
        });
        if (res.status === 404 || res.status === 410) {
          delete db.pushSubs[sub.id];
          pruned = true;
        }
      } catch (_) {}
    })
  );
  if (pruned) scheduleSaveDb();
}

function enqueueUserNotification(targetUserId, { type, title, body, roomId = null, fromName = '' }) {
  const target = db.users[targetUserId];
  if (!target || target.isGuest) return null;
  const now = Date.now();
  const notif = {
    id: `ntf-${now}-${Math.random().toString(36).slice(2, 7)}`,
    type: String(type || 'info'),
    title: String(title || 'STUDYMATE').slice(0, 60),
    body: String(body || '').slice(0, 140),
    roomId: roomId ? String(roomId) : null,
    fromName: String(fromName || '').slice(0, 24),
    createdAt: now,
    read: false,
  };
  if (!Array.isArray(target.notifications)) target.notifications = [];
  target.notifications.unshift(notif);
  if (target.notifications.length > 30) target.notifications.length = 30;
  scheduleSaveDb();

  const clients = activeClients.get(targetUserId);
  if (clients) {
    for (const entry of clients) {
      sendSse(entry.res, 'user-notification', { notification: notif, serverTime: now });
    }
  }
  sendWebPushTickle(targetUserId).catch(() => {});
  return notif;
}

function handleGetNotifications(req, res) {
  const auth = getAuthUser(req);
  if (!auth) return void sendJson(res, 401, { error: '로그인이 필요합니다.' });
  const list = Array.isArray(auth.user.notifications) ? auth.user.notifications.slice(0, 30) : [];
  const unreadCount = list.filter((n) => !n.read).length;
  sendJson(res, 200, { ok: true, notifications: list, unreadCount });
}

async function handleReadNotifications(req, res) {
  const auth = getAuthUser(req);
  if (!auth) return void sendJson(res, 401, { error: '로그인이 필요합니다.' });
  let body = {};
  try { body = await readJsonBody(req); } catch (_) {}
  const list = Array.isArray(auth.user.notifications) ? auth.user.notifications : [];
  if (body.all) {
    list.forEach((n) => { n.read = true; });
  } else if (body.id) {
    list.forEach((n) => { if (n.id === body.id) n.read = true; });
  }
  scheduleSaveDb();
  sendJson(res, 200, { ok: true, unreadCount: list.filter((n) => !n.read).length });
}

function handleGetVapidKey(req, res) {
  if (!db.vapidKeys) {
    db.vapidKeys = generateVapidKeys();
    scheduleSaveDb();
  }
  sendJson(res, 200, { ok: true, publicKey: db.vapidKeys.publicKey });
}

async function handlePushSubscribe(req, res) {
  const auth = getAuthUser(req);
  if (!auth) return void sendJson(res, 401, { error: '로그인이 필요합니다.' });
  let body;
  try { body = await readJsonBody(req); } catch (err) { return void sendJson(res, 400, { error: err.message }); }
  const endpoint = String(body.endpoint || '').trim();
  if (!endpoint.startsWith('https://') && !endpoint.startsWith('http://')) {
    return void sendJson(res, 400, { error: '올바른 Push endpoint가 아닙니다.' });
  }
  const now = Date.now();
  const existing = Object.values(db.pushSubs || {}).find((s) => s.endpoint === endpoint);
  const subId = existing ? existing.id : `psub-${crypto.randomBytes(8).toString('hex')}`;
  const pullSecret = existing ? existing.pullSecret : crypto.randomBytes(16).toString('hex');
  db.pushSubs[subId] = {
    id: subId,
    userId: auth.user.id,
    endpoint,
    keys: body.keys || null,
    pullSecret,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  scheduleSaveDb();
  sendJson(res, 200, { ok: true, subId, pullSecret });
}

async function handlePushUnsubscribe(req, res) {
  const auth = getAuthUser(req);
  if (!auth) return void sendJson(res, 401, { error: '로그인이 필요합니다.' });
  let body = {};
  try { body = await readJsonBody(req); } catch (_) {}
  const endpoint = String(body.endpoint || '').trim();
  for (const [id, sub] of Object.entries(db.pushSubs || {})) {
    if (sub.userId === auth.user.id && (!endpoint || sub.endpoint === endpoint)) {
      delete db.pushSubs[id];
    }
  }
  scheduleSaveDb();
  sendJson(res, 200, { ok: true });
}

function handlePushPull(req, res, searchParams) {
  const subId = String(searchParams.get('subId') || '').trim();
  const secret = String(searchParams.get('secret') || '').trim();
  const sub = db.pushSubs?.[subId];
  if (!sub || sub.pullSecret !== secret) {
    return void sendJson(res, 403, { error: 'Forbidden' });
  }
  const user = db.users[sub.userId];
  const list = Array.isArray(user?.notifications) ? user.notifications : [];
  const latest = list.find((n) => !n.read) || list[0] || {
    title: 'STUDYMATE',
    body: '새로운 스터디 알림이 도착했습니다.',
    roomId: null,
    id: 'default',
  };
  sendJson(res, 200, {
    ok: true,
    notification: {
      title: latest.title,
      body: latest.body,
      roomId: latest.roomId || null,
      tag: latest.id || 'studymate',
    },
  });
}

// 24시간 연속으로 공부 타이머가 돌아가면 서버가 자동 정지(정확히 24시간까지만 기록)
const MAX_CONTINUOUS_STUDY_SECONDS = 24 * 3600;
function autoStopLongSessions() {
  const now = Date.now();
  let changed = false;
  for (const user of Object.values(db.users || {})) {
    const st = user.state;
    const t = st && st.timer;
    if (!t || t.status !== 'studying' || !t.sessionStartedAt) continue;
    const elapsed = Math.floor((now - Number(t.sessionStartedAt)) / 1000);
    if (elapsed < MAX_CONTINUOUS_STUDY_SECONDS) continue;

    t.sessionBaseSeconds = (Number(t.sessionBaseSeconds) || 0) + MAX_CONTINUOUS_STUDY_SECONDS;
    t.sessionStartedAt = null;
    t.status = 'idle';
    t.autoStoppedAt = now;
    if (t.sessionBaseSeconds > (Number(st.longestFocusSeconds) || 0)) {
      st.longestFocusSeconds = t.sessionBaseSeconds;
    }
    user.stateVersion = (user.stateVersion || 1) + 1;
    user.updatedAt = now;

    const activeSubj = (st.subjects || []).find((s) => s.id === st.activeSubjectId) || (st.subjects || [])[0];
    const committedToday = (st.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
    if (livePresence.has(user.id)) {
      livePresence.set(user.id, {
        status: 'idle',
        subjectName: activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : '자율 학습',
        subjectColor: activeSubj?.color || '#ccff00',
        baseSeconds: committedToday + t.sessionBaseSeconds,
        startedAt: null,
        updatedAt: now,
      });
    }
    recordActivity({
      type: 'study_pause',
      user,
      detail: '⏹ 24시간 연속 공부로 타이머 자동 정지',
      meta: { autoStopped: true },
    });
    if (!user.isGuest) {
      broadcastAllClients('user-update', { user: getUserPublicSummary(user), serverTime: now });
    }
    changed = true;
  }
  if (changed) scheduleSaveDb();
}

// 앱(PWA)으로 실행된 계정 표시: 다른 브라우저/카톡 인앱에서 접속해도 설치 안내를 숨기기 위함
async function handlePwaInstalled(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }
  if (!auth.user.pwaInstalled) {
    auth.user.pwaInstalled = true;
    scheduleSaveDb();
  }
  sendJson(res, 200, { ok: true });
}

/* =========================================================
 * 라우트 핸들러
 * ========================================================= */
async function handleRegister(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const username = sanitizeUsername(body.username);
  const password = String(body.password || '');
  if (username.length < 2) {
    sendJson(res, 400, { error: '아이디는 영문/숫자 2자 이상이어야 합니다.' });
    return;
  }
  if (password.length < 4) {
    sendJson(res, 400, { error: '비밀번호는 4자 이상이어야 합니다.' });
    return;
  }

  const exists = Object.values(db.users).some((u) => u.username === username);
  if (exists) {
    sendJson(res, 409, { error: '이미 사용 중인 아이디입니다.' });
    return;
  }

  const userId = `u-${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  const track = extractRequestTracking(req, body.tracking);
  const user = {
    id: userId,
    username,
    passwordHash: hashPassword(password),
    isGuest: false,
    stateVersion: 1,
    createdAt: now,
    updatedAt: now,
    acquisition: track.acquisition,
    lastVisit: track.currentVisit,
    metrics: {
      loginCount: 1,
      stateSyncCount: 0,
      roomJoinCount: 0,
      roomCreateCount: 0,
      chatCount: 0,
      cheerCount: 0,
      sprintCount: 0,
      lastActiveAt: now,
    },
    state: createDefaultUserState({
      name: body.name || username,
      avatar: body.avatar || '⚡',
      category: body.category,
      quote: body.quote,
      dailyGoalSeconds: (Number(body.goalHours) || 6) * 3600,
      ddayTitle: body.ddayTitle,
      ddayDate: body.ddayDate,
    }),
  };

  db.users[userId] = user;
  if (track.visitorId) {
    for (const v of db.visits) {
      if (v.visitorId === track.visitorId && !v.userId) {
        v.userId = userId;
        v.username = username;
      }
    }
  }
  const token = generateToken();
  db.tokens[token] = userId;
  recordActivity({
    type: 'register',
    user,
    detail: `신규 회원가입 (${track.acquisition.channel} · ${track.acquisition.accessType})`,
    meta: { channel: track.acquisition.channel, host: track.acquisition.host, device: track.acquisition.device },
  });
  scheduleSaveDb();

  broadcastAllClients('user-update', { user: getUserPublicSummary(user), serverTime: now });
  sendJson(res, 200, { ok: true, token, user: sanitizeUserResponse(user) });
}

async function handleLogin(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const username = sanitizeUsername(body.username);
  const password = String(body.password || '');
  const user = Object.values(db.users).find((u) => u.username === username);

  if (!user || user.isGuest || !verifyPassword(password, user.passwordHash)) {
    sendJson(res, 401, { error: '아이디 또는 비밀번호가 올바르지 않습니다.' });
    return;
  }

  const token = generateToken();
  db.tokens[token] = user.id;
  const now = Date.now();
  const track = extractRequestTracking(req, body.tracking);
  ensureUserTrackingFields(user);
  if (!user.acquisition || (!user.acquisition.host && track.acquisition.host)) {
    user.acquisition = track.acquisition;
  }
  user.lastVisit = track.currentVisit;
  user.metrics.loginCount = (user.metrics.loginCount || 0) + 1;
  user.metrics.lastActiveAt = now;
  user.updatedAt = now;
  recordActivity({
    type: 'login',
    user,
    detail: `로그인 (${track.currentVisit.channel} · ${track.currentVisit.device}/${track.currentVisit.browser})`,
    meta: { channel: track.currentVisit.channel, host: track.currentVisit.host, device: track.currentVisit.device },
  });
  scheduleSaveDb();

  sendJson(res, 200, { ok: true, token, user: sanitizeUserResponse(user) });
}

async function handleGuest(req, res) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (_) {}

  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  const userId = `g-${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  const track = extractRequestTracking(req, body.tracking);
  const user = {
    id: userId,
    username: `guest_${suffix.toLowerCase()}`,
    passwordHash: '',
    isGuest: true,
    stateVersion: 1,
    createdAt: now,
    updatedAt: now,
    acquisition: track.acquisition,
    lastVisit: track.currentVisit,
    metrics: {
      loginCount: 1,
      stateSyncCount: 0,
      roomJoinCount: 0,
      roomCreateCount: 0,
      chatCount: 0,
      cheerCount: 0,
      sprintCount: 0,
      lastActiveAt: now,
    },
    state: createDefaultUserState({
      name: String(body.name || `게스트-${suffix}`).slice(0, 20),
      avatar: body.avatar || '🎧',
      category: body.category || '자율 학습',
      quote: body.quote || '오늘도 열공!',
    }),
  };

  db.users[userId] = user;
  if (track.visitorId) {
    for (const v of db.visits) {
      if (v.visitorId === track.visitorId && !v.userId) {
        v.userId = userId;
        v.username = user.username;
      }
    }
  }
  const token = generateToken();
  db.tokens[token] = userId;
  recordActivity({
    type: 'guest',
    user,
    detail: `게스트 입장 (${track.acquisition.channel} · ${track.acquisition.accessType})`,
    meta: { channel: track.acquisition.channel, host: track.acquisition.host, device: track.acquisition.device },
  });
  scheduleSaveDb();

  sendJson(res, 200, { ok: true, token, user: sanitizeUserResponse(user) });
}

async function handleUpgradeGuest(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }
  const { user, token } = auth;
  if (!user.isGuest) {
    sendJson(res, 400, { error: '이미 정식 회원 계정입니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const username = sanitizeUsername(body.username);
  const password = String(body.password || '');
  if (username.length < 2) {
    sendJson(res, 400, { error: '아이디는 영문/숫자 2자 이상이어야 합니다.' });
    return;
  }
  if (password.length < 4) {
    sendJson(res, 400, { error: '비밀번호는 4자 이상이어야 합니다.' });
    return;
  }

  const exists = Object.values(db.users).some((u) => u.id !== user.id && u.username === username);
  if (exists) {
    sendJson(res, 409, { error: '이미 사용 중인 아이디입니다.' });
    return;
  }

  const now = Date.now();
  user.username = username;
  user.passwordHash = hashPassword(password);
  user.isGuest = false;
  user.updatedAt = now;
  if (user.state?.profile) {
    if (body.name && String(body.name).trim()) {
      user.state.profile.name = String(body.name).trim().slice(0, 20);
    }
    if (body.category && CATEGORIES.includes(body.category)) {
      user.state.profile.category = body.category;
    }
  }
  ensureUserTrackingFields(user);
  user.metrics.lastActiveAt = now;

  recordActivity({
    type: 'register',
    user,
    detail: `게스트 → 정식 회원 전환 (@${username}, 기존 기록 보존)`,
    meta: { convertedFromGuest: true },
  });
  scheduleSaveDb();

  broadcastAllClients('user-update', { user: getUserPublicSummary(user), serverTime: now });
  sendJson(res, 200, { ok: true, token, user: sanitizeUserResponse(user) });
}

async function handleChangePassword(req, res) {
  const auth = getAuthUser(req);
  if (!auth) return void sendJson(res, 401, { error: '로그인이 필요합니다.' });
  if (auth.user.isGuest) return void sendJson(res, 403, { error: '게스트 계정은 정식 회원 전환 후 비밀번호를 설정할 수 있습니다.' });

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return void sendJson(res, 400, { error: err.message });
  }
  const currentPassword = String(body.currentPassword || '');
  const newPassword = String(body.newPassword || '');
  if (!verifyPassword(currentPassword, auth.user.passwordHash)) {
    return void sendJson(res, 400, { error: '현재 비밀번호가 일치하지 않습니다.' });
  }
  if (newPassword.length < 4 || newPassword.length > 64) {
    return void sendJson(res, 400, { error: '새 비밀번호는 4~64자여야 합니다.' });
  }
  auth.user.passwordHash = hashPassword(newPassword);
  auth.user.updatedAt = Date.now();
  recordActivity({
    type: 'profile',
    user: auth.user,
    detail: '비밀번호 변경',
  });
  scheduleSaveDb();
  sendJson(res, 200, { ok: true });
}

async function handleLogout(req, res, searchParams = null) {
  const auth = getAuthUser(req, searchParams);
  if (!auth) {
    sendJson(res, 200, { ok: true });
    return;
  }

  const { user, token } = auth;
  const now = Date.now();
  ensureUserTrackingFields(user);
  normalizeUserDailyState(user);

  const st = user.state;
  const t = st.timer || (st.timer = { mode: 'stopwatch', status: 'idle', sessionBaseSeconds: 0 });
  if (t.status === 'studying' && t.sessionStartedAt) {
    const elapsed = Math.max(0, Math.floor((now - Number(t.sessionStartedAt)) / 1000));
    t.sessionBaseSeconds = (Number(t.sessionBaseSeconds) || 0) + elapsed;
    t.sessionStartedAt = null;
    if (t.sessionBaseSeconds > (st.longestFocusSeconds || 0)) {
      st.longestFocusSeconds = t.sessionBaseSeconds;
    }
  } else if (t.status === 'break' && t.breakStartedAt) {
    const brk = Math.max(0, Math.floor((now - Number(t.breakStartedAt)) / 1000));
    st.totalBreakSeconds = (Number(st.totalBreakSeconds) || 0) + (Number(t.breakBaseSeconds) || 0) + brk;
    t.breakBaseSeconds = 0;
    t.breakStartedAt = null;
  }
  t.status = 'idle';

  const committedToday = (st.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
  const totalToday = committedToday + (Number(t.sessionBaseSeconds) || 0);
  st.dailyHistory = st.dailyHistory || {};
  st.dailyHistory[st.dateKey || getTodayKey()] = totalToday;

  user.stateVersion = (user.stateVersion || 1) + 1;
  user.updatedAt = now;
  user.metrics.lastActiveAt = now;

  delete db.tokens[token];
  livePresence.delete(user.id);

  recordActivity({
    type: 'logout',
    user,
    detail: '로그아웃 (타이머 자동 정지 · 기록 저장)',
    meta: { totalToday },
  });
  scheduleSaveDb();

  const summary = getUserPublicSummary(user);
  if (!user.isGuest) {
    broadcastAllClients('user-update', { user: summary, serverTime: now });
  }
  const myClients = activeClients.get(user.id);
  if (myClients) {
    for (const entry of myClients) {
      sendSse(entry.res, 'self-state-sync', {
        state: user.state,
        stateVersion: user.stateVersion,
        sourceClientId: null,
        serverTime: now,
      });
    }
  }
  broadcastAdminEvent('admin-presence', { userId: user.id, status: 'offline', isOnline: summary.isOnline, serverTime: now });
  sendJson(res, 200, { ok: true, stateVersion: user.stateVersion, serverTime: now });
}

async function handlePutState(req, res, searchParams = null) {
  const auth = getAuthUser(req, searchParams);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const { user } = auth;
  const now = Date.now();
  ensureUserTrackingFields(user);
  normalizeUserDailyState(user);

  const currentVersion = user.stateVersion || 1;
  const serverCommitted = (user.state?.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
  const serverLiveElapsed =
    user.state?.timer?.status === 'studying' && user.state?.timer?.sessionStartedAt
      ? Math.max(0, Math.floor((now - Number(user.state.timer.sessionStartedAt)) / 1000))
      : 0;
  const serverTotalToday = serverCommitted + (Number(user.state?.timer?.sessionBaseSeconds) || 0) + serverLiveElapsed;

  const incState = body.state && typeof body.state === 'object' ? body.state : null;
  const incCommitted = incState && Array.isArray(incState.subjects)
    ? incState.subjects.reduce((sum, s) => sum + (Number(s.seconds) || 0), 0)
    : serverCommitted;
  const incTotalToday = incCommitted + (Number(incState?.timer?.sessionBaseSeconds) || 0);

  const missingOrStaleVersion = !body.force && (typeof body.baseVersion !== 'number' || body.baseVersion < currentVersion);
  const suspiciousZeroReset =
    !body.force &&
    !body.allowDecrease &&
    incState &&
    user.state?.dateKey === incState.dateKey &&
    serverTotalToday > 0 &&
    incTotalToday === 0 &&
    incState.timer?.status !== 'studying';

  if (missingOrStaleVersion || suspiciousZeroReset) {
    sendJson(res, 409, {
      ok: false,
      conflict: true,
      error: '다른 기기에서 업데이트된 최신 기록이 있습니다.',
      state: user.state,
      stateVersion: currentVersion,
      serverTime: now,
    });
    return;
  }

  const prevStatus = livePresence.get(user.id)?.status || user.state?.timer?.status || 'idle';
  const prevSessionsLen = Array.isArray(user.state?.sessions) ? user.state.sessions.length : 0;

  if (body.state && typeof body.state === 'object') {
    user.state = {
      ...user.state,
      ...body.state,
      profile: { ...(user.state?.profile || {}), ...(body.state.profile || {}) },
      dday: { ...(user.state?.dday || {}), ...(body.state.dday || {}) },
      timer: { ...(user.state?.timer || {}), ...(body.state.timer || {}) },
    };
  }
  user.stateVersion = currentVersion + 1;
  user.updatedAt = now;
  user.metrics.stateSyncCount = (user.metrics.stateSyncCount || 0) + 1;
  user.metrics.lastActiveAt = now;

  const st = user.state;
  const activeSubj = (st.subjects || []).find((s) => s.id === st.activeSubjectId) || (st.subjects || [])[0];
  const committedToday = (st.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
  const timerBase = committedToday + (Number(st.timer?.sessionBaseSeconds) || 0);
  const newStatus = ['studying', 'break', 'idle'].includes(st.timer?.status) ? st.timer.status : 'idle';
  const newSessionsLen = Array.isArray(st.sessions) ? st.sessions.length : 0;
  const subjLabel = activeSubj ? `${activeSubj.emoji} ${activeSubj.name}` : '자율 학습';

  livePresence.set(user.id, {
    status: newStatus,
    subjectName: subjLabel,
    subjectColor: activeSubj?.color || '#ccff00',
    baseSeconds: timerBase,
    startedAt: newStatus === 'studying' ? st.timer.sessionStartedAt : null,
    updatedAt: now,
  });

  if (newSessionsLen > prevSessionsLen) {
    const latestSess = st.sessions[0] || st.sessions[st.sessions.length - 1];
    const mins = latestSess ? Math.max(1, Math.round((Number(latestSess.durationSeconds) || 0) / 60)) : 0;
    recordActivity({
      type: 'study_finish',
      user,
      detail: `${subjLabel} 세션 기록 완료${mins ? ` (${mins}분)` : ''}`,
      meta: { subject: subjLabel, durationSeconds: latestSess?.durationSeconds || 0 },
    });
  } else if (newStatus === 'studying' && prevStatus !== 'studying') {
    recordActivity({
      type: 'study_start',
      user,
      detail: `${subjLabel} 공부 시작`,
      meta: { subject: subjLabel },
    });
  } else if (newStatus === 'break' && prevStatus !== 'break') {
    recordActivity({
      type: 'study_break',
      user,
      detail: '휴식 전환',
    });
  } else if (newStatus === 'idle' && prevStatus === 'studying') {
    recordActivity({
      type: 'study_pause',
      user,
      detail: `${subjLabel} 일시정지`,
    });
  }

  scheduleSaveDb();

  const summary = getUserPublicSummary(user);
  if (!user.isGuest) {
    broadcastAllClients('user-update', { user: summary, serverTime: now });
  }
  if (!body.silent) {
    const sourceClientId = body.clientId ? String(body.clientId) : null;
    const myClients = activeClients.get(user.id);
    if (myClients) {
      for (const entry of myClients) {
        if (!sourceClientId || entry.clientId !== sourceClientId) {
          sendSse(entry.res, 'self-state-sync', {
            state: user.state,
            stateVersion: user.stateVersion,
            sourceClientId,
            serverTime: now,
          });
        }
      }
    }
  }
  if (newStatus !== prevStatus || newSessionsLen !== prevSessionsLen) {
    broadcastAdminEvent('admin-presence', { userId: user.id, status: newStatus, isOnline: summary.isOnline, serverTime: now });
  }
  sendJson(res, 200, { ok: true, user: summary, stateVersion: user.stateVersion, serverTime: now });
}

function handleMeSync(req, res, searchParams) {
  const auth = getAuthUser(req, searchParams);
  if (!auth) {
    sendJson(res, 401, { error: '인증이 만료되었습니다.' });
    return;
  }
  const { user } = auth;
  normalizeUserDailyState(user);
  ensureUserTrackingFields(user);
  const currentVersion = user.stateVersion || 1;
  const sinceVersion = Number(searchParams.get('v')) || 0;
  const now = Date.now();
  if (currentVersion <= sinceVersion) {
    sendJson(res, 200, { ok: true, changed: false, stateVersion: currentVersion, serverTime: now });
    return;
  }
  sendJson(res, 200, {
    ok: true,
    changed: true,
    state: user.state,
    stateVersion: currentVersion,
    serverTime: now,
  });
}

async function handleCreateRoom(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const name = String(body.name || '').trim().slice(0, 30);
  if (!name) {
    sendJson(res, 400, { error: '스터디방 이름을 입력해주세요.' });
    return;
  }

  let roomId = sanitizeRoomId(body.roomId || `ROOM-${crypto.randomBytes(2).toString('hex').toUpperCase()}`);
  while (db.rooms[roomId]) {
    roomId = `ROOM-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  }

  const rawPw = String(body.password || '').trim();
  const now = Date.now();
  const room = {
    id: roomId,
    name,
    category: CATEGORIES.includes(body.category) ? body.category : '자율 학습',
    description: String(body.description || '').trim().slice(0, 80),
    passwordHash: rawPw ? hashPassword(rawPw) : null,
    maxMembers: Math.max(2, Math.min(30, Number(body.maxMembers) || 20)),
    coopGoalSeconds: Math.max(3600, Math.min(200 * 3600, (Number(body.coopGoalHours) || 10) * 3600)),
    ownerId: auth.user.id,
    memberIds: [auth.user.id],
    chat: [
      {
        id: `sys-${now}`,
        kind: 'system',
        fromId: auth.user.id,
        fromName: auth.user.state?.profile?.name || auth.user.username,
        text: `🎉 [${name}] 스터디방이 생성되었습니다!`,
        createdAt: now,
      },
    ],
    sprint: null,
    createdAt: now,
  };

  db.rooms[roomId] = room;
  ensureUserTrackingFields(auth.user);
  auth.user.metrics.roomCreateCount = (auth.user.metrics.roomCreateCount || 0) + 1;
  auth.user.metrics.lastActiveAt = now;
  recordActivity({
    type: 'room_create',
    user: auth.user,
    detail: `스터디방 생성 [${name}] (${room.passwordHash ? '비번방' : '공개방'})`,
    meta: { roomId, roomName: name },
  });
  scheduleSaveDb();

  broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
  sendJson(res, 200, { ok: true, room: getRoomDetail(room, auth.user.id) });
}

async function handleJoinRoom(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const roomId = sanitizeRoomId(body.roomId);
  const room = db.rooms[roomId];
  if (!room) {
    sendJson(res, 404, { error: '존재하지 않는 스터디방입니다.' });
    return;
  }

  const alreadyMember = (room.memberIds || []).includes(auth.user.id);
  if (!alreadyMember) {
    if (room.passwordHash) {
      const pw = String(body.password || '');
      if (!pw || !verifyPassword(pw, room.passwordHash)) {
        sendJson(res, 403, { error: '비밀번호가 일치하지 않습니다.' });
        return;
      }
    }
    if ((room.memberIds || []).length >= (room.maxMembers || 20)) {
      sendJson(res, 409, { error: '스터디방 정원이 가득 찼습니다.' });
      return;
    }
    room.memberIds.push(auth.user.id);
    const now = Date.now();
    const myName = auth.user.state?.profile?.name || auth.user.username;
    room.chat = room.chat || [];
    room.chat.push({
      id: `join-${now}`,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      text: `👋 ${myName}님이 스터디방에 참가했습니다.`,
      createdAt: now,
    });
    if (room.chat.length > MAX_CHAT_ITEMS) {
      room.chat.splice(0, room.chat.length - MAX_CHAT_ITEMS);
    }
    ensureUserTrackingFields(auth.user);
    auth.user.metrics.roomJoinCount = (auth.user.metrics.roomJoinCount || 0) + 1;
    auth.user.metrics.lastActiveAt = now;
    recordActivity({
      type: 'room_join',
      user: auth.user,
      detail: `스터디방 입장 [${room.name}]`,
      meta: { roomId, roomName: room.name },
    });
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-snapshot', { room: getRoomDetail(room, null), serverTime: now });
    broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
  }

  sendJson(res, 200, { ok: true, room: getRoomDetail(room, auth.user.id) });
}

async function handleLeaveRoom(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const roomId = sanitizeRoomId(body.roomId);
  const room = db.rooms[roomId];
  if (!room) {
    sendJson(res, 404, { error: '방을 찾을 수 없습니다.' });
    return;
  }

  room.memberIds = (room.memberIds || []).filter((id) => id !== auth.user.id);
  const now = Date.now();
  if (room.memberIds.length === 0) {
    delete db.rooms[roomId];
  } else {
    if (room.ownerId === auth.user.id) {
      room.ownerId = room.memberIds[0];
    }
    const myName = auth.user.state?.profile?.name || auth.user.username;
    room.chat.push({
      id: `leave-${now}`,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      text: `🚪 ${myName}님이 스터디방을 나갔습니다.`,
      createdAt: now,
    });
    broadcastRoomClients(roomId, 'room-snapshot', { room: getRoomDetail(room, null), serverTime: now });
  }

  ensureUserTrackingFields(auth.user);
  auth.user.metrics.lastActiveAt = now;
  recordActivity({
    type: 'room_leave',
    user: auth.user,
    detail: `스터디방 퇴장 [${room.name}]`,
    meta: { roomId, roomName: room.name },
  });
  scheduleSaveDb();
  broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
  sendJson(res, 200, { ok: true, roomId });
}

async function handleDeleteRoom(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const roomId = sanitizeRoomId(body.roomId);
  const room = db.rooms[roomId];
  if (!room) {
    sendJson(res, 404, { error: '방을 찾을 수 없습니다.' });
    return;
  }
  if (room.ownerId !== auth.user.id) {
    sendJson(res, 403, { error: '방장만 스터디방을 삭제할 수 있습니다.' });
    return;
  }

  delete db.rooms[roomId];
  recordActivity({
    type: 'room_delete',
    user: auth.user,
    detail: `스터디방 삭제 [${room.name}]`,
    meta: { roomId, roomName: room.name },
  });
  scheduleSaveDb();
  const now = Date.now();
  broadcastRoomClients(roomId, 'room-deleted', { roomId, serverTime: now });
  broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
  sendJson(res, 200, { ok: true, roomId });
}

async function handleRoomAction(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const roomId = sanitizeRoomId(body.roomId);
  const room = db.rooms[roomId];
  if (!room || !(room.memberIds || []).includes(auth.user.id)) {
    sendJson(res, 403, { error: '스터디방 멤버만 이용할 수 있습니다.' });
    return;
  }

  const now = Date.now();
  const myName = auth.user.state?.profile?.name || auth.user.username;
  const myAvatar = auth.user.state?.profile?.avatar || '⚡';
  const type = body.type;

  const pushRoomChat = (entry) => {
    room.chat = room.chat || [];
    room.chat.push(entry);
    if (room.chat.length > MAX_CHAT_ITEMS) {
      room.chat.splice(0, room.chat.length - MAX_CHAT_ITEMS);
    }
  };

  if (type === 'chat') {
    const text = String(body.text || '').trim().slice(0, 200);
    if (!text) {
      sendJson(res, 400, { error: '메시지를 입력하세요.' });
      return;
    }
    const msg = {
      id: `chat-${now}-${Math.random().toString(36).slice(2, 6)}`,
      roomId,
      kind: 'chat',
      fromId: auth.user.id,
      fromName: myName,
      fromAvatar: myAvatar,
      text,
      createdAt: now,
    };
    pushRoomChat(msg);
    ensureUserTrackingFields(auth.user);
    auth.user.metrics.chatCount = (auth.user.metrics.chatCount || 0) + 1;
    auth.user.metrics.lastActiveAt = now;
    recordActivity({
      type: 'room_chat',
      user: auth.user,
      detail: `[${room.name}] 채팅: "${text.slice(0, 40)}"`,
      meta: { roomId, roomName: room.name },
    });
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-chat', msg);
    sendJson(res, 200, { ok: true, msg });
    return;
  }

  if (type === 'cheer') {
    const emoji = String(body.emoji || '🔥').slice(0, 8);
    const label = String(body.label || '화이팅!').slice(0, 40);
    const toName = body.toName ? String(body.toName).slice(0, 24) : null;
    const cheer = {
      id: `chr-${now}-${Math.random().toString(36).slice(2, 6)}`,
      roomId,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      toId: body.toId || null,
      toName,
      emoji,
      label,
      text: toName ? `${myName} → ${toName}: ${emoji} ${label}` : `${myName}님의 응원: ${emoji} ${label}`,
      createdAt: now,
    };
    pushRoomChat(cheer);
    ensureUserTrackingFields(auth.user);
    auth.user.metrics.cheerCount = (auth.user.metrics.cheerCount || 0) + 1;
    auth.user.metrics.lastActiveAt = now;
    recordActivity({
      type: 'cheer',
      user: auth.user,
      detail: `[${room.name}] 응원 전송 (${emoji} ${label})`,
      meta: { roomId, toName },
    });
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-cheer', cheer);
    const cheerTargets = cheer.toId ? [cheer.toId] : (room.memberIds || []).filter((id) => id !== auth.user.id);
    cheerTargets.forEach((uid) => {
      enqueueUserNotification(uid, {
        type: 'cheer',
        title: `${emoji} [${room.name}] 응원 도착`,
        body: cheer.text,
        roomId,
        fromName: myName,
      });
    });
    sendJson(res, 200, { ok: true, cheer });
    return;
  }

  if (type === 'nudge') {
    const toId = body.toId ? String(body.toId) : null;
    const toName = body.toName ? String(body.toName).slice(0, 24) : null;
    const nudge = {
      id: `ndg-${now}-${Math.random().toString(36).slice(2, 6)}`,
      roomId,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      toId,
      toName,
      text: toName ? `${myName}님이 ⚡ ${toName}님을 콕 찔렀습니다!` : `${myName}님이 ⚡ 전체 집중 신호를 보냈습니다!`,
      createdAt: now,
    };
    pushRoomChat(nudge);
    ensureUserTrackingFields(auth.user);
    auth.user.metrics.cheerCount = (auth.user.metrics.cheerCount || 0) + 1;
    auth.user.metrics.lastActiveAt = now;
    recordActivity({
      type: 'cheer',
      user: auth.user,
      detail: `[${room.name}] 집중 신호 전송${toName ? ` (→ ${toName})` : ''}`,
      meta: { roomId, toName },
    });
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-nudge', nudge);
    const nudgeTargets = toId ? [toId] : (room.memberIds || []).filter((id) => id !== auth.user.id);
    nudgeTargets.forEach((uid) => {
      enqueueUserNotification(uid, {
        type: 'nudge',
        title: `⚡ ${myName}님의 찌르기`,
        body: `[${room.name}] ${nudge.text}`,
        roomId,
        fromName: myName,
      });
    });
    sendJson(res, 200, { ok: true, nudge });
    return;
  }

  if (type === 'sprint') {
    if (room.ownerId !== auth.user.id) {
      sendJson(res, 403, { error: '방장만 방 같이 달리기를 시작·중단할 수 있습니다.' });
      return;
    }
    if (body.action === 'stop') {
      room.sprint = null;
      const chatMsg = {
        id: `spr-stop-${now}`,
        roomId,
        kind: 'system',
        fromId: auth.user.id,
        fromName: myName,
        text: `⏹️ ${myName}님이 방 같이 달리기를 중단했습니다.`,
        createdAt: now,
      };
      pushRoomChat(chatMsg);
      scheduleSaveDb();
      broadcastRoomClients(roomId, 'room-sprint', { roomId, sprint: null, chatMsg, stoppedBy: myName, serverTime: now });
      sendJson(res, 200, { ok: true, sprint: null, chatMsg });
      return;
    }
    if (room.sprint && room.sprint.endsAt > now) {
      sendJson(res, 409, { error: '이미 진행 중인 같이 달리기가 있습니다.' });
      return;
    }
    const durationSeconds = Math.max(60, Math.min(7200, Number(body.durationSeconds) || 1500));
    const label = String(body.label || `${Math.round(durationSeconds / 60)}분 같이 달리기`).slice(0, 40);
    room.sprint = {
      id: `spr-${now}`,
      durationSeconds,
      label,
      startedAt: now,
      endsAt: now + durationSeconds * 1000,
      startedBy: myName,
      startedById: auth.user.id,
    };
    const chatMsg = {
      id: `spr-msg-${now}`,
      roomId,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      text: `🚀 ${myName}님이 [${label}] 방 같이 달리기를 시작했습니다!`,
      createdAt: now,
    };
    pushRoomChat(chatMsg);
    ensureUserTrackingFields(auth.user);
    auth.user.metrics.sprintCount = (auth.user.metrics.sprintCount || 0) + 1;
    auth.user.metrics.lastActiveAt = now;
    recordActivity({
      type: 'room_sprint',
      user: auth.user,
      detail: `[${room.name}] 같이 달리기 시작 (${label})`,
      meta: { roomId, durationSeconds },
    });
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-sprint', { roomId, sprint: room.sprint, chatMsg, serverTime: now });
    (room.memberIds || [])
      .filter((id) => id !== auth.user.id)
      .forEach((uid) => {
        enqueueUserNotification(uid, {
          type: 'sprint',
          title: `🚀 [${room.name}] 같이 달리기 시작!`,
          body: `${myName}님이 [${label}] 세션을 시작했습니다.`,
          roomId,
          fromName: myName,
        });
      });
    sendJson(res, 200, { ok: true, sprint: room.sprint, chatMsg });
    return;
  }

  if (type === 'coop-goal') {
    const goalSeconds = Math.max(3600, Math.min(200 * 3600, Number(body.goalSeconds) || 10 * 3600));
    room.coopGoalSeconds = goalSeconds;
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-coop-goal', { roomId, coopGoalSeconds: goalSeconds, updatedBy: myName });
    sendJson(res, 200, { ok: true, coopGoalSeconds: goalSeconds });
    return;
  }

  if (type === 'notice') {
    if (room.ownerId !== auth.user.id) {
      return void sendJson(res, 403, { error: '방장만 방 공지를 수정할 수 있습니다.' });
    }
    room.notice = String(body.notice || '').trim().slice(0, 120);
    const chatMsg = {
      id: `ntc-${now}-${Math.random().toString(36).slice(2, 6)}`,
      roomId,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      text: room.notice ? `📌 ${myName}님이 방 공지를 등록했습니다: ${room.notice}` : `📌 ${myName}님이 방 공지를 내렸습니다.`,
      createdAt: now,
    };
    pushRoomChat(chatMsg);
    scheduleSaveDb();
    broadcastRoomClients(roomId, 'room-snapshot', { room: getRoomDetail(room, null), serverTime: now });
    sendJson(res, 200, { ok: true, notice: room.notice });
    return;
  }

  if (type === 'kick') {
    if (room.ownerId !== auth.user.id) {
      return void sendJson(res, 403, { error: '방장만 멤버를 내보낼 수 있습니다.' });
    }
    const targetUserId = String(body.targetUserId || '').trim();
    if (!targetUserId || targetUserId === room.ownerId || !(room.memberIds || []).includes(targetUserId)) {
      return void sendJson(res, 400, { error: '내보낼 수 있는 멤버가 아닙니다.' });
    }
    room.memberIds = room.memberIds.filter((id) => id !== targetUserId);
    const targetUser = db.users[targetUserId];
    const targetName = targetUser?.state?.profile?.name || targetUser?.username || '멤버';
    const chatMsg = {
      id: `kck-${now}-${Math.random().toString(36).slice(2, 6)}`,
      roomId,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      text: `🚪 ${targetName}님이 방에서 내보내졌습니다.`,
      createdAt: now,
    };
    pushRoomChat(chatMsg);
    scheduleSaveDb();

    const targetClients = activeClients.get(targetUserId);
    if (targetClients) {
      for (const entry of targetClients) {
        if (entry.roomId === roomId) entry.roomId = null;
        sendSse(entry.res, 'room-kicked', { roomId, roomName: room.name, serverTime: now });
      }
    }
    enqueueUserNotification(targetUserId, {
      type: 'info',
      title: `🚪 [${room.name}] 안내`,
      body: '방장에 의해 스터디방에서 내보내졌습니다.',
      roomId: null,
      fromName: myName,
    });
    broadcastRoomClients(roomId, 'room-snapshot', { room: getRoomDetail(room, null), serverTime: now });
    broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
    sendJson(res, 200, { ok: true, targetUserId });
    return;
  }

  if (type === 'transfer-host') {
    if (room.ownerId !== auth.user.id) {
      return void sendJson(res, 403, { error: '방장만 권한을 위임할 수 있습니다.' });
    }
    const targetUserId = String(body.targetUserId || '').trim();
    const targetUser = db.users[targetUserId];
    if (!targetUserId || targetUserId === room.ownerId || !(room.memberIds || []).includes(targetUserId) || !targetUser || targetUser.isGuest) {
      return void sendJson(res, 400, { error: '방장을 위임할 수 있는 정식 회원이 아닙니다.' });
    }
    room.ownerId = targetUserId;
    const targetName = targetUser.state?.profile?.name || targetUser.username;
    const chatMsg = {
      id: `hst-${now}-${Math.random().toString(36).slice(2, 6)}`,
      roomId,
      kind: 'system',
      fromId: auth.user.id,
      fromName: myName,
      text: `👑 방장이 ${targetName}님으로 변경되었습니다.`,
      createdAt: now,
    };
    pushRoomChat(chatMsg);
    scheduleSaveDb();
    enqueueUserNotification(targetUserId, {
      type: 'info',
      title: `👑 [${room.name}] 방장 위임`,
      body: `${myName}님이 방장 권한을 회원님께 넘겼습니다.`,
      roomId,
      fromName: myName,
    });
    broadcastRoomClients(roomId, 'room-snapshot', { room: getRoomDetail(room, null), serverTime: now });
    broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
    sendJson(res, 200, { ok: true, ownerId: targetUserId });
    return;
  }

  sendJson(res, 400, { error: '지원하지 않는 요청입니다.' });
}

async function handleGlobalCheer(req, res) {
  const auth = getAuthUser(req);
  if (!auth) {
    sendJson(res, 401, { error: '로그인이 필요합니다.' });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const now = Date.now();
  const payload = {
    id: `gchr-${now}-${Math.random().toString(36).slice(2, 6)}`,
    fromId: auth.user.id,
    fromName: auth.user.state?.profile?.name || auth.user.username,
    toId: body.toId ? String(body.toId) : null,
    toName: body.toName ? String(body.toName).slice(0, 24) : null,
    emoji: String(body.emoji || '🔥').slice(0, 8),
    createdAt: now,
  };
  ensureUserTrackingFields(auth.user);
  auth.user.metrics.cheerCount = (auth.user.metrics.cheerCount || 0) + 1;
  auth.user.metrics.lastActiveAt = now;
  recordActivity({
    type: 'cheer',
    user: auth.user,
    detail: `전체 보드 응원 (${payload.emoji}${payload.toName ? ` → ${payload.toName}` : ''})`,
    meta: { toName: payload.toName },
  });
  broadcastAllClients('global-cheer', payload);
  if (payload.toId && payload.toId !== auth.user.id) {
    enqueueUserNotification(payload.toId, {
      type: 'cheer',
      title: `${payload.emoji} ${payload.fromName}님의 응원`,
      body: `${payload.fromName}님이 오늘도 열공을 응원했어요!`,
      fromName: payload.fromName,
    });
  }
  sendJson(res, 200, { ok: true, cheer: payload });
}

function handleEvents(req, res, searchParams) {
  const auth = getAuthUser(req, searchParams);
  if (!auth) {
    sendJson(res, 401, { error: '인증 토큰이 유효하지 않습니다.' });
    return;
  }

  const user = auth.user;
  const roomIdParam = searchParams.get('roomId');
  const roomId = roomIdParam ? sanitizeRoomId(roomIdParam) : null;
  const clientId = searchParams.get('clientId') ? String(searchParams.get('clientId')).slice(0, 64) : null;

  if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'Content-Encoding': 'identity',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write(': connected\nretry: 1200\n\n');

  if (!activeClients.has(user.id)) {
    activeClients.set(user.id, new Set());
  }
  const clientEntry = { res, userId: user.id, roomId, clientId };
  activeClients.get(user.id).add(clientEntry);

  const now = Date.now();
  if (!livePresence.has(user.id)) {
    const st = user.state || {};
    const subj = (st.subjects || []).find((s) => s.id === st.activeSubjectId) || (st.subjects || [])[0];
    const committed = (st.subjects || []).reduce((sum, s) => sum + (Number(s.seconds) || 0), 0);
    livePresence.set(user.id, {
      status: st.timer?.status === 'studying' ? 'studying' : st.timer?.status === 'break' ? 'break' : 'idle',
      subjectName: subj ? `${subj.emoji} ${subj.name}` : '자율 학습',
      subjectColor: subj?.color || '#ccff00',
      baseSeconds: committed + (Number(st.timer?.sessionBaseSeconds) || 0),
      startedAt: st.timer?.status === 'studying' ? st.timer.sessionStartedAt : null,
      updatedAt: now,
    });
  }

  sendSse(res, 'global-snapshot', {
    serverTime: now,
    users: getAllUsersLive(),
    rooms: getRoomListSummary(user.id),
    selfState: user.state,
    stateVersion: user.stateVersion || 1,
  });

  if (roomId && db.rooms[roomId] && (db.rooms[roomId].memberIds || []).includes(user.id)) {
    sendSse(res, 'room-snapshot', {
      room: getRoomDetail(db.rooms[roomId], user.id),
      serverTime: now,
    });
  }

  // 다른 접속자들에게 내 온라인 상태 전파 (게스트는 사용자 화면에서 숨김)
  if (!user.isGuest) {
    broadcastAllClients('user-update', { user: getUserPublicSummary(user), serverTime: now }, (e) => e.userId !== user.id);
  }
  broadcastAdminEvent('admin-presence', { userId: user.id, isOnline: true, status: livePresence.get(user.id)?.status || 'idle', serverTime: now });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    const set = activeClients.get(user.id);
    if (set) {
      set.delete(clientEntry);
      if (set.size === 0) {
        activeClients.delete(user.id);
        livePresence.delete(user.id);
        // 탭이 닫힌 경우에도 타이머가 돌고 있으면 공부 중 상태로 유지
        const closeNow = Date.now();
        const closeSummary = getUserPublicSummary(user);
        if (!user.isGuest) {
          broadcastAllClients('user-update', {
            user: closeSummary,
            serverTime: closeNow,
          });
        }
        broadcastAdminEvent('admin-presence', { userId: user.id, isOnline: closeSummary.isOnline, status: closeSummary.status, serverTime: closeNow });
      }
    }
  });
}

/* =========================================================
 * 유입 트래킹 & 관리자 라우트 핸들러
 * ========================================================= */
async function handleTrackVisit(req, res) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (_) {}

  const auth = getAuthUser(req);
  const track = extractRequestTracking(req, body);
  const now = Date.now();
  const visit = {
    id: `vis-${now}-${crypto.randomBytes(2).toString('hex')}`,
    userId: auth ? auth.user.id : null,
    username: auth ? auth.user.username : null,
    ...track.currentVisit,
    createdAt: now,
  };

  db.visits.push(visit);
  if (db.visits.length > MAX_VISITS) {
    db.visits.splice(0, db.visits.length - MAX_VISITS);
  }

  if (auth) {
    ensureUserTrackingFields(auth.user);
    if (!auth.user.acquisition || (!auth.user.acquisition.host && track.acquisition.host)) {
      auth.user.acquisition = track.acquisition;
    }
    auth.user.lastVisit = track.currentVisit;
    auth.user.metrics.lastActiveAt = now;
  }

  recordActivity({
    type: 'visit',
    user: auth ? auth.user : null,
    detail: `페이지 방문 (${visit.channel} · ${visit.accessType} · ${visit.device}/${visit.browser})`,
    meta: { channel: visit.channel, accessType: visit.accessType, host: visit.host, device: visit.device },
  });
  scheduleSaveDb();
  sendJson(res, 200, { ok: true, visitId: visit.id, channel: visit.channel });
}

async function handleAdminLogin(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  if (body.adminKey) {
    const supplied = String(body.adminKey || '').trim();
    if (supplied !== ADMIN_KEY) {
      sendJson(res, 401, { error: '관리자 키가 일치하지 않습니다.' });
      return;
    }
    const token = `adm-${generateToken()}`;
    adminTokens.add(token);
    sendJson(res, 200, { ok: true, token, adminName: '관리자 키 세션', mode: 'key' });
    return;
  }

  const username = sanitizeUsername(body.username);
  const password = String(body.password || '');
  const user = Object.values(db.users).find((u) => u.username === username);
  if (!user || user.isGuest || !verifyPassword(password, user.passwordHash)) {
    sendJson(res, 401, { error: '아이디 또는 비밀번호가 올바르지 않습니다.' });
    return;
  }
  if (!isAdminUser(user)) {
    sendJson(res, 403, { error: '관리자 권한이 없는 계정입니다.' });
    return;
  }

  const token = generateToken();
  db.tokens[token] = user.id;
  scheduleSaveDb();
  sendJson(res, 200, {
    ok: true,
    token,
    adminName: user.state?.profile?.name || user.username,
    mode: 'user',
  });
}

function handleAdminOverview(req, res) {
  const admin = getAdminAuth(req);
  if (!admin) {
    sendJson(res, 401, { error: '관리자 인증이 필요합니다.' });
    return;
  }
  const overview = buildAdminOverview();
  sendJson(res, 200, { ok: true, adminName: admin.adminName, mode: admin.mode, ...overview });
}

function handleAdminUserDetail(req, res, searchParams) {
  const admin = getAdminAuth(req, searchParams);
  if (!admin) {
    sendJson(res, 401, { error: '관리자 인증이 필요합니다.' });
    return;
  }
  const userId = String(searchParams.get('userId') || '').trim();
  const user = db.users[userId];
  if (!user) {
    sendJson(res, 404, { error: '사용자를 찾을 수 없습니다.' });
    return;
  }

  const now = Date.now();
  const oneDayAgo = now - 24 * 3600 * 1000;
  ensureUserTrackingFields(user);
  const summary = getUserPublicSummary(user);
  const userRooms = Object.values(db.rooms || {})
    .filter((r) => (r.memberIds || []).includes(user.id))
    .map((r) => ({ roomId: r.id, name: r.name, category: r.category, memberCount: (r.memberIds || []).length }));
  const userLogs = (db.activityLogs || []).filter((l) => l.userId === user.id);
  const recent24h = userLogs.filter((l) => l.createdAt >= oneDayAgo).length;
  const usage = evaluateUserUsage(user, userRooms, recent24h, now);
  const userVisits = (db.visits || [])
    .filter((v) => v.userId === user.id || (user.acquisition?.visitorId && v.visitorId === user.acquisition.visitorId))
    .slice(-20)
    .reverse();

  sendJson(res, 200, {
    ok: true,
    serverTime: now,
    user: {
      userId: user.id,
      username: user.username,
      name: summary.name,
      avatar: summary.avatar,
      category: summary.category,
      quote: summary.quote,
      isGuest: Boolean(user.isGuest),
      isAdmin: isAdminUser(user),
      createdAt: user.createdAt || now,
      updatedAt: user.updatedAt || now,
      isOnline: summary.isOnline,
      status: summary.status,
      dailyGoalSeconds: user.state?.dailyGoalSeconds || 21600,
      subjects: user.state?.subjects || [],
      todos: user.state?.todos || [],
      sessions: (user.state?.sessions || []).slice(0, 20),
      dailyHistory: user.state?.dailyHistory || {},
      rooms: userRooms,
      metrics: user.metrics,
      acquisition: user.acquisition,
      lastVisit: user.lastVisit || user.acquisition,
      usage,
      visits: userVisits,
      logs: userLogs.slice(-40).reverse(),
    },
  });
}

async function handleAdminDeleteRoom(req, res) {
  const admin = getAdminAuth(req);
  if (!admin) {
    sendJson(res, 401, { error: '관리자 인증이 필요합니다.' });
    return;
  }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }
  const roomId = sanitizeRoomId(body.roomId);
  const room = db.rooms[roomId];
  if (!room) {
    sendJson(res, 404, { error: '방을 찾을 수 없습니다.' });
    return;
  }
  delete db.rooms[roomId];
  const now = Date.now();
  recordActivity({
    type: 'room_delete',
    user: admin.user,
    detail: `[관리자] 스터디방 삭제 [${room.name}]`,
    meta: { roomId, roomName: room.name, byAdmin: true },
  });
  scheduleSaveDb();
  broadcastRoomClients(roomId, 'room-deleted', { roomId, serverTime: now });
  broadcastAllClients('room-list-update', { rooms: getRoomListSummary(), serverTime: now });
  sendJson(res, 200, { ok: true, roomId });
}

async function handleAdminResetPassword(req, res) {
  const admin = getAdminAuth(req);
  if (!admin) return void sendJson(res, 401, { error: '관리자 인증이 필요합니다.' });

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return void sendJson(res, 400, { error: err.message });
  }
  const userId = String(body.userId || '').trim();
  const newPassword = String(body.newPassword || '');
  const target = db.users[userId];
  if (!target) return void sendJson(res, 404, { error: '사용자를 찾을 수 없습니다.' });
  if (target.isGuest) return void sendJson(res, 400, { error: '게스트 계정은 비밀번호가 없습니다.' });
  if (newPassword.length < 4 || newPassword.length > 64) {
    return void sendJson(res, 400, { error: '임시 비밀번호는 4~64자여야 합니다.' });
  }

  target.passwordHash = hashPassword(newPassword);
  target.updatedAt = Date.now();
  for (const [tok, uid] of Object.entries(db.tokens || {})) {
    if (uid === target.id) delete db.tokens[tok];
  }
  recordActivity({
    type: 'profile',
    user: admin.user || target,
    detail: `[관리자] @${target.username} 비밀번호 재설정`,
    meta: { targetUserId: target.id, byAdmin: true },
  });
  scheduleSaveDb();
  sendJson(res, 200, { ok: true, userId: target.id, username: target.username });
}

function handleAdminEvents(req, res, searchParams) {
  const admin = getAdminAuth(req, searchParams);
  if (!admin) {
    sendJson(res, 401, { error: '관리자 인증이 만료되었습니다.' });
    return;
  }
  if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'Content-Encoding': 'identity',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write(': connected\nretry: 1200\n\n');

  const entry = { res };
  adminClients.add(entry);
  sendSse(res, 'admin-snapshot', { serverTime: Date.now() });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    adminClients.delete(entry);
  });
}

function serveStaticFile(req, res, pathname) {
  let safeRelative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (pathname === '/admin' || pathname === '/admin/') {
    safeRelative = 'admin.html';
  }
  const PUBLIC_FILES = new Set([
    'index.html', 'admin.html', 'admin.js', 'admin.css', 'app.js', 'styles.css',
    'manifest.json', 'sw.js', 'offline.html',
  ]);
  const normalizedRel = safeRelative.replace(/\\/g, '/');
  if (!PUBLIC_FILES.has(normalizedRel) && !/^icons\/[\w.-]+\.(png|svg|ico)$/.test(normalizedRel)) {
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const resolved = path.resolve(ROOT_DIR, safeRelative);

  if (!resolved.startsWith(ROOT_DIR + path.sep) && resolved !== path.join(ROOT_DIR, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const isCode = ext === '.html' || ext === '.js' || ext === '.css';
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': isCode ? 'no-store, no-cache, must-revalidate, max-age=0' : 'no-cache',
    };
    if (isCode) {
      headers.Pragma = 'no-cache';
      headers.Expires = '0';
    }
    if (normalizedRel === 'manifest.json') {
      // 설치 여부 감지(getInstalledRelatedApps)용: 현재 접속 주소 기준의 manifest URL을 동적으로 넣는다.
      try {
        const m = JSON.parse(data.toString('utf8'));
        const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        if (host) {
          m.related_applications = [{ platform: 'webapp', url: `${proto}://${host}/manifest.json` }];
        }
        headers['Content-Type'] = 'application/manifest+json; charset=utf-8';
        res.writeHead(200, headers);
        res.end(JSON.stringify(m));
        return;
      } catch (_) {}
    }
    res.writeHead(200, headers);
    res.end(data);
  });
}

function handleLogoutPage(req, res) {
  const html = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>로그아웃 — STUDYMATE</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Pretendard',sans-serif;text-align:center;padding:24px;}
    .box{max-width:340px;padding:28px;border-radius:16px;background:#111114;border:1px solid rgba(255,255,255,0.08);}
    h1{margin:0 0 8px;font-size:1.1rem;}
    p{margin:0 0 18px;font-size:0.86rem;color:#a1a1aa;line-height:1.5;}
    a{display:inline-block;padding:10px 18px;border-radius:10px;background:#ccff00;color:#09090b;font-weight:700;font-size:0.86rem;text-decoration:none;}
  </style>
</head>
<body>
  <div class="box">
    <h1>로그아웃 처리 중...</h1>
    <p>게스트·계정 세션을 안전하게 정리하고 로그인 화면으로 이동합니다.</p>
    <a href="/?logged_out=1">로그인 화면으로 이동</a>
  </div>
  <script>
    (function () {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        try {
          localStorage.removeItem('studymate_token_v4');
          sessionStorage.clear();
        } catch (_) {}
        window.location.replace('/?logged_out=1');
      }
      try {
        var tok = localStorage.getItem('studymate_token_v4');
        if (tok) {
          fetch('/api/auth/logout', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + tok },
            keepalive: true
          }).then(finish, finish);
          setTimeout(finish, 400);
          return;
        }
      } catch (_) {}
      setTimeout(finish, 120);
    })();
  </script>
</body>
</html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

function createAppServer() {
  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname, searchParams } = reqUrl;

    if (req.method === 'GET' && (pathname === '/logout' || pathname === '/logout/')) {
      return void handleLogoutPage(req, res);
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/health') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end();
        return;
      }
      const storage = tursoConfig
        ? tursoConnected
          ? 'turso+local'
          : 'turso-error+local'
        : sqliteDb
          ? 'sqlite'
          : 'json';
      const healthPayload = {
        ok: true,
        users: Object.keys(db.users).length,
        rooms: Object.keys(db.rooms).length,
        online: activeClients.size,
        serverTime: Date.now(),
        resetHourKst: STUDY_DAY_RESET_HOUR_KST,
        studyDateKey: getTodayKey(),
        storage,
        tursoSchema: tursoConfig ? 'normalized' : null,
        tursoLastSyncAt,
      };
      if (tursoLastError) healthPayload.tursoLastError = tursoLastError;
      sendJson(res, 200, healthPayload);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auth/register') return void handleRegister(req, res);
    if (req.method === 'POST' && pathname === '/api/auth/login') return void handleLogin(req, res);
    if (req.method === 'POST' && pathname === '/api/auth/guest') return void handleGuest(req, res);
    if (req.method === 'POST' && pathname === '/api/auth/upgrade-guest') return void handleUpgradeGuest(req, res);
    if (req.method === 'POST' && pathname === '/api/auth/change-password') return void handleChangePassword(req, res);
    if (req.method === 'POST' && pathname === '/api/auth/logout') return void handleLogout(req, res, searchParams);

    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const auth = getAuthUser(req, searchParams);
      if (!auth) return void sendJson(res, 401, { error: '인증이 만료되었습니다.' });
      return void sendJson(res, 200, { ok: true, user: sanitizeUserResponse(auth.user) });
    }

    if (req.method === 'GET' && pathname === '/api/me/sync') return void handleMeSync(req, res, searchParams);
    if (req.method === 'POST' && pathname === '/api/me/pwa') return void handlePwaInstalled(req, res);
    if (req.method === 'PUT' && pathname === '/api/me/state') return void handlePutState(req, res, searchParams);
    if (req.method === 'POST' && pathname === '/api/me/state') return void handlePutState(req, res, searchParams);

    if (req.method === 'GET' && pathname === '/api/users/live') {
      return void sendJson(res, 200, { ok: true, serverTime: Date.now(), users: getAllUsersLive() });
    }

    if (req.method === 'GET' && pathname === '/api/rooms') {
      const auth = getAuthUser(req, searchParams);
      const roomIdParam = searchParams.get('roomId');
      if (roomIdParam) {
        const room = db.rooms[sanitizeRoomId(roomIdParam)];
        if (!room) return void sendJson(res, 404, { error: '방을 찾을 수 없습니다.' });
        if (!auth || !(room.memberIds || []).includes(auth.user.id)) {
          return void sendJson(res, 403, { error: '참가 후 방 내부를 볼 수 있습니다.' });
        }
        return void sendJson(res, 200, { ok: true, room: getRoomDetail(room, auth.user.id) });
      }
      return void sendJson(res, 200, {
        ok: true,
        rooms: getRoomListSummary(auth ? auth.user.id : null),
        serverTime: Date.now(),
      });
    }

    if (req.method === 'POST' && pathname === '/api/rooms') return void handleCreateRoom(req, res);
    if (req.method === 'POST' && pathname === '/api/rooms/join') return void handleJoinRoom(req, res);
    if (req.method === 'POST' && pathname === '/api/rooms/leave') return void handleLeaveRoom(req, res);
    if (req.method === 'POST' && pathname === '/api/rooms/delete') return void handleDeleteRoom(req, res);
    if (req.method === 'POST' && pathname === '/api/rooms/action') return void handleRoomAction(req, res);
    if (req.method === 'POST' && pathname === '/api/cheer') return void handleGlobalCheer(req, res);

    if (req.method === 'GET' && pathname === '/api/notifications') return void handleGetNotifications(req, res);
    if (req.method === 'POST' && pathname === '/api/notifications/read') return void handleReadNotifications(req, res);
    if (req.method === 'GET' && pathname === '/api/push/vapid-key') return void handleGetVapidKey(req, res);
    if (req.method === 'POST' && pathname === '/api/push/subscribe') return void handlePushSubscribe(req, res);
    if (req.method === 'DELETE' && pathname === '/api/push/subscribe') return void handlePushUnsubscribe(req, res);
    if (req.method === 'GET' && pathname === '/api/push/pull') return void handlePushPull(req, res, searchParams);

    if (req.method === 'POST' && pathname === '/api/track/visit') return void handleTrackVisit(req, res);

    if (req.method === 'POST' && pathname === '/api/admin/login') return void handleAdminLogin(req, res);
    if (req.method === 'GET' && pathname === '/api/admin/overview') return void handleAdminOverview(req, res);
    if (req.method === 'GET' && pathname === '/api/admin/user') return void handleAdminUserDetail(req, res, searchParams);
    if (req.method === 'POST' && pathname === '/api/admin/rooms/delete') return void handleAdminDeleteRoom(req, res);
    if (req.method === 'POST' && pathname === '/api/admin/users/reset-password') return void handleAdminResetPassword(req, res);
    if (req.method === 'GET' && pathname === '/api/admin/events') {
      handleAdminEvents(req, res, searchParams);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      handleEvents(req, res, searchParams);
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStaticFile(req, res, pathname);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  });
}

function listenWithFallback(portsToTry) {
  const candidates = [...new Set(portsToTry)];
  let idx = 0;

  const tryNext = () => {
    const port = candidates[idx++];
    const server = createAppServer();

    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && idx < candidates.length) {
        console.warn(`Port ${port} is in use, trying ${candidates[idx]}...`);
        tryNext();
      } else {
        console.error('Failed to start server:', err);
        process.exit(1);
      }
    });

    server.listen(port, HOST, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      console.log(`StudyMate v4 server running at http://${HOST}:${actualPort}`);
      setInterval(() => {
        try { autoStopLongSessions(); } catch (e) { console.error('autoStopLongSessions failed:', e); }
      }, 30 * 1000).unref();
      try { autoStopLongSessions(); } catch (_) {}
    });

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      flushSaveDbSync();
      for (const set of activeClients.values()) {
        for (const entry of set) {
          if (!entry.res.writableEnded) entry.res.end();
        }
      }
      await Promise.race([flushTursoSync(), new Promise((r) => setTimeout(r, 4000))]);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.once('SIGTERM', () => { void shutdown(); });
    process.once('SIGINT', () => { void shutdown(); });
  };

  tryNext();
}

(async () => {
  await initAndLoadFromTurso();
  listenWithFallback(FALLBACK_PORTS);
})();
