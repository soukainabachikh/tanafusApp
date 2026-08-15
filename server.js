// server.js — الخادم و REST API لتطبيق "تنافُس في الطاعات" (PostgreSQL)
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { q, one, withTx, init, hashPassword, verifyPassword } = require('./db');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---- مفتاح سري لتوقيع الجلسات ----
// يُفضّل ضبط SESSION_SECRET كمتغيّر بيئة (env) باش الجلسات تبقى صالحة بعد إعادة التشغيل
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('⚠️  SESSION_SECRET غير مضبوط — الجلسات غادي تتصفّى عند كل إعادة تشغيل. عيّنيه فمتغيّرات البيئة.');
}

function makeToken(userId) {
  const payload = String(userId);
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  return Buffer.from(payload).toString('base64') + '.' + sig;
}
function readToken(token) {
  if (!token) return null;
  const [b64, sig] = token.split('.');
  if (!b64 || !sig) return null;
  const payload = Buffer.from(b64, 'base64').toString('utf8');
  const expected = crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  return Number(payload);
}

// وسيط التحقق من الهوية
async function auth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    const userId = readToken(token);
    if (!userId) return res.status(401).json({ error: 'يجب تسجيل الدخول' });
    const user = await one('SELECT id, username, display_name, avatar FROM users WHERE id = $1', [userId]);
    if (!user) return res.status(401).json({ error: 'المستخدمة غير موجودة' });
    req.user = user;
    next();
  } catch (e) { next(e); }
}
// غلاف للتعامل مع أخطاء async
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const todayStr = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD

