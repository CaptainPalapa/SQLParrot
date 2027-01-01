// ABOUTME: Access keys for AI agents and scripts: generating, hashing, and what they may call
// ABOUTME: A key only works with snapshots in the groups it was given, and with databases it created

const crypto = require('crypto');

const PREFIX = 'sqlp_';

const generateAccessKey = () => PREFIX + crypto.randomBytes(32).toString('base64url');

// The key is 256 random bits, so a fast hash is enough; bcrypt is for guessable passwords
const hashAccessKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

/** The access key on a request, or null when it carries none. */
function readAccessKey(req) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  return match && match[1].startsWith(PREFIX) ? match[1] : null;
}

// Everything not listed here is refused, so a new endpoint is closed to keys by default
const ALLOWED = [
  { method: 'GET', path: /^\/api\/health\/?$/i },
  { method: 'GET', path: /^\/api\/groups\/?$/i },
  { method: 'GET', path: /^\/api\/groups\/([^/]+)\/status\/?$/i, scope: 'group' },
  { method: 'GET', path: /^\/api\/groups\/([^/]+)\/snapshots\/?$/i, scope: 'group' },
  { method: 'POST', path: /^\/api\/groups\/([^/]+)\/snapshots\/?$/i, scope: 'group' },
  { method: 'DELETE', path: /^\/api\/snapshots\/([^/]+)\/?$/i, scope: 'snapshot' },
  { method: 'GET', path: /^\/api\/snapshots\/([^/]+)\/check-external\/?$/i, scope: 'snapshot' },
  { method: 'POST', path: /^\/api\/snapshots\/([^/]+)\/rollback\/?$/i, scope: 'snapshot' },
  // These two also need the key's permission to create databases, which their handlers check
  { method: 'POST', path: /^\/api\/created-groups\/?$/i },
  { method: 'DELETE', path: /^\/api\/created-groups\/([^/]+)\/?$/i, scope: 'group' },
];

/** What a request asks for: null if keys may never make it, else { scope, id }. */
function matchAllowedRequest(method, path) {
  for (const rule of ALLOWED) {
    const match = rule.method === method && rule.path.exec(path);
    if (!match) continue;
    try {
      return { scope: rule.scope || null, id: match[1] === undefined ? null : decodeURIComponent(match[1]) };
    } catch (error) {
      return null; // malformed escape sequence
    }
  }
  return null;
}

module.exports = { generateAccessKey, hashAccessKey, readAccessKey, matchAllowedRequest };
