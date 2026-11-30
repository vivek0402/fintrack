const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { userOrIpKey, ipKey, rejectExpiredToken } = require('./middleware/rateLimitKey');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

// ─── Startup assertions ──────────────────────────────────────────────────────
if (!process.env.JWT_SECRET) {
    console.error('❌ FATAL: JWT_SECRET environment variable is not set. Exiting.');
    process.exit(1);
}
if (!process.env.DATABASE_URL) {
    console.error('❌ FATAL: DATABASE_URL environment variable is not set. Exiting.');
    process.exit(1);
}

// ─── Crash handlers ──────────────────────────────────────────────────────────
// After an uncaught exception the process is in an undefined state — log and
// exit so Render's process supervisor restarts us cleanly rather than limping
// along with corrupted in-memory state (pool, cron timers, etc).
process.on('uncaughtException', (err) => {
    console.error('[FATAL] uncaughtException:', err.stack || err.message);
    process.exit(1);
});
process.on('unhandledRejection', (reason) => {
    console.error('[FATAL] unhandledRejection:', reason instanceof Error ? (reason.stack || reason.message) : reason);
    process.exit(1);
});

const pool = require('./db/pool');
const { getLatestNav } = require('./utils/marketData');
const { notifyOnce } = require('./utils/fcm');
const { ROUTES } = require('./utils/ai');
const { postDueEmiInstallments } = require('./utils/creditCardEmi');
const { fetchCreditCardsWithCycleBreakdown } = require('./utils/creditCardBalance');
const { buildCardDueAlerts, buildCardOverdueAlerts, isCardInDueWindow, isCardOverdue, fetchCardPaymentsSince } = require('./utils/cardDueAlerts');
const { istDateStr, istDayOfMonth, istDaysInMonth, istMonthStart, istPriorMonthStart, istAddMonths, istAddDays, istDaysBetween, calendarDateStr } = require('./utils/istDate');
const { fetchAlertableUserIds, ALERTABLE_USER_IDS_SQL } = require('./utils/alertableUsers');
const { postDueRecurring } = require('./utils/recurringPosting');
const { PgRateLimitStore, pruneRateLimitHits } = require('./middleware/pgRateLimitStore');
const { runExclusive, pruneCronRuns, setCronReadiness } = require('./utils/cronLock');
const app = express();

// ─── Run pending migrations on startup ───────────────────────────────────────
async function runMigrations() {
    const migrationsDir = path.join(__dirname, 'db', 'migrations');
    const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

    // Skip files already applied — avoids re-executing all migrations (catalog
    // IO on every CREATE ... IF NOT EXISTS) on every single server boot.
    let applied = new Set();
    try {
        const { rows } = await pool.query(
            `SELECT filename FROM schema_migrations_log WHERE status = 'success'`
        );
        applied = new Set(rows.map(r => r.filename));
    } catch { /* log table absent on a fresh DB — treat everything as pending */ }

    for (const file of files) {
        if (applied.has(file)) {
            console.log(`⏭️  Skipping already-applied migration: ${file}`);
            continue;
        }
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        try {
            await pool.query(sql);
            console.log(`✅ Migration applied: ${file}`);
            await pool.query(
                `INSERT INTO schema_migrations_log (filename, status) VALUES ($1, 'success')`,
                [file]
            ).catch(() => {}); // log table may not exist yet on the very first-ever run — degrade silently
        } catch (err) {
            console.error(`❌ Migration failed: ${file} — ${err.message}`);
            // TODO: Sentry.captureMessage once observability lands
            await pool.query(
                `INSERT INTO schema_migrations_log (filename, status, error_message) VALUES ($1, 'failed', $2)`,
                [file, err.message]
            ).catch(() => {});
        }
    }
}
const migrationsReady = runMigrations().catch(err => console.error('[Migrations] Fatal:', err.message));
setCronReadiness(migrationsReady);
// Render's load balancer is the one hop Express trusts. That is not enough to
// see the client behind Cloudflare, so the rate limiters key on clientIp()
// (CF-Connecting-IP) instead of req.ip -- see middleware/rateLimitKey.js.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;

console.log('=== AI Provider Status ===');
console.log('GROQ_API_KEY:     ', process.env.GROQ_API_KEY     ? '✅' : '❌ MISSING');
console.log('CEREBRAS_API_KEY: ', process.env.CEREBRAS_API_KEY ? '✅' : '⚠️  failover step will be skipped');
console.log('GEMINI_API_KEY:   ', process.env.GEMINI_API_KEY   ? '✅' : '❌ MISSING');
console.log('NVIDIA_API_KEY:   ', process.env.NVIDIA_API_KEY   ? '✅' : '⚠️  failover step will be skipped');
console.log('Failover chain: Groq → Cerebras → Gemini Flash-Lite → NVIDIA NIM');
console.log('=========================');
console.log('Route models (Groq attempt):');
for (const [routeKey, cfg] of Object.entries(ROUTES)) {
    console.log(`  ${routeKey.padEnd(20)}→ ${cfg.model}`);
}
console.log('=========================');

app.use(helmet({
    contentSecurityPolicy: false,       // API server — no HTML pages
    crossOriginEmbedderPolicy: false,   // Required for Vercel/Capacitor clients
}));

// ─── CORS ────────────────────────────────────────────────────────────────────
const DEFAULT_ALLOWED_ORIGINS = [
    'http://localhost:3000',
    'http://localhost:5000',
    'https://fintrack-omega-neon.vercel.app',
    'capacitor://localhost',
    'http://localhost',
    'ionic://localhost',
    'https://localhost',
];

const allowedOrigins = process.env.CORS_ALLOWED_ORIGINS
    ? process.env.CORS_ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS;

