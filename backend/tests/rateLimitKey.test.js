const jwt = require('jsonwebtoken');
const { userOrIpKey, ipKey, clientIp, rejectExpiredToken } = require('../src/middleware/rateLimitKey');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const reqWith = (headers, ip = '203.0.113.7') => ({ headers, ip });
const sign = (payload, opts = {}) => jwt.sign(payload, process.env.JWT_SECRET, { algorithm: 'HS256', ...opts });
const expired = (id) => sign({ id, exp: Math.floor(Date.now() / 1000) - 60 });

describe('userOrIpKey', () => {
    const key = userOrIpKey('api');

    it('keys a signed-in request by user id, not IP', () => {
        expect(key(reqWith({ authorization: `Bearer ${sign({ id: 42 })}` }))).toBe('api:user:42');
    });

    it('gives two users behind the same IP separate buckets', () => {
        expect(key(reqWith({ authorization: `Bearer ${sign({ id: 1 })}` })))
            .not.toBe(key(reqWith({ authorization: `Bearer ${sign({ id: 2 })}` })));
    });

    it('keys an expired but genuine token by its user, not the shared proxy IP', () => {
        expect(key(reqWith({ authorization: `Bearer ${expired(7)}` }))).toBe('api:user:7');
    });

    it('does not trust a token signed with another secret', () => {
        const forged = jwt.sign({ id: 7 }, 'not-our-secret', { algorithm: 'HS256' });
        expect(key(reqWith({ authorization: `Bearer ${forged}` }))).toBe('203.0.113.7');
    });

    it('falls back to the client IP string for signed-out or bad tokens', () => {
        expect(key(reqWith({}))).toBe('203.0.113.7');
        expect(key(reqWith({ authorization: 'Bearer nope' }, '198.51.100.9'))).toBe('198.51.100.9');
        expect(key(reqWith({}, '198.51.100.9'))).not.toBe(key(reqWith({})));
    });
});

describe('clientIp / ipKey', () => {
    it('prefers the CF-Connecting-IP Cloudflare sets over the proxy address in req.ip', () => {
        const req = reqWith({ 'cf-connecting-ip': '198.51.100.20' }, '172.70.1.1');
        expect(clientIp(req)).toBe('198.51.100.20');
        expect(ipKey(req)).toBe('198.51.100.20');
    });

    it('gives two users behind the same proxy address separate keys', () => {
        const a = reqWith({ 'cf-connecting-ip': '198.51.100.20' }, '172.70.1.1');
        const b = reqWith({ 'cf-connecting-ip': '198.51.100.21' }, '172.70.1.1');
        expect(ipKey(a)).not.toBe(ipKey(b));
    });

    it('falls back to req.ip without the header (local dev, tests)', () => {
        expect(clientIp(reqWith({}, '203.0.113.9'))).toBe('203.0.113.9');
    });
});

describe('rejectExpiredToken', () => {
    const run = (headers) => {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
        const next = jest.fn();
        rejectExpiredToken({ headers }, res, next);
        return { res, next };
    };

    it('answers an expired token with 401 so the client refreshes instead of hitting a limiter', () => {
        const { res, next } = run({ authorization: `Bearer ${expired(3)}` });
        expect(res.status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
    });

    it('passes valid, missing and malformed tokens through', () => {
        for (const headers of [{ authorization: `Bearer ${sign({ id: 3 })}` }, {}, { authorization: 'Bearer junk' }]) {
            const { res, next } = run(headers);
            expect(next).toHaveBeenCalledTimes(1);
            expect(res.status).not.toHaveBeenCalled();
        }
    });
});
