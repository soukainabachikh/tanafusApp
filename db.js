// db.js — PostgreSQL (قاعدة بيانات دائمة، مناسبة للنشر أونلاين)
const { Pool } = require('pg');
const crypto = require('crypto');

const cs = process.env.DATABASE_URL;
if (!cs) {
  console.error('⚠️  DATABASE_URL غير مضبوط — عيّني رابط قاعدة بيانات PostgreSQL (مثلاً من Neon).');
}
// SSL مطلوب مع Neon/Render وأغلب المزودين، ومطفّأ محلياً
const isLocal = cs && /localhost|127\.0\.0\.1/.test(cs);
const pool = new Pool({
  connectionString: cs,
  ssl: cs && !isLocal ? { rejectUnauthorized: false } : false,
  max: 5,
});

async function q(sql, params = []) { const r = await pool.query(sql, params); return r.rows; }
async function one(sql, params = []) { const r = await pool.query(sql, params); return r.rows[0] || null; }
async function withTx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const r = await fn(client); await client.query('COMMIT'); return r; }
  catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}

// ---- العبادات (تُدرج مرة واحدة) ----
const SEED = [
  { akey: 'quran_pages',  label_ar: 'الورد القرآني (صفحات)', category: 'quran',  unit: 'صفحة', points_per_unit: 2,   daily_min: 1, is_optional: 0, icon: '📖', sort_order: 1 },
  { akey: 'book_pages',   label_ar: 'قراءة الكتاب (صفحات)',  category: 'book',   unit: 'صفحة', points_per_unit: 2,   daily_min: 5, is_optional: 0, icon: '📕', sort_order: 2 },
  { akey: 'salat_ontime', label_ar: 'الصلاة في وقتها',       category: 'salat',  unit: 'صلاة', points_per_unit: 3,   daily_min: 5, is_optional: 0, icon: '🕌', sort_order: 3 },
  { akey: 'qiyam_rakaat', label_ar: 'قيام الليل (بالركعات)', category: 'salat',  unit: 'ركعة',  points_per_unit: 1,  daily_min: 0, is_optional: 1, icon: '✨', sort_order: 4 },
  { akey: 'qiyam_minutes',label_ar: 'قيام الليل (بالدقائق)', category: 'salat',  unit: 'دقيقة', points_per_unit: 0.5, daily_min: 0, is_optional: 1, icon: '⏱️', sort_order: 5 },
  { akey: 'adhkar_sabah', label_ar: 'أذكار الصباح',          category: 'adhkar', unit: 'مرة',  points_per_unit: 3,   daily_min: 1, is_optional: 0, icon: '🌅', sort_order: 6 },
  { akey: 'adhkar_masaa', label_ar: 'أذكار المساء',          category: 'adhkar', unit: 'مرة',  points_per_unit: 3,   daily_min: 1, is_optional: 0, icon: '🌙', sort_order: 7 },
  { akey: 'listen',       label_ar: 'سماع مقطع البودكاست',   category: 'listen', unit: 'مقطع', points_per_unit: 5,   daily_min: 1, is_optional: 0, icon: '🎧', sort_order: 8 },
  { akey: 'sadaqa',       label_ar: 'صدقة',                  category: 'optional', unit: 'مرة', points_per_unit: 5,  daily_min: 0, is_optional: 1, icon: '🤲', sort_order: 9 },
  { akey: 'siyam',        label_ar: 'صيام تطوّع',            category: 'optional', unit: 'يوم', points_per_unit: 10, daily_min: 0, is_optional: 1, icon: '🌘', sort_order: 10 },
  { akey: 'silat_rahim',  label_ar: 'صلة الرحم',             category: 'optional', unit: 'مرة', points_per_unit: 5,  daily_min: 0, is_optional: 1, icon: '💞', sort_order: 11 },
];

async function ensureSetting(k, v) {
  const r = await one('SELECT sval FROM settings WHERE skey = $1', [k]);
  if (!r) await pool.query('INSERT INTO settings (skey, sval) VALUES ($1, $2)', [k, v]);
}

async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    avatar TEXT DEFAULT '🌸',
    created_at TEXT NOT NULL
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS activities (
    id SERIAL PRIMARY KEY,
    akey TEXT UNIQUE NOT NULL,
    label_ar TEXT NOT NULL,
    category TEXT NOT NULL,
    unit TEXT NOT NULL,
    points_per_unit REAL NOT NULL,
    daily_min INTEGER DEFAULT 0,
    is_optional INTEGER DEFAULT 0,
    icon TEXT DEFAULT '⭐',
    sort_order INTEGER DEFAULT 0,
    active INTEGER DEFAULT 1
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS entries (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    day TEXT NOT NULL,
    activity_id INTEGER NOT NULL REFERENCES activities(id),
    quantity REAL NOT NULL,
    points REAL NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (user_id, day, activity_id)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS podcast_series (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    channel TEXT DEFAULT '',
    youtube_id TEXT NOT NULL,
    total_seconds INTEGER NOT NULL,
    segment_seconds INTEGER DEFAULT 600,
    activity_key TEXT DEFAULT 'listen',
    start_date TEXT DEFAULT '',
    active INTEGER DEFAULT 1
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS podcast_progress (
    user_id INTEGER NOT NULL,
    series_id INTEGER NOT NULL,
    current_index INTEGER DEFAULT 0,
    last_day TEXT DEFAULT '',
    PRIMARY KEY (user_id, series_id)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS settings (
    skey TEXT PRIMARY KEY,
    sval TEXT
  )`);
  // ترقية آمنة
  await pool.query(`ALTER TABLE podcast_series ADD COLUMN IF NOT EXISTS start_date TEXT DEFAULT ''`);

  const today = new Date().toLocaleDateString('en-CA');

  // تهيئة العبادات
  const ac = (await one('SELECT COUNT(*)::int AS c FROM activities')).c;
  if (ac === 0) {
    for (const a of SEED) {
      await pool.query(
        `INSERT INTO activities (akey,label_ar,category,unit,points_per_unit,daily_min,is_optional,icon,sort_order,active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1)`,
        [a.akey, a.label_ar, a.category, a.unit, a.points_per_unit, a.daily_min, a.is_optional, a.icon, a.sort_order]
      );
    }
    console.log('تمت تهيئة العبادات (' + SEED.length + ').');
  }

  // تهيئة سلسلة البودكاست
  const ps = (await one('SELECT COUNT(*)::int AS c FROM podcast_series')).c;
  if (ps === 0) {
    await pool.query(
      `INSERT INTO podcast_series (title,channel,youtube_id,total_seconds,segment_seconds,activity_key,start_date,active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,1)`,
      ['كيف يفتح لنا القرآن أبوابه؟', 'فدااالدين', 'TGUsvlJIXXw', 6000, 600, 'listen', today]
    );
    console.log('تمت تهيئة سلسلة البودكاست.');
  }
  await pool.query(`UPDATE podcast_series SET start_date = $1 WHERE start_date IS NULL OR start_date = ''`, [today]);

  // إعدادات الكتاب
  await ensureSetting('book_title', 'أسماء الجمال — هنيئًا لمن عرف ربه — خالد أبو شادي');
  await ensureSetting('book_url', 'https://archive.org/details/08_20200412_20200412_1506');
}

// ---- كلمة السر ----
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  const test = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
}

module.exports = { pool, q, one, withTx, init, hashPassword, verifyPassword };
