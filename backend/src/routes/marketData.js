const express = require('express');
const auth = require('../middleware/auth');
const { searchSchemes, getLatestNav } = require('../utils/marketData');
const { refreshLivePrices } = require('../utils/livePrices');
const router = express.Router();

router.use(auth);

// GET /api/market-data/mf/search?q=axis+bluechip
router.get('/mf/search', async (req, res) => {
    const { q } = req.query;
    const results = await searchSchemes(q || '');
    res.json({
        results: results.map(r => ({ schemeCode: String(r.schemeCode), schemeName: r.schemeName })),
    });
});

// GET /api/market-data/mf/:schemeCode/nav
router.get('/mf/:schemeCode/nav', async (req, res) => {
    const nav = await getLatestNav(req.params.schemeCode);
    if (!nav) return res.status(404).json({ error: 'NAV not available for this scheme right now.' });
    res.json({ nav });
});

// POST /api/market-data/refresh-prices -- reprices the caller's stocks and crypto.
// Holdings priced in the last 2 minutes are skipped, so repeated opens cost nothing upstream.
router.post('/refresh-prices', async (req, res) => {
    try {
        res.json(await refreshLivePrices(require('../db/pool'), { userId: req.user.id, maxAgeMs: 120000 }));
    } catch (err) {
        console.error('[MarketData] refresh-prices:', err.message);
        res.status(500).json({ error: 'Server error.' });
    }
});

module.exports = router;