// ======================= المصادقة =======================
app.post('/api/register', wrap(async (req, res) => {
  const { username, display_name, password, avatar } = req.body || {};
  if (!username || !password || !display_name)
    return res.status(400).json({ error: 'المرجو ملء الاسم واسم المستخدمة وكلمة السر' });
  if (password.length < 4)
    return res.status(400).json({ error: 'كلمة السر قصيرة جداً (4 على الأقل)' });
  const exists = await one('SELECT id FROM users WHERE username = $1', [username.trim()]);
  if (exists) return res.status(409).json({ error: 'اسم المستخدمة مستعمل من قبل' });
  const row = await one(
    `INSERT INTO users (username, display_name, password_hash, avatar, created_at)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [username.trim(), display_name.trim(), hashPassword(password), avatar || '🌸', new Date().toISOString()]
  );
  const token = makeToken(row.id);
  res.json({ token, user: { id: row.id, username: username.trim(), display_name: display_name.trim(), avatar: avatar || '🌸' } });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  const user = await one('SELECT * FROM users WHERE username = $1', [(username || '').trim()]);
  if (!user || !verifyPassword(password || '', user.password_hash))
    return res.status(401).json({ error: 'اسم المستخدمة أو كلمة السر غير صحيحة' });
  const token = makeToken(user.id);
  res.json({ token, user: { id: user.id, username: user.username, display_name: user.display_name, avatar: user.avatar } });
}));

app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));

// ======================= العبادات =======================
app.get('/api/activities', wrap(async (req, res) => {
  const rows = await q('SELECT * FROM activities WHERE active = 1 ORDER BY sort_order');
  res.json({ activities: rows });
}));

// ======================= تسجيل عبادات اليوم =======================
app.post('/api/entries', auth, wrap(async (req, res) => {
  const day = (req.body && req.body.day) || todayStr();
  const items = (req.body && req.body.items) || [];
  const acts = await q('SELECT * FROM activities WHERE active = 1');
  const byId = new Map(acts.map(a => [a.id, a]));

  await withTx(async (client) => {
    for (const it of items) {
      const a = byId.get(Number(it.activity_id));
      if (!a) continue;
      let qty = Math.max(0, Number(it.quantity) || 0);
      if (a.akey === 'salat_ontime') qty = Math.min(qty, 5); // 5 صلوات فقط
      if (qty === 0) {
        await client.query('DELETE FROM entries WHERE user_id=$1 AND day=$2 AND activity_id=$3', [req.user.id, day, a.id]);
        continue;
      }
      const pts = qty * a.points_per_unit;
      await client.query(
        `INSERT INTO entries (user_id, day, activity_id, quantity, points, created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (user_id, day, activity_id)
         DO UPDATE SET quantity=EXCLUDED.quantity, points=EXCLUDED.points, created_at=EXCLUDED.created_at`,
        [req.user.id, day, a.id, qty, pts, new Date().toISOString()]
      );
    }
  });
  res.json({ ok: true, day, total: await dayTotal(req.user.id, day) });
}));

async function dayTotal(userId, day) {
  return (await one('SELECT COALESCE(SUM(points),0)::float AS t FROM entries WHERE user_id=$1 AND day=$2', [userId, day])).t;
}

app.get('/api/entries', auth, wrap(async (req, res) => {
  const day = req.query.day || todayStr();
  const rows = await q('SELECT activity_id, quantity, points FROM entries WHERE user_id=$1 AND day=$2', [req.user.id, day]);
  res.json({ day, entries: rows, total: await dayTotal(req.user.id, day) });
}));

// ======================= لوحة المراتب =======================
function rangeStart(period) {
  const d = new Date();
  if (period === 'day') return todayStr();
  if (period === 'week') { d.setDate(d.getDate() - 6); return d.toLocaleDateString('en-CA'); }
  if (period === 'month') { d.setDate(d.getDate() - 29); return d.toLocaleDateString('en-CA'); }
  return '0000-01-01';
}
app.get('/api/leaderboard', wrap(async (req, res) => {
  const period = req.query.period || 'week';
  const start = rangeStart(period);
  const end = todayStr();
  const rows = await q(`
    SELECT u.id, u.display_name, u.avatar,
           COALESCE(SUM(e.points),0)::float AS points,
           COUNT(DISTINCT e.day)::int AS active_days
    FROM users u
    LEFT JOIN entries e ON e.user_id = u.id AND e.day BETWEEN $1 AND $2
    GROUP BY u.id
    ORDER BY points DESC, active_days DESC, u.display_name
  `, [start, end]);
  res.json({ period, start, end, ranking: rows });
}));

// ======================= إحصائيات شخصية =======================
app.get('/api/stats', auth, wrap(async (req, res) => {
  const uid = req.user.id;
  const today = todayStr();
  const weekStart = rangeStart('week');
  const totalAll = (await one('SELECT COALESCE(SUM(points),0)::float AS t FROM entries WHERE user_id=$1', [uid])).t;
  const totalWeek = (await one('SELECT COALESCE(SUM(points),0)::float AS t FROM entries WHERE user_id=$1 AND day BETWEEN $2 AND $3', [uid, weekStart, today])).t;
  const totalToday = await dayTotal(uid, today);

  // السلسلة (streak)
  const days = (await q('SELECT DISTINCT day FROM entries WHERE user_id=$1', [uid])).map(r => r.day);
  const daysSet = new Set(days);
  let streak = 0, cursor = new Date();
  if (!daysSet.has(today)) cursor.setDate(cursor.getDate() - 1);
  while (daysSet.has(cursor.toLocaleDateString('en-CA'))) { streak++; cursor.setDate(cursor.getDate() - 1); }

  const byCategory = await q(`
    SELECT a.category, COALESCE(SUM(e.points),0)::float AS points
    FROM entries e JOIN activities a ON a.id = e.activity_id
    WHERE e.user_id=$1 AND e.day BETWEEN $2 AND $3
    GROUP BY a.category`, [uid, weekStart, today]);

  // gamification
  const cumRows = await q(`
    SELECT a.akey, COALESCE(SUM(e.quantity),0)::float AS qty
    FROM entries e JOIN activities a ON a.id = e.activity_id
    WHERE e.user_id=$1 GROUP BY a.akey`, [uid]);
  const cumulative = {};
  cumRows.forEach(r => cumulative[r.akey] = r.qty);

  const perDay = await q(`
    SELECT e.day, a.akey, e.quantity FROM entries e JOIN activities a ON a.id = e.activity_id
    WHERE e.user_id=$1`, [uid]);
  const dayMap = {};
  perDay.forEach(r => { (dayMap[r.day] = dayMap[r.day] || {})[r.akey] = r.quantity; });
  let fullDays = 0, qiyamNights = 0;
  for (const d in dayMap) {
    const o = dayMap[d];
    if ((o.quran_pages||0) >= 1 && (o.book_pages||0) >= 5 && (o.salat_ontime||0) >= 5 &&
        (o.adhkar_sabah||0) >= 1 && (o.adhkar_masaa||0) >= 1) fullDays++;
    if ((o.qiyam_rakaat||0) > 0 || (o.qiyam_minutes||0) > 0) qiyamNights++;
  }

  const podcastEpisodes = (await one('SELECT COALESCE(SUM(current_index),0)::int AS c FROM podcast_progress WHERE user_id=$1', [uid])).c;

  const weekRanking = await q(`
    SELECT u.id, COALESCE(SUM(e.points),0)::float AS points
    FROM users u LEFT JOIN entries e ON e.user_id = u.id AND e.day BETWEEN $1 AND $2
    GROUP BY u.id ORDER BY points DESC`, [weekStart, today]);
  const weekPos = weekRanking.findIndex(r => r.id === uid) + 1;
  const topWeek = weekRanking.length && weekRanking[0].id === uid && weekRanking[0].points > 0;

  res.json({ totalAll, totalWeek, totalToday, streak, byCategory,
    cumulative, fullDays, qiyamNights, podcastEpisodes, weekPos, topWeek });
}));

// ======================= البودكاست =======================
function daysBetween(a, b) {
  return Math.floor((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
}
async function podcastState(userId) {
  const s = await one('SELECT * FROM podcast_series WHERE active = 1 ORDER BY id LIMIT 1');
  if (!s) return null;
  let p = await one('SELECT * FROM podcast_progress WHERE user_id=$1 AND series_id=$2', [userId, s.id]);
  if (!p) p = { current_index: 0, last_day: '' };
  const today = todayStr();
  const totalEpisodes = Math.ceil(s.total_seconds / s.segment_seconds);
  const idx = p.current_index;
  const finished = idx >= totalEpisodes;

  const startDate = s.start_date || today;
  const daysSince = Math.max(0, daysBetween(startDate, today));
  const expectedIndex = Math.min(totalEpisodes, daysSince + 1);
  const behind = Math.max(0, expectedIndex - idx);
  const canListen = idx < expectedIndex && idx < totalEpisodes;
  const caughtUp = !finished && idx >= expectedIndex;

  const start = Math.min(idx * s.segment_seconds, s.total_seconds);
  const end = Math.min((idx + 1) * s.segment_seconds, s.total_seconds);
  return {
    series: { id: s.id, title: s.title, channel: s.channel, youtube_id: s.youtube_id,
              total_seconds: s.total_seconds, segment_seconds: s.segment_seconds, start_date: startDate },
    totalEpisodes, currentIndex: idx,
    episodeNumber: finished ? totalEpisodes : idx + 1,
    start, end,
    url: `https://youtu.be/${s.youtube_id}?t=${start}`,
    finished, expectedIndex, behind, canListen, caughtUp,
    listenedToday: p.last_day === today
  };
}

app.get('/api/podcast', auth, wrap(async (req, res) => {
  const st = await podcastState(req.user.id);
  if (!st) return res.status(404).json({ error: 'لا توجد سلسلة بودكاست' });
  res.json(st);
}));

app.post('/api/podcast/listen', auth, wrap(async (req, res) => {
  const s = await one('SELECT * FROM podcast_series WHERE active = 1 ORDER BY id LIMIT 1');
  if (!s) return res.status(404).json({ error: 'لا توجد سلسلة' });
  const today = todayStr();
  let p = await one('SELECT * FROM podcast_progress WHERE user_id=$1 AND series_id=$2', [req.user.id, s.id]);
  if (!p) {
    await pool_insert_progress(req.user.id, s.id);
  }
  const st = await podcastState(req.user.id);
  if (st.finished)  return res.json({ ok: true, finished: true, ...st });
  if (!st.canListen) return res.json({ ok: true, caughtUp: true, ...st });

  const act = await one('SELECT * FROM activities WHERE akey = $1', [s.activity_key]);
  if (act) {
    const cur = await one('SELECT quantity FROM entries WHERE user_id=$1 AND day=$2 AND activity_id=$3', [req.user.id, today, act.id]);
    const qty = (cur ? cur.quantity : 0) + 1;
    await q(`INSERT INTO entries (user_id, day, activity_id, quantity, points, created_at)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id, day, activity_id)
      DO UPDATE SET quantity=EXCLUDED.quantity, points=EXCLUDED.points, created_at=EXCLUDED.created_at`,
      [req.user.id, today, act.id, qty, qty * act.points_per_unit, new Date().toISOString()]);
  }
  await q('UPDATE podcast_progress SET current_index = current_index + 1, last_day = $1 WHERE user_id=$2 AND series_id=$3',
    [today, req.user.id, s.id]);
  res.json({ ok: true, ...(await podcastState(req.user.id)) });
}));

async function pool_insert_progress(userId, seriesId) {
  await q(`INSERT INTO podcast_progress (user_id, series_id, current_index, last_day)
           VALUES ($1,$2,0,'') ON CONFLICT (user_id, series_id) DO NOTHING`, [userId, seriesId]);
}

app.put('/api/podcast/config', auth, wrap(async (req, res) => {
  const { total_seconds, title, channel, youtube_id, start_date } = req.body || {};
  const s = await one('SELECT * FROM podcast_series WHERE active = 1 ORDER BY id LIMIT 1');
  if (!s) return res.status(404).json({ error: 'لا توجد سلسلة' });
  await q('UPDATE podcast_series SET total_seconds=$1, title=$2, channel=$3, youtube_id=$4, start_date=$5 WHERE id=$6',
    [Number(total_seconds) || s.total_seconds, title || s.title, (channel ?? s.channel),
     youtube_id || s.youtube_id, start_date || s.start_date, s.id]);
  res.json({ ok: true, ...(await podcastState(req.user.id)) });
}));

// ======================= الكتاب (الإعداد + الرابط) =======================
async function getSetting(k) { const r = await one('SELECT sval FROM settings WHERE skey=$1', [k]); return r ? r.sval : ''; }
async function setSetting(k, v) {
  await q('INSERT INTO settings (skey, sval) VALUES ($1,$2) ON CONFLICT (skey) DO UPDATE SET sval=EXCLUDED.sval', [k, v]);
}
app.get('/api/book', wrap(async (req, res) => {
  res.json({ book_title: await getSetting('book_title'), book_url: await getSetting('book_url') });
}));
app.put('/api/book', auth, wrap(async (req, res) => {
  const b = req.body || {};
  if (typeof b.book_title === 'string' && b.book_title.trim()) await setSetting('book_title', b.book_title.trim());
  if (typeof b.book_url === 'string') await setSetting('book_url', b.book_url.trim());
  res.json({ ok: true, book_title: await getSetting('book_title'), book_url: await getSetting('book_url') });
}));

// معالج الأخطاء
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'خطأ في الخادم' });
});

const PORT = process.env.PORT || 3000;
init()
  .then(() => app.listen(PORT, () => console.log(`تنافُس يعمل على http://localhost:${PORT}`)))
  .catch(err => { console.error('فشل تهيئة قاعدة البيانات:', err); process.exit(1); });