app.use(cors({
    origin: function (origin, callback) {
        // Allow non-browser requests (e.g. mobile apps, server-to-server)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        console.warn('CORS blocked origin:', origin);
        callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    optionsSuccessStatus: 200,
}));

app.options('/{*path}', cors());
// Body size limits — 10mb to support base64 receipt images
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ─── Rate limiting ────────────────────────────────────────────────────────────
// General API limiter. Keyed per signed-in user (IP when signed out): one
// dashboard open fans out ~30 reads and every transaction write refetches
// whatever is on screen, so an active user used to exhaust an IP-wide 200
// and 429 every call -- seen as "Failed to load dashboard data" with zeros.
// 600 still tripped in heavy sessions (category picker came up empty), so
// this is sized well above normal use and only bounds runaway clients.
// apiLimiter, refreshLimiter, suggestLimiter and contextLimiter are only
// runaway-client bounds, so per-instance MemoryStore is fine and avoids a DB
// write per request. Security-relevant limiters below use the shared Postgres store.
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 200000, // 100x headroom (2026-11-30); per-user keyed, only stops runaway clients
    keyGenerator: userOrIpKey('api'),
    standardHeaders: true,
    legacyHeaders: false,
    // /transactions/suggest and /transactions/context each have their own
    // dedicated, more generous per-user limiter (suggestLimiter/contextLimiter)
    // since they're typing-rate lookups, not form submissions -- without this
    // skip they would still also burn through this shared IP budget and 429
    // every other /api call for that IP.
    skip: (req) => req.path === '/transactions/suggest' || req.path === '/transactions/context',
    message: { error: 'Too many requests. Please try again later.' },
});

// Fail-open (passOnStoreError) is intentional: the real OTP brute-force bound is the
// DB-backed 5-attempt cap per code in routes/auth.js; a DB outage fails the handler anyway.
// Strict limiter for OTP verification (prevents brute-force of 6-digit codes)
const otpVerifyLimiter = rateLimit({
    store: new PgRateLimitStore({ pool, prefix: 'otp' }),
    passOnStoreError: true,
    windowMs: 10 * 60 * 1000, // 10 minutes
    max: 10,
    keyGenerator: ipKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many verification attempts. Please wait 10 minutes.' },
    skipSuccessfulRequests: true,
});

// Auth endpoint limiter (login, register, forgot-password); fail-open as noted above.
const authLimiter = rateLimit({
    store: new PgRateLimitStore({ pool, prefix: 'auth' }),
    passOnStoreError: true,
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyGenerator: ipKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many auth requests. Please try again later.' },
});

// Refresh-token endpoint limiter — generous since silent refresh can fire
// from multiple tabs/devices, but still bounded against abuse.
const refreshLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 6000,
    keyGenerator: ipKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many refresh requests. Please try again later.' },
});

// AI endpoint limiter — 30 req/hour per user (uses JWT id as key when available)
// Skips /agent/* — the Fin chatbot has its own, more generous limiter (see routes/agents.js)
// since a single conversation naturally involves many more round-trips than a one-shot report.
const aiLimiter = rateLimit({
    store: new PgRateLimitStore({ pool, prefix: 'ai' }),
    passOnStoreError: true,
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    // Health-report peeks only read the cache and never call the model, so they
    // shouldn't spend a slot every time the Health tab opens.
    skip: (req) => req.path.startsWith('/agent')
        || (req.path === '/health-report' && req.body?.peek === true),
    keyGenerator: userOrIpKey('ai'),
    message: { error: 'AI request limit reached. Please wait before making more AI requests.' },
});

// Suggestion endpoint limiter — this is a typing-rate lookup (the modal
// debounces at 350ms), not a form submission, so it needs a much higher
// budget than apiLimiter and must be keyed per-user, not per-IP, so one
// user's typing can't eat another user's or the whole app's shared budget.
const suggestLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 6000,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: userOrIpKey('suggest'),
});

// Entry-feedback endpoint limiter -- same reasoning as suggestLimiter: this
// is a typing-rate lookup fired on every relevant field change in the Add
// Transaction modal, not a form submission, so it needs its own generous
// per-user budget instead of sharing apiLimiter's IP-keyed one.
const contextLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 6000,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: userOrIpKey('context'),
});

// Expired access tokens get their 401 before any limiter can answer 429, so the
// client always gets the chance to refresh. Sign-in routes are left alone: a
// stale token lingering in storage must never block logging in again.
app.use('/api', (req, res, next) => {
    if (req.path.startsWith('/auth/') && req.path !== '/auth/me') return next();
    return rejectExpiredToken(req, res, next);
});
app.use('/api', apiLimiter);

// ─── Root + Health check ──────────────────────────────────────────────────────
app.get('/', (req, res) => res.redirect('/health'));

app.get('/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');

        // Surface recent migration failures for visibility — does NOT flip this
        // endpoint's status, so uptime monitors don't treat a benign historical
        // migration re-run error as a service outage.
        let migration_warning;
        try {
            const { rows } = await pool.query(
                `SELECT filename, error_message FROM schema_migrations_log
                 WHERE status = 'failed' AND run_at > NOW() - INTERVAL '1 day'
                 ORDER BY run_at DESC LIMIT 5`
            );
            if (rows.length > 0) migration_warning = rows;
        } catch { /* log table absent — ignore */ }

        res.json({
            status: 'ok',
            database: 'connected',
            timestamp: new Date().toISOString(),
            ...(migration_warning ? { migration_warning } : {}),
        });
    } catch (err) {
        console.error('[Health]', err.message);
        res.status(500).json({ status: 'error', database: 'disconnected' });
    }
});

