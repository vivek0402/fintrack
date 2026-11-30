const jwt = require('jsonwebtoken');
const { ipKeyGenerator } = require('express-rate-limit');

/**
 * The real client IP. On Render every request arrives through Cloudflare and
 * then Render's load balancer, so with `trust proxy` = 1 `req.ip` is a proxy
 * address shared by many users (one client was seen spread over ~3 rotating
 * addresses). Cloudflare sets CF-Connecting-IP itself, overwriting anything a
 * client sends, so it is the trustworthy source when present; anywhere else
 * (local dev, tests) fall back to `req.ip`.
 */
function clientIp(req) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return cf.trim();
    return req.ip;
}

/** Key by client IP (IPv6 grouped to a subnet by express-rate-limit). */
function ipKey(req) {
    return ipKeyGenerator(clientIp(req));
}

/**
 * Rate-limit key: the user's id when the request carries a token we signed,
 * else the client IP. Keying by user means one person's app (which fans out
 * dozens of reads per screen) can't exhaust a budget shared with everyone
 * else behind the same IP, and vice versa.
 *
 * Expiry is deliberately ignored here: the signature still proves who the
 * user is, and an idle app's first burst of calls all carry an expired token.
 * Keying those by IP put every returning user into the same few shared
 * buckets. (Expired tokens are turned away with a 401 by rejectExpiredToken
 * before the limiter anyway; this is the second line.)
 */
function userOrIpKey(prefix) {
    return (req) => {
        const auth = req.headers['authorization'];
        if (auth && auth.startsWith('Bearer ')) {
            try {
                const decoded = jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET, {
                    algorithms: ['HS256'],
                    ignoreExpiration: true,
                });
                if (decoded && decoded.id !== undefined) return `${prefix}:user:${decoded.id}`;
            } catch { /* fall through to IP */ }
        }
        return ipKey(req);
    };
}

/**
 * Answer an expired (but genuinely ours) access token with 401 before any
 * rate limiter runs. The client only refreshes its token on a 401; if a
 * limiter answered 429 first, the app retried with the same expired token,
 * never refreshed, and stayed stuck on "Too many requests".
 */
function rejectExpiredToken(req, res, next) {
    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('Bearer ')) return next();
    try {
        jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET, { algorithms: ['HS256'] });
    } catch (err) {
        if (err && err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Invalid or expired token.' });
        }
        // Malformed or forged tokens are left to the route's own auth check.
    }
    return next();
}

module.exports = { userOrIpKey, ipKey, clientIp, rejectExpiredToken };
