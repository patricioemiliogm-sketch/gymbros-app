// =====================================================================
// GYM BROS · Servidor en Cloudflare Workers + base de datos D1
// - /api/*  → API de la app (login, socios, clases, check-in, rutinas)
// - /setup  → página para crear los administradores base
// - todo lo demás → la app web (carpeta dist/, servida por Cloudflare)
// =====================================================================

// ---------- Tipos mínimos de Cloudflare (sin dependencias) ----------
interface D1Result<T> { results: T[] }
interface D1Prepared {
  bind(...values: unknown[]): D1Prepared;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<unknown>;
}
interface D1Database {
  prepare(sql: string): D1Prepared;
  batch(statements: D1Prepared[]): Promise<unknown>;
}
interface Fetcher { fetch(req: Request): Promise<Response> }

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  JWT_SECRET: string;
  SETUP_KEY?: string;
}

type Role = 'admin' | 'member';
type Status = 'pending' | 'active' | 'inactive';
type UserRow = {
  id: string; email: string; password_hash: string; full_name: string; phone: string | null;
  role: Role; status: Status; plan: string; plan_until: string | null; created_at: string;
};

// ---------- Tablas (se crean solas la primera vez) ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    full_name TEXT NOT NULL DEFAULT '',
    phone TEXT,
    role TEXT NOT NULL DEFAULT 'member',
    status TEXT NOT NULL DEFAULT 'pending',
    plan TEXT NOT NULL DEFAULT 'Plan Bro',
    plan_until TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS classes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    duration_min INTEGER NOT NULL DEFAULT 45,
    room TEXT NOT NULL DEFAULT 'Sala 1',
    capacity INTEGER NOT NULL DEFAULT 20,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS classes_starts ON classes (starts_at)`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    class_id TEXT NOT NULL REFERENCES classes (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    UNIQUE (class_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS checkins (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    scanned_by TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS checkins_user ON checkins (user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS routines (
    user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'Rutina de hoy',
    exercises TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price_clp INTEGER NOT NULL DEFAULT 0,
    months INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    plan_id TEXT,
    plan_name TEXT NOT NULL,
    amount_clp INTEGER NOT NULL DEFAULT 0,
    months INTEGER NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS payments_date ON payments (created_at)`,
  `CREATE TABLE IF NOT EXISTS lifts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    exercise TEXT NOT NULL,
    weight_kg REAL NOT NULL,
    reps INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS lifts_user ON lifts (user_id, exercise, created_at)`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

let schemaReady = false;
async function ensureSchema(db: D1Database) {
  if (schemaReady) return;
  for (const sql of SCHEMA) await db.prepare(sql).run();
  // Columnas agregadas después (si ya existen, se ignora el error)
  try {
    await db.prepare('ALTER TABLE checkins ADD COLUMN method TEXT').run();
  } catch {}
  schemaReady = true;
}

// ---------- Utilidades ----------
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const enc = new TextEncoder();

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });

const b64 = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s);
};
const b64url = (buf: ArrayBuffer | Uint8Array) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const fromB64url = (s: string) => fromB64(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- Claves (PBKDF2, 100.000 iteraciones: el máximo de Workers) ----------
const ITER = 100000;

async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, key, 256);
  return `pbkdf2$${ITER}$${b64(salt)}$${b64(bits)}`;
}

async function checkPassword(password: string, stored: string) {
  const [kind, iter, saltB64, hashB64] = stored.split('$');
  if (kind !== 'pbkdf2') return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(saltB64), iterations: Number(iter) },
    key,
    256,
  );
  return safeEqual(b64(bits), hashB64);
}

// ---------- Sesiones (token firmado HS256) ----------
async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

async function makeToken(env: Env, userId: string) {
  const header = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = b64url(enc.encode(JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30 })));
  const sig = b64url(await hmac(env.JWT_SECRET, `${header}.${payload}`));
  return `${header}.${payload}.${sig}`;
}

async function readToken(env: Env, token: string): Promise<string | null> {
  const [header, payload, sig] = token.split('.');
  if (!header || !payload || !sig) return null;
  const expected = b64url(await hmac(env.JWT_SECRET, `${header}.${payload}`));
  if (!safeEqual(expected, sig)) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    if (typeof data.exp !== 'number' || data.exp < Date.now() / 1000) return null;
    return String(data.sub);
  } catch {
    return null;
  }
}

// ---------- QR de entrada (firmado, cambia cada 30 s) ----------
const QR_SLOT = 30;

async function qrSignature(env: Env, userId: string, slot: number) {
  return b64url(await hmac(env.JWT_SECRET, `qr|${userId}|${slot}`)).slice(0, 16);
}

async function makeQr(env: Env, userId: string) {
  const t = Math.floor(Date.now() / 1000);
  const slot = Math.floor(t / QR_SLOT) * QR_SLOT;
  return { code: `GB2.${userId}.${slot}.${await qrSignature(env, userId, slot)}`, expires_in: slot + QR_SLOT - t };
}

async function readQr(env: Env, code: string): Promise<{ userId: string } | { error: string }> {
  const parts = code.trim().split('.');
  if (parts.length !== 4 || parts[0] !== 'GB2') return { error: 'Código no válido' };
  const [, userId, slotS, sig] = parts;
  const slot = Number(slotS);
  if (!Number.isFinite(slot) || !safeEqual(await qrSignature(env, userId, slot), sig)) return { error: 'Código no válido' };
  if (Math.abs(Date.now() / 1000 - slot) > 90) return { error: 'Código vencido: pide al socio que lo actualice' };
  return { userId };
}

// ---------- Helpers de datos ----------
const publicUser = (u: UserRow) => {
  const { password_hash: _omit, ...rest } = u;
  return rest;
};

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, 'Datos inválidos');
  }
}

const cleanEmail = (e: unknown) => String(e ?? '').trim().toLowerCase();
const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