// ─── Routes ──────────────────────────────────────────────────────────────────
// Auth routes with focused rate limiters
const authRouter = require('./routes/auth');
app.post('/api/auth/login',          authLimiter,      (req, res, next) => authRouter(req, res, next));
app.post('/api/auth/register',       authLimiter,      (req, res, next) => authRouter(req, res, next));
app.post('/api/auth/forgot-password',authLimiter,      (req, res, next) => authRouter(req, res, next));
app.post('/api/auth/verify-email',   otpVerifyLimiter, (req, res, next) => authRouter(req, res, next));
app.post('/api/auth/reset-password', otpVerifyLimiter, (req, res, next) => authRouter(req, res, next));
app.post('/api/auth/refresh',        refreshLimiter,   (req, res, next) => authRouter(req, res, next));
app.use('/api/auth', authRouter);

app.use('/api/categories',   require('./routes/categories'));
app.use('/api/transactions/suggest', suggestLimiter);
app.use('/api/transactions/context', contextLimiter);
app.use('/api/transactions', require('./routes/transactions'));
app.use('/api/budgets',      require('./routes/budgets'));
app.use('/api/analytics',    require('./routes/analytics'));
app.use('/api/profile',      require('./routes/profile'));
app.use('/api/recurring',    require('./routes/recurring'));
app.use('/api/goals',        require('./routes/goals'));
app.use('/api/personal-loans', require('./routes/personalLoans'));
const aiRoutes = require('./routes/ai');
app.use('/api/ai',           aiLimiter, aiRoutes);
const opportunitiesRoutes = require('./routes/opportunities');
app.use('/api/splits',       require('./routes/splits'));
app.use('/api/groups',       require('./routes/groups'));
app.use('/api/accounts',          require('./routes/accounts'));
app.use('/api/one-time-expenses', require('./routes/oneTimeExpenses'));
app.use('/api/credit-cards',      require('./routes/creditCards'));
app.use('/api/wallets',           require('./routes/wallets'));
app.use('/api/notifications',    require('./routes/notifications'));
app.use('/api/investments',      require('./routes/investments'));
app.use('/api/market-data',      require('./routes/marketData'));
app.use('/api/import',           require('./routes/pdfImport'));
app.use('/api/import',           require('./routes/camsImport'));
app.use('/api/loans',            require('./routes/loans'));
app.use('/api/debt',             require('./routes/debt'));
app.use('/api/planning',         require('./routes/planning'));
app.use('/api/ai/agent',         require('./routes/agents'));
app.use('/api/ai/opportunities', opportunitiesRoutes);
app.use('/api/insights',     require('./routes/insights'));
// Android home-screen widgets: token issue/revoke (normal auth) and the
// summary they poll (widget-scoped token only). See routes/widget.js.
app.use('/api/widget',       require('./routes/widget'));

// ─── Global error handler ────────────────────────────────────────────────────
app.use((err, req, res, _next) => { // 4 args: Express's error-handler signature
    // CORS errors — safe to surface the origin name
    if (err.message && err.message.includes('not allowed by CORS')) {
        return res.status(403).json({ error: 'CORS: origin not allowed' });
    }
    console.error('[GlobalError]', err.stack || err.message);
    // Never expose internal error details to clients
    res.status(err.status || 500).json({ error: 'Internal server error' });
});

// ─── Server start ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
});

// ─── Cron: keep Supabase DB alive (free tier pauses after 1 week idle) ───────
// Runs every 9 minutes — lightweight SELECT 1, no user data touched.
// Note: this only runs while the server is awake. To keep the SERVER awake on
// Render/Railway free tier, register https://<your-backend>/health on UptimeRobot
// (free) with a 5-minute check interval.
cron.schedule('*/9 * * * *', runExclusive(pool, 'db-keepalive', async () => {
    try {
        await pool.query('SELECT 1');
    } catch (err) {
        console.error('[KeepAlive] DB ping failed:', err.message);
    }
}));

