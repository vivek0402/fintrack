jest.mock('../src/db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));
const { refreshLivePrices, isMarketHoursIST, yahooSymbol, coinId } = require('../src/utils/livePrices');

const reply = body => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

afterEach(() => { delete global.fetch; });

test('symbols map to the right feed names', () => {
    expect(yahooSymbol('reliance')).toBe('RELIANCE.NS');
    expect(yahooSymbol('TCS.BO')).toBe('TCS.BO');
    expect(coinId('BTC')).toBe('bitcoin');
    expect(coinId('chainlink')).toBe('chainlink');
});

test('market hours are Mon-Fri 9-16 IST', () => {
    expect(isMarketHoursIST(new Date('2026-12-11T05:00:00Z'))).toBe(true);  // Fri 10:30 IST
    expect(isMarketHoursIST(new Date('2026-12-11T11:00:00Z'))).toBe(false); // Fri 16:30 IST
    expect(isMarketHoursIST(new Date('2026-12-12T05:00:00Z'))).toBe(false); // Saturday
});

test('reprices what answers, leaves a failed quote alone', async () => {
    const pool = { query: jest.fn() };
    pool.query.mockResolvedValueOnce({ rows: [
        { id: 'a', type: 'stock', ticker_or_folio: 'RELIANCE' },
        { id: 'b', type: 'stock', ticker_or_folio: 'NOPE' },
        { id: 'c', type: 'crypto', ticker_or_folio: 'BTC' },
    ] }).mockResolvedValue({ rowCount: 1 });
    global.fetch = jest.fn(url => {
        if (url.includes('RELIANCE.NS')) return reply({ chart: { result: [{ meta: { regularMarketPrice: 1250.5, currency: 'INR' } }] } });
        if (url.includes('NOPE.NS')) return Promise.resolve({ ok: false });
        return reply({ bitcoin: { inr: 7500000 } });
    });
    const out = await refreshLivePrices(pool, { maxAgeMs: 0 });
    expect(out.updated).toBe(2);
    const updates = pool.query.mock.calls.slice(1).map(c => c[1]);
    expect(updates).toEqual([[1250.5, 'yahoo', 'a'], [7500000, 'coingecko', 'c']]);
});

test('a non-rupee quote is ignored', async () => {
    const pool = { query: jest.fn().mockResolvedValueOnce({ rows: [{ id: 'a', type: 'stock', ticker_or_folio: 'AAPL' }] }) };
    global.fetch = jest.fn(() => reply({ chart: { result: [{ meta: { regularMarketPrice: 190, currency: 'USD' } }] } }));
    expect((await refreshLivePrices(pool)).updated).toBe(0);
});
