const { Pool } = require('pg');
require('dotenv').config();

const poolMax = parseInt(process.env.PG_POOL_MAX, 10);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production'
        ? { rejectUnauthorized: false }
        : false,
    // Keep instances x max under the Supabase pooler's connection limit (min 2: the migration runner may hold one).
    max: poolMax >= 2 ? poolMax : 10,
    keepAlive: true, // half-open sessions holding the migration lock die sooner
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
});

// Log once per pool lifecycle, not per connection
let connected = false;
pool.on('connect', () => {
    if (!connected) {
        console.log('✅ Connected to PostgreSQL');
        connected = true;
    }
});

pool.on('error', (err) => {
    console.error('❌ PostgreSQL pool error:', err.message);
});

module.exports = pool;