// ─── Cron: prune old cron_runs claim rows — daily 3:15am IST ─────────────────
cron.schedule('15 3 * * *', runExclusive(pool, 'cron-runs-prune', async () => {
    try {
        const n = await pruneCronRuns(pool);
        console.log(`[Cron:Prune] removed ${n} old cron_runs rows`);
    } catch (err) {
        console.error('[Cron:Prune] failed:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: prune expired rate_limit_hits rows — daily 3:20am IST ─────────────
cron.schedule('20 3 * * *', runExclusive(pool, 'rate-limit-prune', async () => {
    try {
        const n = await pruneRateLimitHits(pool);
        console.log(`[Cron:RateLimitPrune] removed ${n} expired rate_limit_hits rows`);
    } catch (err) {
        console.error('[Cron:RateLimitPrune] failed:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: process recurring transactions daily at midnight ──────────────────
// Runs server-side so transactions are generated even if the app isn't opened
cron.schedule('0 0 * * *', runExclusive(pool, 'recurring-post', async () => {
    console.log('[Cron] Processing recurring transactions...');
    try {
        const today = aiRoutes.dateStr(new Date());
        const due = await pool.query(
            `SELECT * FROM recurring_transactions WHERE is_active = true AND next_due_date <= $1`,
            [today]
        );

        // Claim-then-insert in one transaction per row (shared with
        // POST /api/recurring/process), so a concurrent run can't double-post.
        const { processed, skipped, failed } = await postDueRecurring(pool, due.rows, '[Cron]');

        console.log(`[Cron] Done — processed ${processed}/${due.rows.length} recurring transactions (skipped ${skipped}, failed ${failed}).`);
    } catch (err) {
        console.error('[Cron] Recurring job failed:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: post due credit card EMI installments daily at midnight ───────────
// Sibling to the recurring-transactions cron above -- both post transactions
// from a schedule server-side so they happen even if the app isn't opened.
// The actual query + per-row posting logic lives in
// creditCardEmi.js#postDueEmiInstallments (index.js's inline cron bodies
// aren't unit-tested directly, so it's extracted to be testable without
// node-cron/the app).
cron.schedule('0 0 * * *', runExclusive(pool, 'cc-emi-post', async () => {
    console.log('[Cron] Posting due credit card EMI installments...');
    try {
        const { processed, due } = await postDueEmiInstallments(pool);
        console.log(`[Cron] Done — processed ${processed}/${due} credit card EMI installments.`);
    } catch (err) {
        console.error('[Cron:CreditCardEmi] job failed:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: bill-due reminders — daily at 8am IST ─────────────────────────────
cron.schedule('0 8 * * *', runExclusive(pool, 'bill-due-reminders', async () => {
    console.log('[Cron] Checking bill-due reminders...');
    try {
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const today = istDateStr();
                const in3 = istAddDays(today, 3);

                const { rows: bills } = await pool.query(
                    `SELECT id, description, next_due_date FROM recurring_transactions
                     WHERE user_id = $1 AND is_active = true
                       AND next_due_date BETWEEN $2 AND $3`,
                    [user_id, today, in3]
                );

                for (const bill of bills) {
                    try {
                        const alertKey = `bill_due:${bill.id}:${bill.next_due_date}`;
                        const dueDate = new Date(bill.next_due_date);
                        const dayLabel = dueDate.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
                        await notifyOnce(user_id, alertKey, {
                            title: 'Bill Due Soon',
                            body: `${bill.description} is due on ${dayLabel}`,
                            data: { type: 'bill_reminder', id: String(bill.id) },
                        });
                    } catch { /* per-bill errors are silent */ }
                }
            } catch (err) {
                console.error(`[Cron:Bills] user ${user_id} failed:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:Bills] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: weekly spending summary — Sunday at 9am IST ───────────────────────
cron.schedule('0 9 * * 0', runExclusive(pool, 'weekly-spending-summary', async () => {
    console.log('[Cron] Sending weekly spending summaries...');
    try {
        const today = istDateStr();
        const weekStart = istAddDays(today, -7);

        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const alertKey = `weekly_summary:${today}`;
                const { rows } = await pool.query(
                    `SELECT COALESCE(SUM(amount),0) AS total
                     FROM transactions
                     WHERE user_id=$1 AND type='expense' AND date BETWEEN $2 AND $3`,
                    [user_id, weekStart, today]
                );
                const total = parseFloat(rows[0]?.total || 0);

                await notifyOnce(user_id, alertKey, {
                    title: 'Weekly Spending Summary',
                    body: `You spent ₹${total.toLocaleString('en-IN', { maximumFractionDigits: 0 })} this week.`,
                    data: { type: 'weekly_summary' },
                });
            } catch (err) {
                console.error(`[Cron:Weekly] user ${user_id} failed:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:Weekly] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: 8pm daily reminder to log transactions ────────────────────────────
cron.schedule('0 20 * * *', runExclusive(pool, 'evening-txn-reminder', async () => {
    console.log('[Cron] Sending 8pm transaction reminders...');
    try {
        const today = istDateStr();
        // Push-only nudge (a bell entry seen only once the user is already
        // in the app is noise), so this stays limited to users with tokens.
        const { rows: users } = await pool.query(
            `SELECT DISTINCT user_id FROM user_fcm_tokens`
        );

        for (const { user_id } of users) {
            try {
                const alertKey = `daily_reminder:${today}`;

                // Only send if no transactions logged today
                const { rows } = await pool.query(
                    `SELECT 1 FROM transactions WHERE user_id=$1 AND date=$2 LIMIT 1`,
                    [user_id, today]
                );
                if (rows.length) continue;

                await notifyOnce(user_id, alertKey, {
                    title: "Log Today's Expenses",
                    body: "Don't forget to record your transactions for today!",
                    data: { type: 'daily_reminder' },
                });
            } catch (err) {
                console.error(`[Cron:DailyReminder] user ${user_id} failed:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:DailyReminder] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: inactivity reminder — daily at noon ───────────────────────────────
cron.schedule('0 12 * * *', runExclusive(pool, 'inactivity-check', async () => {
    console.log('[Cron] Checking inactivity...');
    try {
        const today = istDateStr();
        // Push-only nudge (a bell entry seen only once the user is already
        // in the app is noise), so this stays limited to users with tokens.
        const { rows: users } = await pool.query(
            `SELECT DISTINCT user_id FROM user_fcm_tokens`
        );

        for (const { user_id } of users) {
            try {
                const alertKey = `inactivity:${today}`;

                const { rows } = await pool.query(
                    `SELECT MAX(date) AS last_date FROM transactions WHERE user_id=$1`,
                    [user_id]
                );
                const lastDate = rows[0]?.last_date;
                if (!lastDate) continue;

                const daysSince = istDaysBetween(calendarDateStr(lastDate), today);
                if (daysSince < 2) continue;

                await notifyOnce(user_id, alertKey, {
                    title: 'Missing Transactions?',
                    body: `You haven't logged any transactions in ${daysSince} days. Stay on top of your finances!`,
                    data: { type: 'inactivity_reminder' },
                });
            } catch (err) {
                console.error(`[Cron:Inactivity] user ${user_id} failed:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:Inactivity] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: month-end budget check — daily 8am, last 5 days of month ──────────
cron.schedule('30 8 * * *', runExclusive(pool, 'month-end-budget-check', async () => {
    try {
        const daysLeft = istDaysInMonth() - istDayOfMonth();
        if (daysLeft > 5) return;

        const thisMonth = istDateStr().slice(0, 7);
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const { rows: budgets } = await pool.query(
                    `SELECT b.id, b.amount, c.name,
                            COALESCE(SUM(t.amount),0) AS spent
                     FROM budgets b
                     JOIN categories c ON c.id = b.category_id
                     LEFT JOIN transactions t ON t.user_id=b.user_id AND t.category_id=b.category_id
                       AND t.type='expense' AND to_char(t.date,'YYYY-MM')=$2
                     WHERE b.user_id=$1
                     GROUP BY b.id, b.amount, c.name
                     HAVING b.amount - COALESCE(SUM(t.amount),0) > 0`,
                    [user_id, thisMonth]
                );

                for (const b of budgets) {
                    const remaining = parseFloat(b.amount) - parseFloat(b.spent);
                    const alertKey = `month_end_budget:${b.id}:${thisMonth}`;
                    await notifyOnce(user_id, alertKey, {
                        title: 'Month-End Budget Update 🗓️',
                        body: `You've got ₹${remaining.toLocaleString('en-IN', { maximumFractionDigits: 0 })} left in your ${b.name} budget with ${daysLeft} day${daysLeft !== 1 ? 's' : ''} to go. Spend wisely! 😊`,
                        data: { type: 'month_end_budget' },
                    });
                }
            } catch (err) {
                console.error(`[Cron:MonthEnd] user ${user_id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:MonthEnd] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: mid-month spending vs last month — 15th at 10am ───────────────────
cron.schedule('0 10 15 * *', runExclusive(pool, 'mid-month-comparison', async () => {
    console.log('[Cron] Sending mid-month spending comparison...');
    try {
        const today = istDateStr();
        const monthStart = istMonthStart();
        const lastMonthStart = istPriorMonthStart();
        const lastMonthSameDay = istAddMonths(today, -1);
        const monthLabel = new Date().toLocaleDateString('en-IN', { month: 'long', timeZone: 'Asia/Kolkata' });

        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const alertKey = `midmonth:${today.slice(0, 7)}`;

                const [{ rows: [thisRow] }, { rows: [lastRow] }, { rows: [incomeRow] }] = await Promise.all([
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
                         WHERE user_id=$1 AND type='expense' AND date BETWEEN $2 AND $3`,
                        [user_id, monthStart, today]
                    ),
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
                         WHERE user_id=$1 AND type='expense' AND date BETWEEN $2 AND $3`,
                        [user_id, lastMonthStart, lastMonthSameDay]
                    ),
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
                         WHERE user_id=$1 AND type='income' AND date BETWEEN $2 AND $3`,
                        [user_id, monthStart, today]
                    ),
                ]);

                const thisSpend = parseFloat(thisRow.total);
                const lastSpend = parseFloat(lastRow.total);
                const income = parseFloat(incomeRow.total);

                const diff = lastSpend > 0 ? Math.round(((thisSpend - lastSpend) / lastSpend) * 100) : 0;
                const direction = diff >= 0 ? `${diff}% more` : `${Math.abs(diff)}% less`;
                const tone = diff > 20 ? '🤔' : diff < -10 ? '🎉' : '😊';
                await notifyOnce(user_id, alertKey, {
                    title: `${monthLabel} Mid-Month Check-in 📊`,
                    body: `You've spent ₹${thisSpend.toLocaleString('en-IN', { maximumFractionDigits: 0 })} so far — that's ${direction} than last month at this point. Income logged: ₹${income.toLocaleString('en-IN', { maximumFractionDigits: 0 })}. ${tone}`,
                    data: { type: 'midmonth_summary' },
                });
            } catch (err) {
                console.error(`[Cron:MidMonth] user ${user_id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:MidMonth] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: goal deadline approaching — daily 9am ─────────────────────────────
cron.schedule('0 9 * * *', runExclusive(pool, 'goal-deadline-alert', async () => {
    try {
        const today = istDateStr();
        const { rows: goals } = await pool.query(
            `SELECT g.*, u.id AS uid
             FROM savings_goals g
             JOIN users u ON u.id = g.user_id
             WHERE g.user_id IN (${ALERTABLE_USER_IDS_SQL})
               AND g.deadline IS NOT NULL
               AND g.saved_amount < g.target_amount
               AND g.deadline BETWEEN $1 AND $2`,
            [today, istAddDays(today, 7)]
        );

        for (const g of goals) {
            try {
                const daysLeft = istDaysBetween(today, calendarDateStr(g.deadline));
                const remaining = parseFloat(g.target_amount) - parseFloat(g.saved_amount);
                const alertKey = `goal_deadline:${g.id}:${g.deadline}`;
                await notifyOnce(g.user_id, alertKey, {
                    title: 'Goal Deadline Coming Up! ⏰',
                    body: `Your "${g.name}" deadline is in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}! You're just ₹${remaining.toLocaleString('en-IN', { maximumFractionDigits: 0 })} away — you've absolutely got this! 💪`,
                    data: { type: 'goal_deadline', goal_id: String(g.id) },
                });
            } catch (err) {
                console.error(`[Cron:GoalDeadline] goal ${g.id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:GoalDeadline] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: personal loan due date approaching — daily 9am ───────────────────
cron.schedule('0 9 * * *', runExclusive(pool, 'loan-due-alert', async () => {
    try {
        const today = istDateStr();
        const { rows: loans } = await pool.query(
            `SELECT pl.*, COALESCE(r.repaid_amount, 0) AS repaid_amount,
                    pl.principal_amount - COALESCE(r.repaid_amount, 0) AS outstanding_amount
             FROM personal_loans pl
             LEFT JOIN (
                 SELECT loan_id, SUM(amount) AS repaid_amount
                 FROM personal_loan_repayments GROUP BY loan_id
             ) r ON r.loan_id = pl.id
             WHERE pl.user_id IN (${ALERTABLE_USER_IDS_SQL})
               AND pl.due_date IS NOT NULL
               AND pl.written_off_at IS NULL
               AND pl.due_date BETWEEN $1 AND $2`,
            [today, istAddDays(today, 3)]
        );

        for (const loan of loans) {
            try {
                const outstanding = parseFloat(loan.outstanding_amount);
                if (outstanding <= 0) continue;
                const daysLeft = istDaysBetween(today, calendarDateStr(loan.due_date));
                const alertKey = `personal_loan_due:${loan.id}:${loan.due_date}`;
                const verb = loan.direction === 'lent' ? 'owes you' : 'you owe';
                await notifyOnce(loan.user_id, alertKey, {
                    title: 'Personal Loan Due Soon',
                    body: `${loan.counterparty_name} ${verb} ₹${outstanding.toLocaleString('en-IN')}, due in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}.`,
                    data: { type: 'personal_loan_due', loan_id: String(loan.id) },
                });
            } catch (err) {
                console.error(`[Cron:PersonalLoanDue] loan ${loan.id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:PersonalLoanDue] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: credit card bill due within 3 days, or 1-3 days overdue,
// and unpaid — daily 9am IST ──────────────────────────────────────────────────
cron.schedule('0 9 * * *', runExclusive(pool, 'card-due-overdue-alert', async () => {
    try {
        const today = istDateStr();
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const cards = await fetchCreditCardsWithCycleBreakdown(pool, user_id);
                // Due-window / overdue filters first, so the payments query
                // only runs on the few days each cycle a card is about to be
                // (or has just gone past) due.
                const dueCards = cards.filter(c => isCardInDueWindow(c, today));
                const overdueCards = cards.filter(c => isCardOverdue(c, today));
                if (!dueCards.length && !overdueCards.length) continue;

                const paidByCard = new Map();
                for (const card of [...dueCards, ...overdueCards]) {
                    paidByCard.set(card.id, await fetchCardPaymentsSince(pool, user_id, card.id, card.last_statement_close_date));
                }

                const alerts = [
                    ...buildCardDueAlerts(dueCards, paidByCard, today),
                    ...buildCardOverdueAlerts(overdueCards, paidByCard, today),
                ];
                for (const alert of alerts) {
                    await notifyOnce(user_id, alert.alertKey, {
                        title: alert.title,
                        body: alert.body,
                        data: alert.data,
                    });
                }
            } catch (err) {
                console.error(`[Cron:CardDue] user ${user_id} failed:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:CardDue] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: no goal contributions in 2+ weeks — daily 10am ────────────────────
cron.schedule('0 10 * * *', runExclusive(pool, 'goal-stalled-alert', async () => {
    try {
        const { rows: goals } = await pool.query(
            `SELECT g.*
             FROM savings_goals g
             WHERE g.user_id IN (${ALERTABLE_USER_IDS_SQL})
               AND g.saved_amount < g.target_amount
               AND g.updated_at < NOW() - INTERVAL '14 days'`
        );

        for (const g of goals) {
            try {
                const alertKey = `goal_inactive:${g.id}:${istDateStr().slice(0, 7)}`;
                await notifyOnce(g.user_id, alertKey, {
                    title: "Your Goal Misses You! 🌱",
                    body: `Your "${g.name}" goal hasn't had any love in a while. Even a small top-up keeps the momentum going — every rupee counts! 😊`,
                    data: { type: 'goal_inactive', goal_id: String(g.id) },
                });
            } catch (err) {
                console.error(`[Cron:GoalInactive] goal ${g.id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:GoalInactive] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: salary not received check — daily 9am, sends only 3rd–8th ─────────
cron.schedule('30 9 * * *', runExclusive(pool, 'salary-not-received', async () => {
    try {
        const dayOfMonth = istDayOfMonth();
        if (dayOfMonth < 3 || dayOfMonth > 8) return;

        const monthStart = istMonthStart();
        const today = istDateStr();
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const alertKey = `salary_missing:${today.slice(0, 7)}`;

                // Check if any large income (>₹5000) logged this month
                const { rows } = await pool.query(
                    `SELECT 1 FROM transactions
                     WHERE user_id=$1 AND type='income' AND amount > 5000 AND date BETWEEN $2 AND $3 LIMIT 1`,
                    [user_id, monthStart, today]
                );
                if (rows.length) continue;

                await notifyOnce(user_id, alertKey, {
                    title: "Salary Landed Yet? 👀",
                    body: "We haven't seen any income logged this month. Just checking — all good? Don't forget to log it when it arrives! 😊",
                    data: { type: 'salary_reminder' },
                });
            } catch (err) {
                console.error(`[Cron:Salary] user ${user_id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:Salary] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: upcoming bills total — every Monday at 9am ────────────────────────
cron.schedule('0 9 * * 1', runExclusive(pool, 'upcoming-bills-weekly', async () => {
    console.log('[Cron] Sending upcoming bills weekly total...');
    try {
        const today = istDateStr();
        const in7 = istAddDays(today, 7);
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const alertKey = `bills_week:${today}`;

                const { rows } = await pool.query(
                    `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount),0) AS total
                     FROM recurring_transactions
                     WHERE user_id=$1 AND is_active=true AND next_due_date BETWEEN $2 AND $3`,
                    [user_id, today, in7]
                );
                const total = parseFloat(rows[0]?.total || 0);
                const cnt = parseInt(rows[0]?.cnt || 0);
                if (cnt === 0) continue;

                await notifyOnce(user_id, alertKey, {
                    title: 'Bills Due This Week 📅',
                    body: `You've got ${cnt} bill${cnt !== 1 ? 's' : ''} totalling ₹${total.toLocaleString('en-IN', { maximumFractionDigits: 0 })} due this week. Stay ready! 💪`,
                    data: { type: 'weekly_bills' },
                });
            } catch (err) {
                console.error(`[Cron:WeeklyBills] user ${user_id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:WeeklyBills] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: weekly AI briefing — every Monday at 8am IST ──────────────────────
cron.schedule('0 8 * * 1', runExclusive(pool, 'weekly-briefings', async () => {
    console.log('[Cron] Generating weekly briefings...');
    let success = 0, failed = 0, skipped = 0;
    try {
        const weekOf = aiRoutes.mondayOf();
        // Scope to users active in the last 7 days (logged a transaction or opened
        // a briefing) — this is a weekly summary, not a same-day refresh, so a wider
        // window than the intraday cron's 2 days is appropriate. Not gated on FCM
        // token possession: generateWeeklyBriefing() always stores the briefing row
        // (read via GET /briefing/latest) and only conditionally sends the push, so a
        // user without a token still benefits from having it generated.
        const { rows: users } = await pool.query(
            `SELECT id AS user_id FROM users u
             WHERE EXISTS (
                 SELECT 1 FROM transactions t WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '7 days'
             ) OR EXISTS (
                 SELECT 1 FROM daily_briefings b WHERE b.user_id = u.id AND b.opened_at > NOW() - INTERVAL '7 days'
             )`
        );

        for (const { user_id } of users) {
            try {
                const { rows: existing } = await pool.query(
                    `SELECT 1 FROM briefings WHERE user_id=$1 AND week_of=$2`,
                    [user_id, weekOf]
                );
                if (existing.length) { skipped++; continue; }

                await aiRoutes.generateWeeklyBriefing(user_id);
                success++;
            } catch (err) {
                failed++;
                console.error(`[Cron:Briefing] user ${user_id}:`, err.message);
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        console.log(`[Cron:Briefing] done — success: ${success}, skipped: ${skipped}, failed: ${failed}`);
    } catch (err) {
        console.error('[Cron:Briefing] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: daily brief intraday refresh — every 3h (9am/12pm/3pm/6pm IST), silent ──
// Keeps the dashboard's daily brief content fresh through the day. No push —
// the 9pm job below is the only one that notifies.
cron.schedule('0 9,12,15,18 * * *', runExclusive(pool, 'daily-brief-intraday', async () => {
    console.log('[Cron] Refreshing daily briefs (intraday)...');
    let success = 0, failed = 0;
    try {
        // Scope to users active in the last 2 days (logged a transaction or opened
        // a daily brief) — skips the AI cost for accounts nobody is looking at.
        const { rows: users } = await pool.query(
            `SELECT id AS user_id FROM users u
             WHERE EXISTS (
                 SELECT 1 FROM transactions t WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '2 days'
             ) OR EXISTS (
                 SELECT 1 FROM daily_briefings b WHERE b.user_id = u.id AND b.opened_at > NOW() - INTERVAL '2 days'
             )`
        );

        for (const { user_id } of users) {
            try {
                await aiRoutes.generateDailyBriefing(user_id, { sendPush: false });
                success++;
            } catch (err) {
                failed++;
                console.error(`[Cron:DailyBriefRefresh] user ${user_id}:`, err.message);
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        console.log(`[Cron:DailyBriefRefresh] done — success: ${success}, failed: ${failed}`);
    } catch (err) {
        console.error('[Cron:DailyBriefRefresh] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: daily opportunity detection — 7am IST ─────────────────────────────
// Moves the expensive multi-detector scan (10 detectors, ~10 queries even
// after dedup) off the dashboard's request path -- opportunities like idle
// cash or a high-interest card don't need to be recomputed on every single
// page open. The dashboard now reads the already-detected list via
// GET /api/ai/opportunities (one cheap SELECT) instead of triggering a fresh
// POST /detect synchronously on every visit.
cron.schedule('0 7 * * *', runExclusive(pool, 'opportunity-detection', async () => {
    console.log('[Cron] Detecting opportunities...');
    let success = 0, failed = 0;
    try {
        const { rows: users } = await pool.query(
            `SELECT id AS user_id FROM users u
             WHERE EXISTS (
                 SELECT 1 FROM transactions t WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '2 days'
             ) OR EXISTS (
                 SELECT 1 FROM daily_briefings b WHERE b.user_id = u.id AND b.opened_at > NOW() - INTERVAL '2 days'
             )`
        );

        for (const { user_id } of users) {
            try {
                const detected = await opportunitiesRoutes.detectOpportunities(user_id);
                await opportunitiesRoutes.saveOpportunities(user_id, detected);
                success++;
            } catch (err) {
                failed++;
                console.error(`[Cron:Opportunities] user ${user_id}:`, err.message);
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        console.log(`[Cron:Opportunities] done — success: ${success}, failed: ${failed}`);
    } catch (err) {
        console.error('[Cron:Opportunities] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: daily AI briefing — every day at 9pm IST ───────────────────────────
cron.schedule('0 21 * * *', runExclusive(pool, 'daily-briefings', async () => {
    console.log('[Cron] Generating daily briefings...');
    let success = 0, failed = 0, skipped = 0;
    try {
        // Must agree with ai.js's own dateStr() (IST-based) -- this cron looks up
        // today's daily_briefings row by brief_date, so a mismatched day boundary
        // here would make it check push_sent_at against the wrong day's row.
        const today = aiRoutes.dateStr(new Date());
        // Scope to users active in the last 7 days (logged a transaction or opened
        // a briefing) — this is a daily summary notification, not a same-day refresh,
        // so a wider window than the intraday cron's 2 days is appropriate. Not gated
        // on FCM token possession: generateDailyBriefing() always stores the briefing
        // row (read via GET /briefing/daily/latest) and only conditionally sends the
        // push, so a user without a token still benefits from having it generated.
        const { rows: users } = await pool.query(
            `SELECT id AS user_id FROM users u
             WHERE EXISTS (
                 SELECT 1 FROM transactions t WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '7 days'
             ) OR EXISTS (
                 SELECT 1 FROM daily_briefings b WHERE b.user_id = u.id AND b.opened_at > NOW() - INTERVAL '7 days'
             )`
        );

        for (const { user_id } of users) {
            try {
                const { rows: existing } = await pool.query(
                    `SELECT push_sent_at FROM daily_briefings WHERE user_id=$1 AND brief_date=$2`,
                    [user_id, today]
                );
                if (existing[0]?.push_sent_at) { skipped++; continue; }

                await aiRoutes.generateDailyBriefing(user_id);
                success++;
            } catch (err) {
                failed++;
                console.error(`[Cron:DailyBrief] user ${user_id}:`, err.message);
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        console.log(`[Cron:DailyBrief] done — success: ${success}, skipped: ${skipped}, failed: ${failed}`);
    } catch (err) {
        console.error('[Cron:DailyBrief] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: daily mutual fund NAV refresh — 9:30pm IST ─────────────────────────
cron.schedule('30 21 * * *', runExclusive(pool, 'mf-nav-refresh', async () => {
    console.log('[Cron] Refreshing mutual fund NAVs...');
    let updated = 0, failed = 0;
    try {
        const { rows: schemes } = await pool.query(
            `SELECT DISTINCT scheme_code FROM investments WHERE scheme_code IS NOT NULL AND type = 'mutual_fund'`
        );
        for (const { scheme_code } of schemes) {
            try {
                const nav = await getLatestNav(scheme_code);
                if (!nav) { failed++; continue; }
                const result = await pool.query(
                    `UPDATE investments
                     SET current_nav_or_price = $1, last_price_updated_at = NOW(), price_source = 'mfapi', updated_at = NOW()
                     WHERE scheme_code = $2 AND type = 'mutual_fund'`,
                    [nav.nav, scheme_code]
                );
                updated += result.rowCount;
            } catch (err) {
                failed++;
                console.error(`[Cron] NAV refresh failed for scheme ${scheme_code}:`, err.message);
            }
        }
        console.log(`[Cron] NAV refresh complete: ${updated} rows updated across schemes, ${failed} scheme lookups failed.`);
    } catch (err) {
        console.error('[Cron] NAV refresh job failed:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: weekend spending spike — Sunday 8pm ────────────────────────────────
cron.schedule('0 20 * * 0', runExclusive(pool, 'weekend-spend-spike', async () => {
    console.log('[Cron] Checking weekend spending spike...');
    try {
        const sunday = istDateStr();
        const saturday = istAddDays(sunday, -1);
        const monday = istAddDays(sunday, -6);
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const alertKey = `weekend_spike:${sunday}`;

                const [{ rows: [wknd] }, { rows: [wkday] }] = await Promise.all([
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
                         WHERE user_id=$1 AND type='expense' AND date IN ($2,$3)`,
                        [user_id, saturday, sunday]
                    ),
                    pool.query(
                        `SELECT COALESCE(SUM(amount),0)/5.0 AS daily_avg FROM transactions
                         WHERE user_id=$1 AND type='expense' AND date BETWEEN $2 AND $3`,
                        [user_id, monday, saturday]
                    ),
                ]);

                const weekendTotal = parseFloat(wknd.total);
                const weekdayAvg = parseFloat(wkday.daily_avg);
                if (weekendTotal < 500 || weekdayAvg === 0) continue;
                const pct = Math.round((weekendTotal / (weekdayAvg * 2)) * 100);
                if (pct < 150) continue; // only notify if weekend spend is 50%+ higher than expected

                await notifyOnce(user_id, alertKey, {
                    title: 'Big Weekend? 🛍️',
                    body: `You spent ₹${weekendTotal.toLocaleString('en-IN', { maximumFractionDigits: 0 })} this weekend — ${pct}% of your typical 2-day spend. No judgment, just keeping you in the loop! 😄`,
                    data: { type: 'weekend_spike' },
                });
            } catch (err) {
                console.error(`[Cron:WeekendSpike] user ${user_id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:WeekendSpike] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });

// ─── Cron: day-of-week spending pattern — Sunday 7am ─────────────────────────
cron.schedule('0 7 * * 0', runExclusive(pool, 'day-of-week-patterns', async () => {
    console.log('[Cron] Analyzing day-of-week spending patterns...');
    try {
        const userIds = await fetchAlertableUserIds(pool);

        for (const user_id of userIds) {
            try {
                const today = istDateStr();
                const alertKey = `day_pattern:${today.slice(0, 7)}`;

                const { rows } = await pool.query(
                    `SELECT EXTRACT(DOW FROM date) AS dow,
                            AVG(daily_total) AS avg_spend
                     FROM (
                       SELECT date, SUM(amount) AS daily_total
                       FROM transactions
                       WHERE user_id=$1 AND type='expense'
                         AND date >= $2
                       GROUP BY date
                     ) daily
                     GROUP BY dow
                     ORDER BY avg_spend DESC`,
                    [user_id, istAddDays(today, -56)]
                );

                if (rows.length < 4) continue; // not enough data
                const topDow = parseInt(rows[0].dow);
                const topAvg = parseFloat(rows[0].avg_spend);
                const overallAvg = rows.reduce((s, r) => s + parseFloat(r.avg_spend), 0) / rows.length;
                if (topAvg < overallAvg * 1.4) continue; // not a significant pattern

                const days = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
                await notifyOnce(user_id, alertKey, {
                    title: 'Spending Pattern Spotted 📈',
                    body: `Fun fact: you tend to spend the most on ${days[topDow]}! Something to keep in mind this week — a little awareness goes a long way 😊`,
                    data: { type: 'day_pattern', dow: String(topDow) },
                });
            } catch (err) {
                console.error(`[Cron:DayPattern] user ${user_id}:`, err.message);
            }
        }
    } catch (err) {
        console.error('[Cron:DayPattern] fatal:', err.message);
    }
}), { timezone: 'Asia/Kolkata' });