function addMonths(fromISODate: string | null, months: number) {
  const today = new Date();
  const base = fromISODate && new Date(fromISODate + 'T23:59:59Z') > today ? new Date(fromISODate + 'T12:00:00Z') : today;
  const d = new Date(base);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

async function createUser(
  env: Env,
  data: { email: string; password: string; full_name: string; role?: Role; status?: Status; plan_until?: string | null },
) {
  if (!validEmail(data.email)) throw new HttpError(400, 'Correo no válido');
  if (data.password.length < 6) throw new HttpError(400, 'La clave debe tener al menos 6 caracteres');
  const exists = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(data.email).first();
  if (exists) throw new HttpError(409, 'Ese correo ya tiene una cuenta');
  const id = uid();
  await env.DB.prepare(
    `INSERT INTO users (id, email, password_hash, full_name, role, status, plan_until, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, data.email, await hashPassword(data.password), data.full_name.trim(), data.role ?? 'member', data.status ?? 'pending', data.plan_until ?? null, now())
    .run();
  return (await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>())!;
}

async function currentUser(req: Request, env: Env) {
  const auth = req.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const id = token ? await readToken(env, token) : null;
  if (!id) throw new HttpError(401, 'Debes iniciar sesión');
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>();
  if (!user) throw new HttpError(401, 'Debes iniciar sesión');
  return user;
}

function requireAdmin(u: UserRow) {
  if (u.role !== 'admin') throw new HttpError(403, 'Solo un administrador puede hacer esto');
}

// Rango de "hoy", "esta semana", etc. según la zona horaria del celular
function localDayStart(offsetMin: number, daysAgo = 0) {
  const local = new Date(Date.now() - offsetMin * 60000);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() + offsetMin * 60000 - daysAgo * 86400000);
}
const localDayKey = (iso: string, offsetMin: number) => new Date(new Date(iso).getTime() - offsetMin * 60000).toISOString().slice(0, 10);

async function schedule(env: Env, userId: string, from: string, to: string) {
  const { results } = await env.DB.prepare(
    `SELECT c.*,
       (SELECT COUNT(*) FROM bookings b WHERE b.class_id = c.id) AS booked_count,
       EXISTS (SELECT 1 FROM bookings b WHERE b.class_id = c.id AND b.user_id = ?) AS is_booked
     FROM classes c WHERE c.starts_at >= ? AND c.starts_at < ? ORDER BY c.starts_at`,
  )
    .bind(userId, from, to)
    .all<Record<string, unknown>>();
  return results.map((r) => ({ ...r, is_booked: Boolean(r.is_booked), booked_count: Number(r.booked_count) }));
}

async function registerCheckin(env: Env, userId: string, by: string | null, method: 'qr' | 'manual') {
  const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
  if (!u) return { ok: false, reason: 'Socio no encontrado' };
  if (u.status !== 'active') return { ok: false, name: u.full_name, reason: 'Cuenta no activa' };
  if (u.plan_until && u.plan_until < new Date().toISOString().slice(0, 10)) {
    return { ok: false, name: u.full_name, reason: `Plan vencido el ${u.plan_until}` };
  }
  // Si ya entró hace menos de 70 minutos, sigue "dentro": no se cuenta dos veces
  const recent = await env.DB.prepare('SELECT created_at FROM checkins WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1')
    .bind(userId, new Date(Date.now() - STAY_MIN * 60000).toISOString())
    .first<{ created_at: string }>();
  if (recent) return { ok: true, already: true, since: recent.created_at, name: u.full_name, plan: u.plan, plan_until: u.plan_until };
  await env.DB.prepare('INSERT INTO checkins (id, user_id, scanned_by, created_at, method) VALUES (?, ?, ?, ?, ?)')
    .bind(uid(), userId, by, now(), method)
    .run();
  return { ok: true, name: u.full_name, plan: u.plan, plan_until: u.plan_until };
}

// Cada entrada cuenta como "dentro del gym" durante 70 minutos y después se libera sola.
// El registro de la entrada (con hora y minuto) queda guardado para siempre.
const STAY_MIN = 70;
async function occupancy(env: Env) {
  const since = new Date(Date.now() - STAY_MIN * 60000).toISOString();
  const row = await env.DB.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM checkins WHERE created_at >= ?').bind(since).first<{ n: number }>();
  const cap = await env.DB.prepare("SELECT value FROM settings WHERE key = 'capacity'").first<{ value: string }>();
  const capacity = cap ? Number(cap.value) || null : null;
  return { now: Number(row?.n ?? 0), capacity, window_min: STAY_MIN };
}

type PlanRow = { id: string; name: string; price_clp: number; months: number; active: number; created_at: string };
const publicPlan = (p: PlanRow) => ({ ...p, active: Boolean(p.active) });

// Activa o renueva un plan y deja registrada la venta
async function sellPlan(env: Env, target: UserRow, planId: string, adminId: string) {
  const plan = await env.DB.prepare('SELECT * FROM plans WHERE id = ?').bind(planId).first<PlanRow>();
  if (!plan) throw new HttpError(404, 'El plan no existe');
  const until = addMonths(target.plan_until, plan.months);
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET status = 'active', plan = ?, plan_until = ? WHERE id = ?").bind(plan.name, until, target.id),
    env.DB.prepare(
      'INSERT INTO payments (id, user_id, plan_id, plan_name, amount_clp, months, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(uid(), target.id, plan.id, plan.name, plan.price_clp, plan.months, adminId, now()),
  ]);
}

// ---------- Reporte de entradas ----------
type EntryRow = {
  created_at: string;
  user_id: string;
  full_name: string;
  email: string;
  phone: string | null;
  plan: string;
  plan_until: string | null;
  method: string | null;
  scanned_by_name: string | null;
};

const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const methodLabel = (m: string | null) => (m === 'qr' ? 'QR' : m === 'manual' ? 'Manual' : 'QR o manual');

// Rango de fechas locales "AAAA-MM-DD" (desde/hasta, ambos incluidos) → milisegundos UTC
function reportRange(url: URL, tz: number) {
  const today = localDayKey(now(), tz);
  const ok = (x: string | null) => (x && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : null);
  let from = ok(url.searchParams.get('from')) ?? today;
  let to = ok(url.searchParams.get('to')) ?? from;
  if (from > to) [from, to] = [to, from];
  const fromMs = new Date(from + 'T00:00:00Z').getTime() + tz * 60000;
  const toMs = new Date(to + 'T00:00:00Z').getTime() + tz * 60000 + 86400000;
  if (toMs - fromMs > 400 * 86400000) throw new HttpError(400, 'El rango máximo es de un año');
  const user = url.searchParams.get('user') || null; // filtrar por un alumno
  return { from, to, fromMs, toMs, user };
}

const slug = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);

async function entryRows(env: Env, fromMs: number, toMs: number, userId: string | null = null) {
  const stmt = env.DB.prepare(
    `SELECT c.created_at, c.user_id, c.method, u.full_name, u.email, u.phone, u.plan, u.plan_until, s.full_name AS scanned_by_name
     FROM checkins c JOIN users u ON u.id = c.user_id LEFT JOIN users s ON s.id = c.scanned_by
     WHERE c.created_at >= ? AND c.created_at < ?${userId ? ' AND c.user_id = ?' : ''} ORDER BY c.created_at`,
  );
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const { results } = await (userId ? stmt.bind(from, to, userId) : stmt.bind(from, to)).all<EntryRow>();
  return results;
}

// Nombre del alumno filtrado (o null si el reporte es de todos)
async function reportWho(env: Env, userId: string | null) {
  if (!userId) return null;
  const u = await env.DB.prepare('SELECT full_name, email FROM users WHERE id = ?').bind(userId).first<{ full_name: string; email: string }>();
  if (!u) throw new HttpError(404, 'Alumno no encontrado');
  return u.full_name || u.email;
}

// ---------- Excel (.xlsx) sin librerías: un ZIP con archivos XML ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStore(files: { name: string; data: Uint8Array }[]) {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // nombres en UTF-8
    lv.setUint16(12, 0x21, true); // fecha 1980-01-01
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    parts.push(local, f.data);
    const cen = new Uint8Array(46 + name.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cen.set(name, 46);
    central.push(cen);
    offset += local.length + size;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((a, p) => a + p.length, 0));
  let pos = 0;
  for (const p of all) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

// ---------- Estilos del Excel (índices de cellXfs) ----------
const X = {
  normal: 0,
  header: 1, // encabezado naranjo
  date: 2,
  time: 3,
  bold: 4,
  title: 5, // banda negra con título blanco
  subtitle: 6,
  kpiLabel: 7,
  kpiValue: 8,
  text: 9, // texto con borde
  int: 10,
  pct: 11,
  section: 12,
  kpiDec: 13,
  kpiPct: 14,
  dec: 15,
};

type XCell = string | number | null | { v: string | number; s: number };

const xmlEsc = (x: string) =>
  x.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const colName = (i: number) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

type SheetDef = {
  name: string;
  rows: XCell[][]; // todas las filas (incluido el encabezado)
  widths: number[];
  headerRow?: number; // fila (1 = primera) con estilo de encabezado y filtro
  freezeRows?: number;
  merges?: string[];
  dataBars?: string[];
  heights?: Record<number, number>;
  charts?: Chart[];
  startRow?: number; // para tablas que no empiezan en la fila 1
};

type Chart = {
  title: string;
  cat: { ref: string; values: (string | number)[]; dateFormat?: string };
  val: { ref: string; values: number[] };
  anchor: { col: number; row: number; toCol: number; toRow: number };
};

function sheetXml(sh: SheetDef, drawingRid: string | null) {
  const cellXml = (cell: XCell, ref: string, isHeader: boolean) => {
    if (cell === null || cell === '') return '';
    if (isHeader) return `<c r="${ref}" t="inlineStr" s="${X.header}"><is><t xml:space="preserve">${xmlEsc(String(typeof cell === 'object' ? cell.v : cell))}</t></is></c>`;
    if (typeof cell === 'number') return `<c r="${ref}" s="${X.int}"><v>${cell}</v></c>`;
    if (typeof cell === 'string') return `<c r="${ref}" t="inlineStr" s="${X.text}"><is><t xml:space="preserve">${xmlEsc(cell)}</t></is></c>`;
    if (typeof cell.v === 'number') return `<c r="${ref}" s="${cell.s}"><v>${cell.v}</v></c>`;
    return `<c r="${ref}" t="inlineStr" s="${cell.s}"><is><t xml:space="preserve">${xmlEsc(cell.v)}</t></is></c>`;
  };
  const body = sh.rows
    .map((row, i) => {
      const r = i + 1;
      const ht = sh.heights?.[r] ? ` ht="${sh.heights[r]}" customHeight="1"` : '';
      return `<row r="${r}"${ht}>${row.map((c, j) => cellXml(c, `${colName(j)}${r}`, r === sh.headerRow)).join('')}</row>`;
    })
    .join('');
  const cols = sh.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const pane = sh.freezeRows
    ? `<pane ySplit="${sh.freezeRows}" topLeftCell="A${sh.freezeRows + 1}" activePane="bottomLeft" state="frozen"/>`
    : '';
  const filter = sh.headerRow
    ? `<autoFilter ref="A${sh.headerRow}:${colName(sh.rows[sh.headerRow - 1].length - 1)}${Math.max(sh.rows.length, sh.headerRow)}"/>`
    : '';
  const merges = sh.merges?.length ? `<mergeCells count="${sh.merges.length}">${sh.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '';
  const bars = (sh.dataBars ?? [])
    .map(
      (ref, i) =>
        `<conditionalFormatting sqref="${ref}"><cfRule type="dataBar" priority="${i + 1}"><dataBar><cfvo type="min"/><cfvo type="max"/><color rgb="FFFF6A0C"/></dataBar></cfRule></conditionalFormatting>`,
    )
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheetViews><sheetView workbookViewId="0" showGridLines="${sh.headerRow ? 1 : 0}">${pane}</sheetView></sheetViews>` +
    `<cols>${cols}</cols><sheetData>${body}</sheetData>${filter}${merges}${bars}` +
    '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
    '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    (drawingRid ? `<drawing r:id="${drawingRid}"/>` : '') +
    '</worksheet>'
  );
}

function chartXml(ch: Chart) {
  const n = ch.cat.values.length;
  const catCache = ch.cat.dateFormat
    ? `<c:numRef><c:f>${xmlEsc(ch.cat.ref)}</c:f><c:numCache><c:formatCode>${ch.cat.dateFormat}</c:formatCode><c:ptCount val="${n}"/>${ch.cat.values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef>`
    : `<c:strRef><c:f>${xmlEsc(ch.cat.ref)}</c:f><c:strCache><c:ptCount val="${n}"/>${ch.cat.values.map((v, i) => `<c:pt idx="${i}"><c:v>${xmlEsc(String(v))}</c:v></c:pt>`).join('')}</c:strCache></c:strRef>`;
  const valCache = `<c:numRef><c:f>${xmlEsc(ch.val.ref)}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${n}"/>${ch.val.values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef>`;
  const txt = (size: number, bold: boolean, color: string) =>
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="es-CL"/></a:p></c:txPr>`;
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<c:roundedCorners val="0"/><c:chart>' +
    `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1300" b="1"/></a:pPr><a:r><a:rPr lang="es-CL" sz="1300" b="1"><a:solidFill><a:srgbClr val="1F1F1F"/></a:solidFill></a:rPr><a:t>${xmlEsc(ch.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>` +
    '<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>' +
    '<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>' +
    '<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>Entradas</c:v></c:tx>' +
    '<c:spPr><a:solidFill><a:srgbClr val="FF6A0C"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/>' +
    `<c:dLbls><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txt(900, false, '595959')}<c:showLegendKey val="0"/><c:showVal val="${n <= 24 ? 1 : 0}"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>` +
    `<c:cat>${catCache}</c:cat><c:val>${valCache}</c:val></c:ser>` +
    '<c:gapWidth val="55"/><c:axId val="111"/><c:axId val="222"/></c:barChart>' +
    `<c:catAx><c:axId val="111"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="${ch.cat.dateFormat ?? 'General'}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="BFBFBF"/></a:solidFill></a:ln></c:spPr>${txt(900, false, '595959')}<c:crossAx val="222"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>` +
    `<c:valAx><c:axId val="222"/><c:scaling><c:orientation val="minMax"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E5E5E5"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${txt(900, false, '595959')}<c:crossAx val="111"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>` +
    '<c:spPr><a:noFill/></c:spPr></c:plotArea><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>' +
    '<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="E0E0E0"/></a:solidFill></a:ln></c:spPr>' +
    '</c:chartSpace>'
  );
}

function drawingXml(charts: Chart[], firstRid: number) {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    charts
      .map(
        (ch, i) =>
          '<xdr:twoCellAnchor editAs="oneCell">' +
          `<xdr:from><xdr:col>${ch.anchor.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.anchor.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
          `<xdr:to><xdr:col>${ch.anchor.toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.anchor.toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
          `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Gráfico ${i + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
          '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
          `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId${firstRid + i}"/></a:graphicData></a:graphic>` +
          '</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>',
      )
      .join('') +
    '</xdr:wsDr>'
  );
}

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="5"><numFmt numFmtId="164" formatCode="dd-mm-yyyy"/><numFmt numFmtId="165" formatCode="hh:mm"/>' +
  '<numFmt numFmtId="166" formatCode="0.0"/><numFmt numFmtId="167" formatCode="0%"/><numFmt numFmtId="168" formatCode="#,##0"/></numFmts>' +
  '<fonts count="7">' +
  '<font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="18"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
  '<font><i/><sz val="10"/><color rgb="FF7F7F7F"/><name val="Calibri"/></font>' +
  '<font><sz val="9"/><color rgb="FF7F7F7F"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="20"/><color rgb="FFC24E05"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="12"/><color rgb="FFC24E05"/><name val="Calibri"/></font>' +
  '</fonts>' +
  '<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFFF6A0C"/><bgColor indexed="64"/></patternFill></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FF0B0B0B"/><bgColor indexed="64"/></patternFill></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF6F3F0"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
  '<border><left style="thin"><color rgb="FFDDDDDD"/></left><right style="thin"><color rgb="FFDDDDDD"/></right><top style="thin"><color rgb="FFDDDDDD"/></top><bottom style="thin"><color rgb="FFDDDDDD"/></bottom><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="16">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment vertical="center"/></xf>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"><alignment vertical="center" indent="1"/></xf>' +
  '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"><alignment indent="1"/></xf>' +
  '<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment wrapText="1" vertical="top" indent="1"/></xf>' +
  '<xf numFmtId="0" fontId="5" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="left" vertical="center" indent="1"/></xf>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>' +
  '<xf numFmtId="168" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
  '<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
  '<xf numFmtId="0" fontId="6" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="166" fontId="5" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="left" vertical="center" indent="1"/></xf>' +
  '<xf numFmtId="167" fontId="5" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="left" vertical="center" indent="1"/></xf>' +
  '<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
  '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function buildXlsx(sheets: SheetDef[]) {
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkgRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const files: { name: string; data: string }[] = [];
  const overrides: string[] = [];
  let chartNo = 0;
  let drawingNo = 0;

  sheets.forEach((sh, i) => {
    let drawingRid: string | null = null;
    if (sh.charts?.length) {
      drawingNo++;
      drawingRid = 'rId1';
      files.push({
        name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkgRel}"><Relationship Id="rId1" Type="${rel}/drawing" Target="../drawings/drawing${drawingNo}.xml"/></Relationships>`,
      });
      const rels: string[] = [];
      sh.charts.forEach((ch, k) => {
        chartNo++;
        files.push({ name: `xl/charts/chart${chartNo}.xml`, data: chartXml(ch) });
        overrides.push(`<Override PartName="/xl/charts/chart${chartNo}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
        rels.push(`<Relationship Id="rId${k + 1}" Type="${rel}/chart" Target="../charts/chart${chartNo}.xml"/>`);
      });
      files.push({ name: `xl/drawings/drawing${drawingNo}.xml`, data: drawingXml(sh.charts, 1) });
      files.push({
        name: `xl/drawings/_rels/drawing${drawingNo}.xml.rels`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkgRel}">${rels.join('')}</Relationships>`,
      });
      overrides.push(`<Override PartName="/xl/drawings/drawing${drawingNo}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
    }
    files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(sh, drawingRid) });
    overrides.push(`<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
  });

  const defined = sheets
    .map((sh, i) =>
      sh.headerRow
        ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xmlEsc(sh.name)}'!$A$${sh.headerRow}:$${colName(sh.rows[sh.headerRow - 1].length - 1)}$${Math.max(sh.rows.length, sh.headerRow)}</definedName>`
        : '',
    )
    .join('');

  files.unshift(
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        overrides.join('') +
        '</Types>',
    },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkgRel}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    {
      name: 'xl/workbook.xml',
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${ns}" xmlns:r="${rel}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>` +
        sheets.map((sh, i) => `<sheet name="${xmlEsc(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
        `</sheets>${defined ? `<definedNames>${defined}</definedNames>` : ''}</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${pkgRel}">` +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        `<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    },
    { name: 'xl/styles.xml', data: STYLES_XML },
  );
  return zipStore(files.map((f) => ({ name: f.name, data: enc.encode(f.data) })));
}

// ---------- El reporte: Resumen (tablero con gráficos), Entradas, Por persona y Por día ----------
function reportXlsx(rows: EntryRow[], tz: number, range: { from: string; to: string; who?: string | null }) {
  const local = (iso: string) => new Date(iso).getTime() - tz * 60000;
  const serial = (ms: number) => ms / 86400000 + 25569; // fecha de Excel
  const dayNo = (ms: number) => Math.floor(serial(ms));
  const dateCell = (ms: number) => ({ v: dayNo(ms), s: X.date });
  const timeCell = (ms: number) => ({ v: Math.round((serial(ms) - dayNo(ms)) * 1440) / 1440, s: X.time });
  const ddmm = (ms: number) => new Date(ms).toISOString().slice(5, 10).split('-').reverse().join('-');
  const ddmmyyyy = (key: string) => key.split('-').reverse().join('-');
  const short = (wd: number) => WEEKDAYS[wd].slice(0, 3);
  const hourLbl = (h: number) => `${String(h).padStart(2, '0')}:00`;
  const total = rows.length;

  // Días del período (todos, aunque tengan 0 entradas)
  const dayKeys: string[] = [];
  for (let t = new Date(range.from + 'T00:00:00Z').getTime(); t <= new Date(range.to + 'T00:00:00Z').getTime(); t += 86400000) {
    dayKeys.push(new Date(t).toISOString().slice(0, 10));
  }
  const days = new Map(dayKeys.map((k) => [k, { n: 0, users: new Set<string>(), hours: Array(24).fill(0) as number[] }]));
  const hours = Array(24).fill(0) as number[];
  const weekday = Array(7).fill(0) as number[];
  const people = new Map<string, { r: EntryRow; n: number; days: Set<string>; first: number; last: number }>();
  let byQr = 0;

  const entries: XCell[][] = rows.map((r) => {
    const ms = local(r.created_at);
    const key = new Date(ms).toISOString().slice(0, 10);
    const h = new Date(ms).getUTCHours();
    const d = days.get(key);
    if (d) {
      d.n++;
      d.users.add(r.user_id);
      d.hours[h]++;
    }
    hours[h]++;
    weekday[new Date(ms).getUTCDay()]++;
    if (r.method === 'qr') byQr++;
    const p = people.get(r.user_id);
    if (p) {
      p.n++;
      p.days.add(key);
      p.last = ms;
    } else people.set(r.user_id, { r, n: 1, days: new Set([key]), first: ms, last: ms });
    return [
      dateCell(ms),
      timeCell(ms),
      WEEKDAYS[new Date(ms).getUTCDay()],
      r.full_name,
      r.email,
      r.phone ?? '',
      r.plan,
      methodLabel(r.method),
      r.scanned_by_name ?? '',
    ];
  });

  // Hoja "Por día"
  const dayRows = dayKeys.map((k) => {
    const d = days.get(k)!;
    const ms = new Date(k + 'T00:00:00Z').getTime();
    const peak = d.hours.reduce((b, n, h) => (n > d.hours[b] ? h : b), 0);
    return { k, ms, n: d.n, u: d.users.size, peak: d.n ? hourLbl(peak) : '—' };
  });

  // Indicadores
  const unique = people.size;
  const avg = dayKeys.length ? total / dayKeys.length : 0;
  const best = dayRows.reduce((b, d) => (d.n > b.n ? d : b), dayRows[0] ?? { k: range.from, ms: 0, n: 0, u: 0, peak: '—' });
  const peakHour = hours.reduce((b, n, h) => (n > hours[b] ? h : b), 0);
  const weekdayCount = Array(7).fill(0) as number[]; // cuántos lunes, martes… tiene el período
  dayKeys.forEach((k) => weekdayCount[new Date(k + 'T00:00:00Z').getUTCDay()]++);

  // Horas a mostrar: 05:00–23:00, ampliado si hubo entradas fuera de ese rango
  let h0 = 5;
  let h1 = 23;
  hours.forEach((n, h) => {
    if (n) {
      h0 = Math.min(h0, h);
      h1 = Math.max(h1, h);
    }
  });
  const hourList = Array.from({ length: h1 - h0 + 1 }, (_, i) => h0 + i);
  const weekOrder = [1, 2, 3, 4, 5, 6, 0]; // lunes a domingo
  const top = [...people.values()].sort((a, b) => b.n - a.n || a.r.full_name.localeCompare(b.r.full_name)).slice(0, 10);

  // ----- Hoja Resumen -----
  const S = (v: string | number, s: number) => ({ v, s });
  const now0 = Date.now() - tz * 60000;
  const R: XCell[][] = [];
  const set = (r: number, c: number, v: XCell) => {
    while (R.length < r) R.push([]);
    const row = R[r - 1];
    while (row.length < c) row.push(null);
    row[c - 1] = v;
  };
  set(1, 1, S('GYM BROS · Reporte de entradas', X.title));
  for (let c = 2; c <= 6; c++) set(1, c, S('', X.title));
  set(
    2,
    1,
    S(
      `${range.who ? `Alumno: ${range.who} · ` : ''}Período: ${ddmmyyyy(range.from)} al ${ddmmyyyy(range.to)} (${dayKeys.length} ${dayKeys.length === 1 ? 'día' : 'días'}) · Generado el ${ddmmyyyy(new Date(now0).toISOString().slice(0, 10))} a las ${new Date(now0).toISOString().slice(11, 16)}`,
      X.subtitle,
    ),
  );
  const kpis: [string, XCell][] = [
    ['ENTRADAS', S(total, X.kpiValue)],
    ['PERSONAS DISTINTAS', S(unique, X.kpiValue)],
    ['PROMEDIO POR DÍA', S(Math.round(avg * 10) / 10, X.kpiDec)],
    ['DÍA CON MÁS ENTRADAS', S(best.n ? `${short(new Date(best.ms).getUTCDay())} ${ddmm(best.ms)} · ${best.n}` : '—', X.kpiValue)],
    ['HORA CON MÁS ENTRADAS', S(total ? hourLbl(peakHour) : '—', X.kpiValue)],
    ['ENTRADAS CON QR', S(total ? byQr / total : 0, X.kpiPct)],
  ];
  kpis.forEach(([label, value], i) => {
    set(4, i + 1, S(label, X.kpiLabel));
    set(5, i + 1, value);
  });

  set(7, 1, S('Por día de la semana', X.section));
  set(7, 5, S('Por hora del día', X.section));
  ['Día', 'Entradas', 'Promedio por día'].forEach((h, i) => set(8, i + 1, S(h, X.header)));
  ['Hora', 'Entradas', '% del total'].forEach((h, i) => set(8, i + 5, S(h, X.header)));
  weekOrder.forEach((wd, i) => {
    set(9 + i, 1, S(WEEKDAYS[wd][0].toUpperCase() + WEEKDAYS[wd].slice(1), X.text));
    set(9 + i, 2, S(weekday[wd], X.int));
    set(9 + i, 3, S(weekdayCount[wd] ? Math.round((weekday[wd] / weekdayCount[wd]) * 10) / 10 : 0, X.dec));
  });
  hourList.forEach((h, i) => {
    set(9 + i, 5, S(hourLbl(h), X.text));
    set(9 + i, 6, S(hours[h], X.int));
    set(9 + i, 7, S(total ? hours[h] / total : 0, X.pct));
  });
  const hourEnd = 8 + hourList.length;

  const topStart = Math.max(17, 0) + 1; // debajo de la tabla de días de la semana
  set(topStart, 1, S('Top 10 socios con más visitas', X.section));
  ['Nombre', 'Visitas', '% del total'].forEach((h, i) => set(topStart + 1, i + 1, S(h, X.header)));
  if (top.length === 0) set(topStart + 2, 1, S('Sin entradas en este período', X.text));
  top.forEach((p, i) => {
    set(topStart + 2 + i, 1, S(p.r.full_name || p.r.email, X.text));
    set(topStart + 2 + i, 2, S(p.n, X.int));
    set(topStart + 2 + i, 3, S(total ? p.n / total : 0, X.pct));
  });
  const topEnd = topStart + 1 + Math.max(top.length, 1);

  const chartCol = 8; // columna I (0 = A)
  const resumen: SheetDef = {
    name: 'Resumen',
    rows: R,
    widths: [24, 20, 20, 24, 22, 18, 13, 3],
    merges: ['A1:G1', 'A2:G2'],
    heights: { 1: 36, 2: 18, 4: 26, 5: 34 },
    dataBars: [`B9:B15`, `F9:F${hourEnd}`, ...(top.length ? [`B${topStart + 2}:B${topEnd}`] : [])],
    charts: [
      {
        title: 'Entradas por día',
        cat: { ref: `'Por día'!$A$2:$A$${dayRows.length + 1}`, values: dayRows.map((d) => dayNo(d.ms)), dateFormat: 'dd-mm' },
        val: { ref: `'Por día'!$C$2:$C$${dayRows.length + 1}`, values: dayRows.map((d) => d.n) },
        anchor: { col: chartCol, row: 3, toCol: chartCol + 10, toRow: 20 },
      },
      {
        title: 'Entradas por hora',
        cat: { ref: `'Resumen'!$E$9:$E$${hourEnd}`, values: hourList.map(hourLbl) },
        val: { ref: `'Resumen'!$F$9:$F$${hourEnd}`, values: hourList.map((h) => hours[h]) },
        anchor: { col: chartCol, row: 21, toCol: chartCol + 10, toRow: 38 },
      },
      {
        title: 'Entradas por día de la semana',
        cat: { ref: `'Resumen'!$A$9:$A$15`, values: weekOrder.map((wd) => WEEKDAYS[wd][0].toUpperCase() + WEEKDAYS[wd].slice(1)) },
        val: { ref: `'Resumen'!$B$9:$B$15`, values: weekOrder.map((wd) => weekday[wd]) },
        anchor: { col: chartCol, row: 39, toCol: chartCol + 10, toRow: 56 },
      },
    ],
  };

  // ----- Hojas de detalle -----
  const header = (cols: string[]) => cols as XCell[];
  const entradas: SheetDef = {
    name: 'Entradas',
    rows: [header(['Fecha', 'Hora', 'Día', 'Nombre', 'Correo', 'Teléfono', 'Plan', 'Tipo de entrada', 'Registrado por']), ...entries],
    widths: [12, 8, 12, 26, 30, 16, 16, 15, 22],
    headerRow: 1,
    freezeRows: 1,
    heights: { 1: 22 },
  };
  const personRows: XCell[][] = [...people.values()]
    .sort((a, b) => b.n - a.n || a.r.full_name.localeCompare(b.r.full_name))
    .map((p) => [
      p.r.full_name,
      p.r.email,
      p.r.phone ?? '',
      p.r.plan,
      p.r.plan_until ? dateCell(new Date(p.r.plan_until + 'T00:00:00Z').getTime()) : '',
      p.n,
      S(total ? p.n / total : 0, X.pct),
      p.days.size,
      dateCell(p.first),
      dateCell(p.last),
    ]);
  const porPersona: SheetDef = {
    name: 'Por persona',
    rows: [header(['Nombre', 'Correo', 'Teléfono', 'Plan', 'Vence', 'Visitas', '% del total', 'Días distintos', 'Primera visita', 'Última visita']), ...personRows],
    widths: [26, 30, 16, 16, 12, 9, 11, 13, 14, 14],
    headerRow: 1,
    freezeRows: 1,
    heights: { 1: 22 },
    dataBars: personRows.length ? [`F2:F${personRows.length + 1}`] : [],
  };
  const porDia: SheetDef = {
    name: 'Por día',
    rows: [
      header(['Fecha', 'Día', 'Entradas', 'Personas distintas', 'Hora con más entradas']),
      ...dayRows.map((d) => [dateCell(d.ms), WEEKDAYS[new Date(d.ms).getUTCDay()], d.n, d.u, d.peak] as XCell[]),
    ],
    widths: [12, 12, 10, 18, 22],
    headerRow: 1,
    freezeRows: 1,
    heights: { 1: 22 },
    dataBars: dayRows.length ? [`C2:C${dayRows.length + 1}`] : [],
  };

  return buildXlsx([resumen, entradas, porPersona, porDia]);
}

// ---------- PDF del reporte, sin librerías ----------
// Fuentes estándar Helvetica / Helvetica-Bold (anchos oficiales por carácter, 32–126)
const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const HELV_B = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
const CP1252: Record<string, number> = { '€': 0x80, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97 };

function pdfChar(ch: string) {
  const code = ch.charCodeAt(0);
  if (code >= 32 && code < 127) return code;
  if (CP1252[ch]) return CP1252[ch];
  if (code >= 0xa0 && code <= 0xff) return code; // á é í ó ú ñ ü ¿ ¡ ·
  return 63; // ?
}
function charWidth(ch: string, bold: boolean) {
  const t = bold ? HELV_B : HELV;
  const c = ch.charCodeAt(0);
  if (c >= 32 && c < 127) return t[c - 32];
  if (ch === '…' || ch === '—') return 1000;
  if (ch === '·') return 278;
  const base = ch.normalize('NFD')[0];
  const b = base.charCodeAt(0);
  return b >= 32 && b < 127 ? t[b - 32] : 556;
}
const textWidth = (s: string, size: number, bold: boolean) => ([...s].reduce((a, ch) => a + charWidth(ch, bold), 0) * size) / 1000;
function fit(s: string, size: number, bold: boolean, max: number) {
  if (textWidth(s, size, bold) <= max) return s;
  let out = s;
  while (out.length > 1 && textWidth(out + '…', size, bold) > max) out = out.slice(0, -1);
  return out.trimEnd() + '…';
}
const pdfStr = (s: string) =>
  '(' +
  [...s]
    .map((ch) => {
      const c = pdfChar(ch);
      if (c === 40 || c === 41 || c === 92) return '\\' + String.fromCharCode(c);
      return String.fromCharCode(c);
    })
    .join('') +
  ')';

type RGB = [number, number, number];
const ORANGE: RGB = [1, 0.416, 0.047]; // #FF6A0C
const BLACK: RGB = [0.043, 0.043, 0.043];
const GREY: RGB = [0.45, 0.45, 0.45];
const LIGHT: RGB = [0.965, 0.953, 0.94];
const LINE: RGB = [0.87, 0.87, 0.87];

class PdfPage {
  ops: string[] = [];
  rect(x: number, y: number, w: number, h: number, color: RGB) {
    this.ops.push(`${color.join(' ')} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }
  line(x1: number, y1: number, x2: number, y2: number, color: RGB, w = 0.6) {
    this.ops.push(`${color.join(' ')} RG ${w} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }
  text(x: number, y: number, s: string, o: { size?: number; bold?: boolean; color?: RGB; align?: 'left' | 'right' | 'center'; max?: number } = {}) {
    const size = o.size ?? 9;
    const bold = o.bold ?? false;
    const str = o.max ? fit(s, size, bold, o.max) : s;
    const w = textWidth(str, size, bold);
    const xx = o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x;
    this.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${(o.color ?? BLACK).join(' ')} rg ${xx.toFixed(2)} ${y.toFixed(2)} Td ${pdfStr(str)} Tj ET`);
  }
}

function buildPdf(pages: PdfPage[]) {
  const objs: string[] = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  const kids: string[] = [];
  pages.forEach((p, i) => {
    const pageId = 5 + i * 2;
    const contentId = pageId + 1;
    const stream = p.ops.join('\n');
    objs[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objs[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    kids.push(`${pageId} 0 R`);
  });
  objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = out.length;
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
  return bytes;
}

// Tablero en la página 1 y el cuadro persona · día · hora en las siguientes
function reportPdf(rows: EntryRow[], tz: number, range: { from: string; to: string; who?: string | null }) {
  const MAX_DETAIL = 3000;
  const local = (iso: string) => new Date(iso).getTime() - tz * 60000;
  const ddmmyyyy = (key: string) => key.split('-').reverse().join('-');
  const hourLbl = (h: number) => `${String(h).padStart(2, '0')}:00`;
  const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
  const total = rows.length;

  const dayKeys: string[] = [];
  for (let t = new Date(range.from + 'T00:00:00Z').getTime(); t <= new Date(range.to + 'T00:00:00Z').getTime(); t += 86400000) {
    dayKeys.push(new Date(t).toISOString().slice(0, 10));
  }
  const perDay = new Map(dayKeys.map((k) => [k, 0]));
  const hours = Array(24).fill(0) as number[];
  const weekday = Array(7).fill(0) as number[];
  const people = new Map<string, { name: string; n: number }>();
  let byQr = 0;
  rows.forEach((r) => {
    const ms = local(r.created_at);
    const d = new Date(ms);
    const key = d.toISOString().slice(0, 10);
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
    hours[d.getUTCHours()]++;
    weekday[d.getUTCDay()]++;
    if (r.method === 'qr') byQr++;
    const p = people.get(r.user_id) ?? { name: r.full_name || r.email, n: 0 };
    p.n++;
    people.set(r.user_id, p);
  });
  const bestDay = [...perDay.entries()].reduce((b, e) => (e[1] > b[1] ? e : b), [range.from, 0] as [string, number]);
  const peakHour = hours.reduce((b, n, h) => (n > hours[b] ? h : b), 0);
  let h0 = 5;
  let h1 = 23;
  hours.forEach((n, h) => {
    if (n) {
      h0 = Math.min(h0, h);
      h1 = Math.max(h1, h);
    }
  });
  const hourList = Array.from({ length: h1 - h0 + 1 }, (_, i) => h0 + i);
  const weekOrder = [1, 2, 3, 4, 5, 6, 0];
  const top = [...people.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, 10);
  const generated = new Date(Date.now() - tz * 60000).toISOString();
  const periodTxt = `${range.who ? `Alumno: ${range.who} · ` : ''}Período: ${ddmmyyyy(range.from)} al ${ddmmyyyy(range.to)} (${dayKeys.length} ${dayKeys.length === 1 ? 'día' : 'días'}) · Generado el ${ddmmyyyy(generated.slice(0, 10))} a las ${generated.slice(11, 16)}`;

  const pages: PdfPage[] = [];
  const L = 36;
  const R = 559;

  // ----- Página 1: tablero -----
  const p1 = new PdfPage();
  pages.push(p1);
  p1.rect(0, 762, 595, 80, BLACK);
  p1.rect(0, 758, 595, 4, ORANGE);
  p1.text(L, 806, 'GYM ', { size: 22, bold: true, color: [1, 1, 1] });
  p1.text(L + textWidth('GYM ', 22, true), 806, 'BROS', { size: 22, bold: true, color: ORANGE });
  p1.text(L + textWidth('GYM BROS ', 22, true), 806, '· Reporte de entradas', { size: 22, bold: true, color: [1, 1, 1] });
  p1.text(L, 782, periodTxt, { size: 9, color: [0.75, 0.75, 0.75] });

  const kpis: [string, string][] = [
    ['ENTRADAS', String(total)],
    ['PERSONAS DISTINTAS', String(people.size)],
    ['PROMEDIO POR DÍA', (dayKeys.length ? total / dayKeys.length : 0).toFixed(1).replace('.', ',')],
    ['DÍA CON MÁS ENTRADAS', bestDay[1] ? `${WEEKDAYS[new Date(bestDay[0] + 'T00:00:00Z').getUTCDay()].slice(0, 3)} ${ddmmyyyy(bestDay[0]).slice(0, 5)} · ${bestDay[1]}` : '—'],
    ['HORA CON MÁS ENTRADAS', total ? hourLbl(peakHour) : '—'],
    ['ENTRADAS CON QR', total ? `${Math.round((byQr / total) * 100)}%` : '—'],
  ];
  const bw = (R - L - 20) / 3;
  kpis.forEach(([label, value], i) => {
    const x = L + (i % 3) * (bw + 10);
    const y = i < 3 ? 686 : 626;
    p1.rect(x, y, bw, 54, LIGHT);
    p1.rect(x, y, 3, 54, ORANGE);
    p1.text(x + 12, y + 38, label, { size: 7.5, bold: true, color: GREY });
    p1.text(x + 12, y + 12, value, { size: 18, bold: true, color: ORANGE, max: bw - 20 });
  });

  // Gráfico de barras simple con eje y líneas guía
  const barChart = (title: string, labels: string[], values: number[], top: number, height: number) => {
    p1.text(L, top, title, { size: 11, bold: true });
    const base = top - 20 - height;
    const max = Math.max(1, ...values);
    const step = max <= 5 ? 1 : max <= 10 ? 2 : max <= 25 ? 5 : max <= 50 ? 10 : Math.ceil(max / 50) * 10;
    const scaleMax = Math.ceil(max / step) * step;
    const x0 = L + 22;
    for (let v = 0; v <= scaleMax; v += step) {
      const y = base + (v / scaleMax) * height;
      p1.line(x0, y, R, y, v === 0 ? [0.7, 0.7, 0.7] : LINE, v === 0 ? 0.8 : 0.4);
      p1.text(x0 - 5, y - 3, String(v), { size: 7, color: GREY, align: 'right' });
    }
    const slot = (R - x0) / values.length;
    const barW = Math.min(slot * 0.62, 34);
    values.forEach((v, i) => {
      const cx = x0 + slot * i + slot / 2;
      const h = (v / scaleMax) * height;
      if (v > 0) {
        p1.rect(cx - barW / 2, base, barW, h, ORANGE);
        p1.text(cx, base + h + 3, String(v), { size: 7, bold: true, color: [0.3, 0.3, 0.3], align: 'center' });
      }
      p1.text(cx, base - 11, labels[i], { size: 7, color: GREY, align: 'center' });
    });
  };
  barChart('Entradas por hora', hourList.map((h) => String(h).padStart(2, '0')), hourList.map((h) => hours[h]), 596, 120);
  barChart('Entradas por día de la semana', weekOrder.map((wd) => cap(WEEKDAYS[wd]).slice(0, 3)), weekOrder.map((wd) => weekday[wd]), 424, 95);

  // Top 10
  let y = 268;
  p1.text(L, y, 'Top 10 socios con más visitas', { size: 11, bold: true });
  y -= 22;
  p1.rect(L, y - 4, R - L, 16, ORANGE);
  p1.text(L + 6, y + 1, '#', { size: 8, bold: true });
  p1.text(L + 26, y + 1, 'Nombre', { size: 8, bold: true });
  p1.text(R - 120, y + 1, 'Visitas', { size: 8, bold: true, align: 'right' });
  p1.text(R - 6, y + 1, '% del total', { size: 8, bold: true, align: 'right' });
  if (top.length === 0) p1.text(L + 26, y - 15, 'Sin entradas en este período', { size: 9, color: GREY });
  top.forEach((p, i) => {
    y -= 16;
    if (i % 2 === 1) p1.rect(L, y - 4, R - L, 16, LIGHT);
    p1.text(L + 6, y + 1, String(i + 1), { size: 8.5, color: GREY });
    p1.text(L + 26, y + 1, p.name, { size: 8.5, max: R - L - 190 });
    p1.text(R - 120, y + 1, String(p.n), { size: 8.5, bold: true, align: 'right' });
    p1.text(R - 6, y + 1, `${total ? Math.round((p.n / total) * 100) : 0}%`, { size: 8.5, align: 'right' });
  });

  // ----- Páginas siguientes: cuadro persona · día · hora -----
  const cols = [
    { t: 'Fecha', x: L + 6, w: 58 },
    { t: 'Día', x: L + 66, w: 54 },
    { t: 'Hora', x: L + 122, w: 36 },
    { t: 'Persona', x: L + 160, w: 170 },
    { t: 'Entrada', x: L + 334, w: 48 },
    { t: 'Registrado por', x: L + 384, w: R - L - 390 },
  ];
  const detail = rows.slice(0, MAX_DETAIL);
  const perPage = 46;
  const detailPages = Math.max(1, Math.ceil(detail.length / perPage));
  for (let pg = 0; pg < detailPages; pg++) {
    const p = new PdfPage();
    pages.push(p);
    p.rect(0, 806, 595, 36, BLACK);
    p.rect(0, 803, 595, 3, ORANGE);
    p.text(L, 819, 'Detalle de entradas', { size: 13, bold: true, color: [1, 1, 1] });
    p.text(R, 819, `${range.who ? `${range.who} · ` : ''}${ddmmyyyy(range.from)} al ${ddmmyyyy(range.to)}`, { size: 9, color: [0.75, 0.75, 0.75], align: 'right', max: 300 });
    let yy = 774;
    p.rect(L, yy - 5, R - L, 17, ORANGE);
    cols.forEach((c) => p.text(c.x, yy, c.t, { size: 8, bold: true }));
    const slice = detail.slice(pg * perPage, (pg + 1) * perPage);
    if (slice.length === 0) p.text(L + 6, yy - 18, 'Sin entradas en este período', { size: 9, color: GREY });
    slice.forEach((r, i) => {
      yy -= 15;
      if (i % 2 === 1) p.rect(L, yy - 4.5, R - L, 15, LIGHT);
      const d = new Date(local(r.created_at));
      const iso = d.toISOString();
      const vals = [
        ddmmyyyy(iso.slice(0, 10)),
        cap(WEEKDAYS[d.getUTCDay()]),
        iso.slice(11, 16),
        r.full_name || r.email,
        methodLabel(r.method) === 'QR o manual' ? '—' : methodLabel(r.method),
        r.scanned_by_name ?? '',
      ];
      vals.forEach((v, k) => p.text(cols[k].x, yy, v, { size: 8.5, bold: k === 3, max: cols[k].w }));
    });
    p.line(L, yy - 6, R, yy - 6, LINE);
    if (pg === detailPages - 1 && rows.length > MAX_DETAIL) {
      p.text(L, yy - 20, `Se muestran las primeras ${MAX_DETAIL} de ${rows.length} entradas. El detalle completo está en el Excel.`, { size: 8, color: GREY });
    }
  }

  // Pie de página con número de página
  pages.forEach((p, i) => {
    p.line(L, 34, R, 34, LINE);
    p.text(L, 22, 'GYM BROS · Reporte de entradas', { size: 7.5, color: GREY });
    p.text(R, 22, `Página ${i + 1} de ${pages.length}`, { size: 7.5, color: GREY, align: 'right' });
  });
  return buildPdf(pages);
}

// ---------- API ----------
async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  const seg = path.split('/').slice(2); // ['auth','login'] ...
  const tz = Number(url.searchParams.get('tz') ?? '0') || 0;

  // --- Público ---
  if (m === 'POST' && path === '/api/auth/register') {
    const b = await body<{ full_name?: string; email?: string; password?: string }>(req);
    if (!String(b.full_name ?? '').trim()) throw new HttpError(400, 'Escribe tu nombre');
    const user = await createUser(env, { email: cleanEmail(b.email), password: String(b.password ?? ''), full_name: String(b.full_name) });
    return json({ token: await makeToken(env, user.id), user: publicUser(user) });
  }

  if (m === 'POST' && path === '/api/auth/login') {
    const b = await body<{ email?: string; password?: string }>(req);
    const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(cleanEmail(b.email)).first<UserRow>();
    if (!user || !(await checkPassword(String(b.password ?? ''), user.password_hash))) {
      throw new HttpError(401, 'Correo o clave incorrectos');
    }
    return json({ token: await makeToken(env, user.id), user: publicUser(user) });
  }

  if (m === 'GET' && path === '/api/health') return json({ ok: true });

  // --- Con sesión ---
  const me = await currentUser(req, env);

  if (path === '/api/me' && m === 'GET') return json(publicUser(me));

  if (path === '/api/me' && m === 'PATCH') {
    const b = await body<{ full_name?: string; phone?: string | null }>(req);
    await env.DB.prepare('UPDATE users SET full_name = ?, phone = ? WHERE id = ?')
      .bind(String(b.full_name ?? me.full_name).trim(), b.phone ? String(b.phone).trim() : null, me.id)
      .run();
    return json(publicUser((await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(me.id).first<UserRow>())!));
  }

  if (path === '/api/me/password' && m === 'POST') {
    const b = await body<{ current?: string; next?: string }>(req);
    if (!(await checkPassword(String(b.current ?? ''), me.password_hash))) throw new HttpError(400, 'La clave actual no es correcta');
    if (String(b.next ?? '').length < 6) throw new HttpError(400, 'La nueva clave debe tener al menos 6 caracteres');
    await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(String(b.next)), me.id).run();
    return json({ ok: true });
  }

  if (path === '/api/me/qr' && m === 'GET') {
    if (me.status !== 'active') throw new HttpError(403, 'Tu cuenta no está activa');
    return json(await makeQr(env, me.id));
  }

  if (path === '/api/me/stats' && m === 'GET') {
    const since = localDayStart(tz, 62).toISOString();
    const { results } = await env.DB.prepare('SELECT created_at FROM checkins WHERE user_id = ? AND created_at >= ?')
      .bind(me.id, since)
      .all<{ created_at: string }>();
    const days = new Set(results.map((r) => localDayKey(r.created_at, tz)));
    const todayKey = localDayKey(now(), tz);
    // semana lunes→domingo
    const todayLocal = new Date(todayKey + 'T00:00:00Z');
    const monday = new Date(todayLocal.getTime() - ((todayLocal.getUTCDay() + 6) % 7) * 86400000);
    const week = Array.from({ length: 7 }, (_, i) => days.has(new Date(monday.getTime() + i * 86400000).toISOString().slice(0, 10)));
    // racha
    let cursor = todayLocal.getTime();
    if (!days.has(todayKey)) cursor -= 86400000;
    let streak = 0;
    while (days.has(new Date(cursor).toISOString().slice(0, 10))) {
      streak++;
      cursor -= 86400000;
    }
    const monthPrefix = todayKey.slice(0, 7);
    const month = results.filter((r) => localDayKey(r.created_at, tz).startsWith(monthPrefix)).length;
    const upcoming = await env.DB.prepare(
      `SELECT c.* FROM bookings b JOIN classes c ON c.id = b.class_id
       WHERE b.user_id = ? AND c.starts_at >= ? ORDER BY c.starts_at`,
    )
      .bind(me.id, now())
      .all<Record<string, unknown>>();
    return json({ week, streak, month, booked: upcoming.results.length, next_class: upcoming.results[0] ?? null });
  }

  if (path === '/api/me/routine' && m === 'GET') {
    const r = await env.DB.prepare('SELECT title, exercises FROM routines WHERE user_id = ?').bind(me.id).first<{ title: string; exercises: string }>();
    return json(r ? { title: r.title, exercises: JSON.parse(r.exercises) } : null);
  }

  if (path === '/api/classes' && m === 'GET') {
    const from = url.searchParams.get('from') ?? now();
    const to = url.searchParams.get('to') ?? new Date(Date.now() + 7 * 86400000).toISOString();
    return json(await schedule(env, me.id, new Date(from).toISOString(), new Date(to).toISOString()));
  }

  // /api/classes/:id/book
  if (seg[0] === 'classes' && seg[2] === 'book' && seg.length === 3) {
    const classId = seg[1];
    if (m === 'DELETE') {
      await env.DB.prepare('DELETE FROM bookings WHERE class_id = ? AND user_id = ?').bind(classId, me.id).run();
      return json({ ok: true });
    }
    if (m === 'POST') {
      if (me.status !== 'active') throw new HttpError(403, 'Tu cuenta no está activa');
      const c = await env.DB.prepare('SELECT * FROM classes WHERE id = ?').bind(classId).first<{ capacity: number; starts_at: string }>();
      if (!c) throw new HttpError(404, 'La clase no existe');
      if (c.starts_at < now()) throw new HttpError(400, 'La clase ya empezó');
      const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM bookings WHERE class_id = ?').bind(classId).first<{ n: number }>();
      if (Number(count?.n ?? 0) >= c.capacity) throw new HttpError(409, 'No quedan cupos');
      await env.DB.prepare('INSERT OR IGNORE INTO bookings (id, class_id, user_id, created_at) VALUES (?, ?, ?, ?)').bind(uid(), classId, me.id, now()).run();
      return json({ ok: true });
    }
  }

  if (path === '/api/plans' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY months, price_clp').all<PlanRow>();
    return json(results.map(publicPlan));
  }

  if (path === '/api/occupancy' && m === 'GET') return json(await occupancy(env));

  // Último check-in del socio (la app lo consulta para mostrar la celebración)
  if (path === '/api/me/last-checkin' && m === 'GET') {
    const r = await env.DB.prepare('SELECT id, created_at FROM checkins WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(me.id)
      .first<{ id: string; created_at: string }>();
    return json(r ?? null);
  }

  // --- Registro de pesos y récords ---
  if (path === '/api/me/lifts' && m === 'POST') {
    const b = await body<{ exercise?: string; weight_kg?: number; reps?: number }>(req);
    let exercise = String(b.exercise ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const weight = Number(b.weight_kg);
    const reps = Math.round(Number(b.reps));
    if (!exercise) throw new HttpError(400, 'Escribe el ejercicio');
    if (!Number.isFinite(weight) || weight < 0 || weight > 1000) throw new HttpError(400, 'Peso no válido');
    if (!Number.isFinite(reps) || reps < 1 || reps > 200) throw new HttpError(400, 'Repeticiones no válidas');
    // Si ya existe con otras mayúsculas ("press banca" / "Press banca"), se usa el mismo nombre
    const same = await env.DB.prepare('SELECT exercise FROM lifts WHERE user_id = ? AND exercise = ? COLLATE NOCASE LIMIT 1')
      .bind(me.id, exercise)
      .first<{ exercise: string }>();
    if (same) exercise = same.exercise;
    const best = await env.DB.prepare('SELECT MAX(weight_kg) AS w FROM lifts WHERE user_id = ? AND exercise = ?')
      .bind(me.id, exercise)
      .first<{ w: number | null }>();
    const isPr = best?.w == null ? false : weight > Number(best.w);
    const id = uid();
    await env.DB.prepare('INSERT INTO lifts (id, user_id, exercise, weight_kg, reps, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, me.id, exercise, weight, reps, now())
      .run();
    return json({ id, is_pr: isPr, first: best?.w == null });
  }

  if (path === '/api/me/lifts' && m === 'GET') {
    const exercise = url.searchParams.get('exercise');
    if (exercise) {
      const { results } = await env.DB.prepare(
        'SELECT id, exercise, weight_kg, reps, created_at FROM lifts WHERE user_id = ? AND exercise = ? COLLATE NOCASE ORDER BY created_at DESC LIMIT 100',
      )
        .bind(me.id, exercise)
        .all();
      return json(results);
    }
    // Resumen por ejercicio: récord, último y cantidad
    const { results } = await env.DB.prepare(
      `SELECT l.exercise AS exercise, MAX(l.weight_kg) AS best_kg, COUNT(*) AS sets, MAX(l.created_at) AS last_at,
         (SELECT weight_kg FROM lifts x WHERE x.user_id = l.user_id AND x.exercise = l.exercise ORDER BY x.created_at DESC LIMIT 1) AS last_kg,
         (SELECT reps FROM lifts x WHERE x.user_id = l.user_id AND x.exercise = l.exercise ORDER BY x.created_at DESC LIMIT 1) AS last_reps
       FROM lifts l WHERE l.user_id = ? GROUP BY l.exercise ORDER BY last_at DESC`,
    )
      .bind(me.id)
      .all();
    return json(results);
  }

  if (seg[0] === 'me' && seg[1] === 'lifts' && seg[2] && m === 'DELETE') {
    await env.DB.prepare('DELETE FROM lifts WHERE id = ? AND user_id = ?').bind(seg[2], me.id).run();
    return json({ ok: true });
  }

  // --- Solo administradores ---
  if (seg[0] === 'admin') {
    requireAdmin(me);

    // Panel "Hoy"
    if (path === '/api/admin/today' && m === 'GET') {
      const dayStart = localDayStart(tz).toISOString();
      const todayKey = localDayKey(now(), tz);
      const monthStart = new Date(new Date(todayKey.slice(0, 7) + '-01T00:00:00Z').getTime() + tz * 60000).toISOString();
      const in7 = new Date(new Date(todayKey + 'T00:00:00Z').getTime() + 7 * 86400000).toISOString().slice(0, 10);
      const q = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).first<{ n: number }>();
      const [today, members, pending, newMonth, sales, expiring, recent, occ] = await Promise.all([
        q('SELECT COUNT(*) AS n FROM checkins WHERE created_at >= ?', dayStart),
        q("SELECT COUNT(*) AS n FROM users WHERE role = 'member' AND status = 'active'"),
        q("SELECT COUNT(*) AS n FROM users WHERE role = 'member' AND status = 'pending'"),
        q("SELECT COUNT(*) AS n FROM users WHERE role = 'member' AND created_at >= ?", monthStart),
        env.DB.prepare('SELECT COALESCE(SUM(amount_clp), 0) AS total, COUNT(*) AS n FROM payments WHERE created_at >= ?')
          .bind(monthStart)
          .first<{ total: number; n: number }>(),
        env.DB.prepare(
          `SELECT * FROM users WHERE role = 'member' AND status = 'active' AND plan_until IS NOT NULL AND plan_until <= ?
           ORDER BY plan_until LIMIT 50`,
        )
          .bind(in7)
          .all<UserRow>(),
        env.DB.prepare(
          `SELECT c.created_at, u.id AS user_id, u.full_name FROM checkins c JOIN users u ON u.id = c.user_id
           ORDER BY c.created_at DESC LIMIT 8`,
        ).all<{ created_at: string; user_id: string; full_name: string }>(),
        occupancy(env),
      ]);
      return json({
        checkins_today: Number(today?.n ?? 0),
        in_gym_now: occ.now,
        capacity: occ.capacity,
        active_members: Number(members?.n ?? 0),
        pending: Number(pending?.n ?? 0),
        new_this_month: Number(newMonth?.n ?? 0),
        sales_month_clp: Number(sales?.total ?? 0),
        sales_month_count: Number(sales?.n ?? 0),
        expiring: expiring.results.map(publicUser),
        recent: recent.results,
      });
    }

    // Afluencia: entradas por hora, gente dentro durante el día, últimos 30 días y promedio
    if (path === '/api/admin/traffic' && m === 'GET') {
      const DAY = 86400000;
      const todayKey = localDayKey(now(), tz);
      const asked = url.searchParams.get('date') ?? '';
      const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked <= todayKey ? asked : todayKey;
      const dayStart = new Date(date + 'T00:00:00Z').getTime() + tz * 60000; // medianoche local en UTC
      const isToday = date === todayKey;
      const iso = (ms: number) => new Date(ms).toISOString();

      // Entradas del día (más 70 min antes, para saber quién seguía dentro a medianoche)
      const { results: rows } = await env.DB.prepare(
        'SELECT user_id, created_at FROM checkins WHERE created_at >= ? AND created_at < ? ORDER BY created_at',
      )
        .bind(iso(dayStart - STAY_MIN * 60000), iso(dayStart + DAY))
        .all<{ user_id: string; created_at: string }>();
      const pts = rows.map((r) => ({ u: r.user_id, t: new Date(r.created_at).getTime() }));
      const inDay = pts.filter((p) => p.t >= dayStart);

      const hourly = Array(24).fill(0) as number[];
      inDay.forEach((p) => hourly[Math.min(23, Math.floor((p.t - dayStart) / 3600000))]++);

      // Gente dentro del gym cada 15 minutos
      const STEP = 15 * 60000;
      const end = isToday ? Math.min(Date.now(), dayStart + DAY) : dayStart + DAY - STEP;
      const timeline: { minute: number; n: number }[] = [];
      let maxOcc = { n: 0, minute: 0 };
      for (let t = dayStart; t <= end; t += STEP) {
        const inside = new Set(pts.filter((p) => p.t <= t && p.t > t - STAY_MIN * 60000).map((p) => p.u)).size;
        const minute = Math.round((t - dayStart) / 60000);
        timeline.push({ minute, n: inside });
        if (inside > maxOcc.n) maxOcc = { n: inside, minute };
      }

      // Últimos 30 días (terminando en la fecha elegida)
      const from30 = dayStart - 29 * DAY;
      const { results: r30 } = await env.DB.prepare('SELECT created_at FROM checkins WHERE created_at >= ? AND created_at < ?')
        .bind(iso(from30), iso(dayStart + DAY))
        .all<{ created_at: string }>();
      const perDay = new Map<string, number>();
      r30.forEach((r) => {
        const k = localDayKey(r.created_at, tz);
        perDay.set(k, (perDay.get(k) ?? 0) + 1);
      });
      const last30 = Array.from({ length: 30 }, (_, i) => {
        const k = new Date(new Date(date + 'T00:00:00Z').getTime() - (29 - i) * DAY).toISOString().slice(0, 10);
        return { date: k, entries: perDay.get(k) ?? 0 };
      });

      // Promedio por hora del mismo día de la semana (últimas 8 semanas con datos)
      const { results: r8 } = await env.DB.prepare('SELECT created_at FROM checkins WHERE created_at >= ? AND created_at < ?')
        .bind(iso(dayStart - 56 * DAY), iso(dayStart))
        .all<{ created_at: string }>();
      const sums = Array(24).fill(0) as number[];
      const weeks = new Set<string>();
      const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
      r8.forEach((r) => {
        const local = new Date(new Date(r.created_at).getTime() - tz * 60000);
        if (local.getUTCDay() !== weekday) return;
        weeks.add(local.toISOString().slice(0, 10));
        sums[local.getUTCHours()]++;
      });
      const avgHourly = weeks.size ? sums.map((x) => Math.round((x / weeks.size) * 10) / 10) : null;

      const peak = hourly.reduce((best, n, h) => (n > hourly[best] ? h : best), 0);
      const cap = await env.DB.prepare("SELECT value FROM settings WHERE key = 'capacity'").first<{ value: string }>();
      return json({
        date,
        today: todayKey,
        is_today: isToday,
        stay_min: STAY_MIN,
        capacity: cap ? Number(cap.value) || null : null,
        total_entries: inDay.length,
        unique_people: new Set(inDay.map((p) => p.u)).size,
        now_inside: isToday ? (await occupancy(env)).now : null,
        hourly,
        peak_hour: inDay.length ? peak : null,
        occupancy: timeline,
        max_occupancy: maxOcc,
        avg_hourly: avgHourly,
        weeks_in_avg: weeks.size,
        last30,
      });
    }

    // Reporte de entradas: vista previa en la app
    if (path === '/api/admin/checkins' && m === 'GET') {
      const range = reportRange(url, tz);
      const who = await reportWho(env, range.user);
      const rows = await entryRows(env, range.fromMs, range.toMs, range.user);
      return json({
        from: range.from,
        to: range.to,
        who,
        total: rows.length,
        unique_people: new Set(rows.map((r) => r.user_id)).size,
        rows: rows
          .slice(-300)
          .reverse()
          .map((r) => ({ created_at: r.created_at, full_name: r.full_name, email: r.email, method: r.method, scanned_by_name: r.scanned_by_name })),
      });
    }

    // Reporte de entradas: descarga en Excel o PDF (?format=pdf)
    if (path === '/api/admin/export' && m === 'GET') {
      const range = reportRange(url, tz);
      const who = await reportWho(env, range.user);
      const rows = await entryRows(env, range.fromMs, range.toMs, range.user);
      const pdf = url.searchParams.get('format') === 'pdf';
      const file = `GYMBROS-entradas-${who ? `${slug(who)}-` : ''}${range.from}${range.to !== range.from ? `-al-${range.to}` : ''}.${pdf ? 'pdf' : 'xlsx'}`;
      const meta = { from: range.from, to: range.to, who };
      return new Response(pdf ? reportPdf(rows, tz, meta) : reportXlsx(rows, tz, meta), {
        headers: {
          'Content-Type': pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${file}"`,
          'Access-Control-Expose-Headers': 'Content-Disposition',
          'Cache-Control': 'no-store',
          ...CORS,
        },
      });
    }

    // Ajustes del gym (aforo máximo)
    if (path === '/api/admin/settings' && m === 'PUT') {
      const b = await body<{ capacity?: number | null }>(req);
      const cap = Number(b.capacity);
      if (b.capacity == null || !cap) await env.DB.prepare("DELETE FROM settings WHERE key = 'capacity'").run();
      else
        await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('capacity', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .bind(String(Math.max(1, Math.round(cap))))
          .run();
      return json(await occupancy(env));
    }

    // Planes y precios
    if (path === '/api/admin/plans' && m === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM plans ORDER BY active DESC, months, price_clp').all<PlanRow>();
      return json(results.map(publicPlan));
    }
    if (path === '/api/admin/plans' && m === 'POST') {
      const b = await body<{ name?: string; price_clp?: number; months?: number }>(req);
      const name = String(b.name ?? '').trim();
      const price = Math.round(Number(b.price_clp));
      const months = Math.round(Number(b.months));
      if (!name) throw new HttpError(400, 'Escribe el nombre del plan');
      if (!Number.isFinite(price) || price < 0) throw new HttpError(400, 'Precio no válido');
      if (!Number.isFinite(months) || months < 1 || months > 36) throw new HttpError(400, 'Duración no válida (1 a 36 meses)');
      const id = uid();
      await env.DB.prepare('INSERT INTO plans (id, name, price_clp, months, active, created_at) VALUES (?, ?, ?, ?, 1, ?)')
        .bind(id, name, price, months, now())
        .run();
      return json({ id });
    }
    if (seg[1] === 'plans' && seg[2] && m === 'PATCH') {
      const plan = await env.DB.prepare('SELECT * FROM plans WHERE id = ?').bind(seg[2]).first<PlanRow>();
      if (!plan) throw new HttpError(404, 'El plan no existe');
      const b = await body<{ name?: string; price_clp?: number; months?: number; active?: boolean }>(req);
      await env.DB.prepare('UPDATE plans SET name = ?, price_clp = ?, months = ?, active = ? WHERE id = ?')
        .bind(
          b.name != null ? String(b.name).trim() || plan.name : plan.name,
          b.price_clp != null ? Math.max(0, Math.round(Number(b.price_clp)) || 0) : plan.price_clp,
          b.months != null ? Math.min(36, Math.max(1, Math.round(Number(b.months)) || 1)) : plan.months,
          b.active != null ? (b.active ? 1 : 0) : plan.active,
          plan.id,
        )
        .run();
      return json({ ok: true });
    }

    if (path === '/api/admin/users' && m === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM users ORDER BY created_at DESC').all<UserRow>();
      return json(results.map(publicUser));
    }

    if (path === '/api/admin/users' && m === 'POST') {
      const b = await body<{ full_name?: string; email?: string; password?: string; months?: number; role?: string; plan_id?: string }>(req);
      if (!String(b.full_name ?? '').trim()) throw new HttpError(400, 'Falta el nombre');
      const role: Role = b.role === 'admin' ? 'admin' : 'member';
      const months = Number(b.months ?? 0);
      const user = await createUser(env, {
        email: cleanEmail(b.email),
        password: String(b.password ?? ''),
        full_name: String(b.full_name),
        role,
        status: 'active',
        plan_until: role === 'member' && months > 0 && !b.plan_id ? addMonths(null, months) : null,
      });
      if (role === 'member' && b.plan_id) await sellPlan(env, user, b.plan_id, me.id);
      return json(publicUser((await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first<UserRow>())!));
    }

    if (path === '/api/admin/checkin' && m === 'POST') {
      const b = await body<{ code?: string }>(req);
      const q = await readQr(env, String(b.code ?? ''));
      if ('error' in q) return json({ ok: false, reason: q.error });
      return json(await registerCheckin(env, q.userId, me.id, 'qr'));
    }

    if (path === '/api/admin/classes' && m === 'POST') {
      const b = await body<{ name?: string; starts_at?: string; duration_min?: number; room?: string; capacity?: number }>(req);
      const start = new Date(String(b.starts_at ?? ''));
      if (!String(b.name ?? '').trim() || isNaN(start.getTime())) throw new HttpError(400, 'Falta el nombre o la fecha');
      const id = uid();
      await env.DB.prepare('INSERT INTO classes (id, name, starts_at, duration_min, room, capacity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(id, String(b.name).trim(), start.toISOString(), Number(b.duration_min) || 45, String(b.room ?? 'Sala 1').trim() || 'Sala 1', Number(b.capacity) || 20, now())
        .run();
      return json({ id });
    }

    if (seg[1] === 'classes' && seg.length === 3 && m === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM bookings WHERE class_id = ?').bind(seg[2]),
        env.DB.prepare('DELETE FROM classes WHERE id = ?').bind(seg[2]),
      ]);
      return json({ ok: true });
    }

    // /api/admin/users/:id[/...]
    if (seg[1] === 'users' && seg[2]) {
      const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(seg[2]).first<UserRow>();
      if (!target) throw new HttpError(404, 'Cuenta no encontrada');
      const sub = seg[3];

      if (!sub && m === 'GET') {
        const { results } = await env.DB.prepare('SELECT created_at FROM checkins WHERE user_id = ? ORDER BY created_at DESC LIMIT 8')
          .bind(target.id)
          .all<{ created_at: string }>();
        const pays = await env.DB.prepare(
          'SELECT plan_name, amount_clp, months, created_at FROM payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 10',
        )
          .bind(target.id)
          .all();
        return json({ user: publicUser(target), visits: results.map((r) => r.created_at), payments: pays.results });
      }

      if (!sub && m === 'PATCH') {
        const b = await body<{ status?: Status; role?: Role; add_months?: number; plan?: string; full_name?: string; plan_id?: string }>(req);
        if (b.plan_id) {
          await sellPlan(env, target, b.plan_id, me.id);
          return json(publicUser((await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(target.id).first<UserRow>())!));
        }
        const isSelf = target.id === me.id;
        let { status, role, plan_until, plan, full_name } = target;
        if (b.status && ['pending', 'active', 'inactive'].includes(b.status)) {
          if (isSelf && b.status !== 'active') throw new HttpError(400, 'No puedes desactivar tu propia cuenta');
          status = b.status;
        }
        if (b.role && ['admin', 'member'].includes(b.role)) {
          if (isSelf) throw new HttpError(400, 'No puedes cambiar tu propio rol');
          role = b.role;
          if (role === 'admin') status = 'active';
        }
        if (b.add_months && Number(b.add_months) > 0) {
          plan_until = addMonths(plan_until, Number(b.add_months));
          status = 'active';
        }
        if (b.plan) plan = String(b.plan).trim();
        if (b.full_name) full_name = String(b.full_name).trim();
        await env.DB.prepare('UPDATE users SET status = ?, role = ?, plan_until = ?, plan = ?, full_name = ? WHERE id = ?')
          .bind(status, role, plan_until, plan, full_name, target.id)
          .run();
        return json(publicUser((await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(target.id).first<UserRow>())!));
      }

      if (sub === 'checkin' && m === 'POST') return json(await registerCheckin(env, target.id, me.id, 'manual'));

      if (sub === 'password' && m === 'POST') {
        const b = await body<{ password?: string }>(req);
        if (String(b.password ?? '').length < 6) throw new HttpError(400, 'La clave debe tener al menos 6 caracteres');
        await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(String(b.password)), target.id).run();
        return json({ ok: true });
      }

      if (sub === 'routine' && m === 'GET') {
        const r = await env.DB.prepare('SELECT title, exercises FROM routines WHERE user_id = ?').bind(target.id).first<{ title: string; exercises: string }>();
        return json(r ? { title: r.title, exercises: JSON.parse(r.exercises) } : null);
      }

      if (sub === 'routine' && m === 'PUT') {
        const b = await body<{ title?: string; exercises?: unknown[] }>(req);
        const exercises = Array.isArray(b.exercises) ? b.exercises.slice(0, 40) : [];
        await env.DB.prepare(
          `INSERT INTO routines (user_id, title, exercises, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET title = excluded.title, exercises = excluded.exercises, updated_at = excluded.updated_at`,
        )
          .bind(target.id, String(b.title ?? 'Rutina de hoy').trim() || 'Rutina de hoy', JSON.stringify(exercises), now())
          .run();
        return json({ ok: true });
      }
    }
  }

  throw new HttpError(404, 'Ruta no encontrada');
}

// ---------- Página /setup: crear los administradores base ----------
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function setupPage(message = '', ok = false) {
  const field = (n: number) => `
    <fieldset><legend>Administrador ${n}</legend>
      <label>Nombre<input name="name${n}" ${n === 1 ? 'required' : ''}></label>
      <label>Correo<input name="email${n}" type="email" ${n === 1 ? 'required' : ''}></label>
      <label>Clave (mínimo 6)<input name="password${n}" type="password" minlength="6" ${n === 1 ? 'required' : ''}></label>
    </fieldset>`;
  return new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GYM BROS · Crear administradores</title>
<style>
body{margin:0;background:#0B0B0B;color:#fff;font:16px system-ui,sans-serif;display:flex;justify-content:center;padding:24px}
main{max-width:420px;width:100%;display:flex;flex-direction:column;gap:16px}
h1{margin:0;font-size:24px;letter-spacing:1px}h1 span{color:#FF6A0C}
p{color:#A3A3A3;margin:0;line-height:1.5}
fieldset{border:1px solid #262626;border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:12px;background:#161616}
legend{color:#FF6A0C;font-weight:700;padding:0 6px}
label{display:flex;flex-direction:column;gap:6px;color:#A3A3A3;font-size:14px}
input{height:46px;border-radius:12px;border:1px solid #3A3A3A;background:#0B0B0B;color:#fff;padding:0 14px;font-size:16px}
button{height:54px;border:0;border-radius:14px;background:#FF6A0C;color:#0B0B0B;font-weight:800;font-size:16px;cursor:pointer}
.msg{padding:14px;border-radius:12px;border:1px solid ${ok ? '#4CC38A' : '#E5484D'};color:#fff;white-space:pre-line}
</style></head><body><main>
<h1>GYM <span>BROS</span> · Administradores</h1>
<p>Crea las cuentas de administrador. Si un correo ya existe, se convierte en administrador (y se actualiza su clave si escribes una).</p>
${message ? `<div class="msg">${esc(message)}</div>` : ''}
<form method="post" style="display:flex;flex-direction:column;gap:16px">
<label>Clave de configuración (SETUP_KEY)<input name="key" type="password" required></label>
${field(1)}${field(2)}
<button type="submit">CREAR ADMINISTRADORES</button>
</form>
<p>Cuando termines, borra la variable SETUP_KEY en Cloudflare para cerrar esta página.</p>
</main></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

async function handleSetup(req: Request, env: Env) {
  if (!env.SETUP_KEY) return new Response('Página de configuración cerrada.', { status: 404 });
  if (req.method !== 'POST') return setupPage();
  const form = await req.formData();
  if (!safeEqual(String(form.get('key') ?? ''), env.SETUP_KEY)) return setupPage('Clave de configuración incorrecta.');
  const lines: string[] = [];
  for (const n of [1, 2]) {
    const email = cleanEmail(form.get(`email${n}`));
    if (!email) continue;
    const name = String(form.get(`name${n}`) ?? '').trim();
    const password = String(form.get(`password${n}`) ?? '');
    try {
      const existing = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<UserRow>();
      if (existing) {
        await env.DB.prepare('UPDATE users SET role = ?, status = ?, full_name = ? WHERE id = ?')
          .bind('admin', 'active', name || existing.full_name, existing.id)
          .run();
        if (password.length >= 6) {
          await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(password), existing.id).run();
        }
        lines.push(`✓ ${email} ahora es administrador`);
      } else {
        await createUser(env, { email, password, full_name: name, role: 'admin', status: 'active' });
        lines.push(`✓ ${email} creado como administrador`);
      }
    } catch (e) {
      lines.push(`✗ ${email}: ${e instanceof Error ? e.message : 'error'}`);
    }
  }
  return setupPage(lines.join('\n') || 'No escribiste ningún correo.', lines.some((l) => l.startsWith('✓')));
}

// ---------- Entrada principal ----------
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
        if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) {
          return json({ error: 'Falta configurar JWT_SECRET en Cloudflare (mínimo 16 caracteres)' }, 500);
        }
        await ensureSchema(env.DB);
        return await handleApi(req, env, url);
      }
      if (url.pathname === '/setup') {
        await ensureSchema(env.DB);
        return await handleSetup(req, env);
      }
      if (env.ASSETS) return env.ASSETS.fetch(req);
      return new Response('GYM BROS', { status: 200 });
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Error del servidor' }, 500);
    }
  },
};
