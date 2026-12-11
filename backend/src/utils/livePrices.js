// Live prices for stocks (Yahoo Finance, unofficial) and crypto (CoinGecko).
// A holding is matched by its ticker; no ticker, or no quote, leaves the typed price alone.
const { round4 } = require('./investmentLedger');

const TIMEOUT_MS = 6000;
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; FinTrack price refresh)' };

// shortcut: a few well-known symbols; anything else is tried as a CoinGecko id (e.g. "chainlink"). Add a search lookup if users hit misses.
const CRYPTO_IDS = {
    btc: 'bitcoin', eth: 'ethereum', sol: 'solana', xrp: 'ripple', doge: 'dogecoin', ada: 'cardano', bnb: 'binancecoin',
    usdt: 'tether', usdc: 'usd-coin', matic: 'matic-network', pol: 'polygon-ecosystem-token', dot: 'polkadot',
    ltc: 'litecoin', shib: 'shiba-inu', trx: 'tron', avax: 'avalanche-2', link: 'chainlink',
};

const timed = (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
const good = n => Number.isFinite(n) && n > 0 && n < 1e11;

// "RELIANCE" -> "RELIANCE.NS"; a symbol that already names an exchange (TCS.BO) is kept.
function yahooSymbol(ticker) {
    const t = String(ticker).trim().toUpperCase();
    return t.includes('.') || t.startsWith('^') ? t : `${t}.NS`;
}
const coinId = ticker => { const t = String(ticker).trim().toLowerCase(); return CRYPTO_IDS[t] || t; };

// symbol -> rupee price, only for the symbols that answered.
async function stockPrices(symbols) {
    const out = new Map();
    for (let i = 0; i < symbols.length; i += 5) {
        await Promise.all(symbols.slice(i, i + 5).map(async sym => {
            try {
                const res = await timed(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`, { headers: UA });
                if (!res.ok) return;
                const meta = (await res.json())?.chart?.result?.[0]?.meta;
                const price = Number(meta?.regularMarketPrice);
                if (good(price) && (!meta.currency || meta.currency === 'INR')) out.set(sym, price);
            } catch (err) { console.warn(`[LivePrices] ${sym}:`, err.message); }
        }));
    }
    return out;
}

// coin id -> rupee price.
async function cryptoPrices(ids) {
    const out = new Map();
    if (!ids.length) return out;
    try {
        const res = await timed(`https://api.coingecko.com/api/v3/simple/price?ids=${ids.map(encodeURIComponent).join(',')}&vs_currencies=inr`, { headers: UA });
        if (!res.ok) return out;
        const json = await res.json();
        for (const id of ids) if (good(Number(json?.[id]?.inr))) out.set(id, Number(json[id].inr));
    } catch (err) { console.warn('[LivePrices] crypto:', err.message); }
    return out;
}

// NSE/BSE trade Mon-Fri, roughly 9:15-15:30 IST.
function isMarketHoursIST(now = new Date()) {
    const ist = new Date(now.getTime() + 5.5 * 3600e3);
    const day = ist.getUTCDay(), h = ist.getUTCHours();
    return day >= 1 && day <= 5 && h >= 9 && h < 16;
}

// Refreshes stock and crypto holdings (one user's, or everyone's). maxAgeMs skips
// holdings priced more recently than that. Returns how many rows changed.
async function refreshLivePrices(pool, { userId = null, stocks = true, crypto = true, maxAgeMs = 0 } = {}) {
    const types = [stocks && 'stock', crypto && 'crypto'].filter(Boolean);
    if (!types.length) return { updated: 0 };
    const { rows } = await pool.query(
        `SELECT id, type, ticker_or_folio FROM investments
         WHERE units > 0 AND type = ANY($1) AND NULLIF(TRIM(ticker_or_folio), '') IS NOT NULL
           AND ($2::uuid IS NULL OR user_id = $2)
           AND ($3::int <= 0 OR last_price_updated_at IS NULL OR last_price_updated_at < NOW() - make_interval(secs => $3::int / 1000))`,
        [types, userId, Math.round(maxAgeMs)]
    );
    const keyOf = r => (r.type === 'stock' ? yahooSymbol(r.ticker_or_folio) : coinId(r.ticker_or_folio));
    const stockKeys = [...new Set(rows.filter(r => r.type === 'stock').map(keyOf))];
    const coinKeys = [...new Set(rows.filter(r => r.type === 'crypto').map(keyOf))];
    const [stockQ, coinQ] = await Promise.all([stockPrices(stockKeys), cryptoPrices(coinKeys)]);

    let updated = 0;
    for (const r of rows) {
        const price = (r.type === 'stock' ? stockQ : coinQ).get(keyOf(r));
        if (price === undefined) continue;
        const res = await pool.query(
            `UPDATE investments SET current_nav_or_price = $1, last_price_updated_at = NOW(), price_source = $2, updated_at = NOW() WHERE id = $3`,
            [round4(price), r.type === 'stock' ? 'yahoo' : 'coingecko', r.id]
        );
        updated += res.rowCount;
    }
    return { updated };
}

module.exports = { refreshLivePrices, isMarketHoursIST, yahooSymbol, coinId, stockPrices, cryptoPrices };
