const {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} = require('node:crypto');
const { promisify } = require('node:util');
const { gzip } = require('node:zlib');
const payload = require('./payload.json');

const deriveReportKey = promisify(scrypt);
const compress = promisify(gzip);
const hostname = 'reports.zubrex.zb-review-2026-12-09-r04.samvidalabs.com';
const origin = `https://${hostname}`;
const signOutDestination = 'https://samvidalabs.com/';
const functionPath = '/.netlify/functions/zubrex-report';
const sessionCookieName = '__Host-zubrex-report';
const sessionLifetime = 4 * 60 * 60;
const sessionContext = Buffer.from(`${hostname}\0session-v1`);
const reportSalt = Buffer.from(payload.salt, 'base64');
const passwordProof = Buffer.from(payload.verification, 'base64');
const publicHeaders = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Netlify-CDN-Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Same-origin form POSTs need a usable Origin header for login and logout.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function reply(statusCode, body = '', headers = {}) {
  return { statusCode, headers: { ...publicHeaders, ...headers }, body };
}

function redirect(location, headers = {}) {
  return reply(303, '', { Location: location, ...headers });
}

function loginPage(headOnly, invalid = false) {
  const message = invalid ? '<p role="alert">Check your username and password.</p>' : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zubrex client review | Samvida Labs</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#eef2f6;color:#182331;font:16px/1.5 system-ui,sans-serif}
  main{width:min(24rem,calc(100% - 5rem));padding:2rem;background:#fff;border:1px solid #d9e1ea;border-radius:14px}
  h1{margin:0 0 .5rem;font-size:1.6rem} p{margin:.5rem 0 1.25rem} label{display:block;margin:.8rem 0 .3rem;font-weight:600}
  input,button{box-sizing:border-box;width:100%;padding:.65rem;font:inherit;border:1px solid #65748a;border-radius:6px}
  button{margin-top:1.2rem;border-color:#173452;background:#173452;color:white;font-weight:650;cursor:pointer}
</style>
</head>
<body><main>
<h1>Zubrex client review</h1>
<p>Sign in with the credentials from the email.</p>
${message}
<form method="post" action="/login">
<label for="username">Username</label>
<input id="username" name="username" autocomplete="username" required maxlength="128">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="1024">
<button type="submit">Sign in</button>
</form>
</main></body></html>`;
  return reply(invalid ? 401 : 200, headOnly ? '' : html, {
    'Content-Type': 'text/html; charset=utf-8',
  });
}

function getHeader(event, name) {
  return event.headers?.[name] ?? event.headers?.[name.toLowerCase()] ?? '';
}

function requestPath(event) {
  const publicUrl = event.rawUrl ? new URL(event.rawUrl) : null;
  const host = getHeader(event, 'Host') || publicUrl?.host;
  if (host?.toLowerCase() !== hostname) return null;

  const path = decodeURIComponent(publicUrl?.pathname || event.path || '/');
  if (path === functionPath) return '/';
  if (path.startsWith(`${functionPath}/`)) return path.slice(functionPath.length);
  return path;
}

function sessionSealKey() {
  const secret = process.env.ZUBREX_REPORT_SESSION_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('Session configuration unavailable');
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), sessionContext, 32));
}

function cookie(value, age) {
  return `${sessionCookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
}

function createSession(reportKey) {
  const data = Buffer.alloc(40);
  const expiresAt = Math.floor(Date.now() / 1000) + sessionLifetime;
  data.writeBigUInt64BE(BigInt(expiresAt));
  reportKey.copy(data, 8);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sessionSealKey(), nonce);
  cipher.setAAD(sessionContext);
  const token = Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  return cookie(token.toString('base64url'), sessionLifetime);
}

function activeReportKey(event) {
  const prefix = `${sessionCookieName}=`;
  const entry = getHeader(event, 'Cookie').split(';').map(part => part.trim())
    .find(part => part.startsWith(prefix));
  if (!entry) return null;
  const encoded = entry.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{91}$/.test(encoded)) return null;
  const token = Buffer.from(encoded, 'base64url');
  if (token.length !== 68) return null;

  const key = sessionSealKey();
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, token.subarray(0, 12));
    decipher.setAAD(sessionContext);
    decipher.setAuthTag(token.subarray(52));
    const data = Buffer.concat([decipher.update(token.subarray(12, 52)), decipher.final()]);
    if (data.readBigUInt64BE() <= BigInt(Math.floor(Date.now() / 1000))) return null;
    return data.subarray(8);
  } catch {
    return null;
  }
}

function sameOriginAction(event) {
  const site = getHeader(event, 'Sec-Fetch-Site');
  const requestOrigin = getHeader(event, 'Origin');
  return site !== 'cross-site' && site !== 'same-site' && (!requestOrigin || requestOrigin === origin);
}

async function login(event) {
  if (!sameOriginAction(event)) return reply(403);
  if (!getHeader(event, 'Content-Type').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return reply(415);
  }
  const body = event.body || '';
  if (body.length > 8192) return reply(413);
  const form = new URLSearchParams(event.isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
  const username = form.get('username') || '';
  const password = form.get('password') || '';
  if (!password || password.length > 1024 || username.length > 128) return loginPage(false, true);

  const key = await deriveReportKey(password, reportSalt, 32, { N: 32768, r: 8, p: 1, maxmem: 67108864 });
  const proof = createHmac('sha256', key).update('zubrex-report-verification-v1').digest();
  if (!timingSafeEqual(proof, passwordProof) || username !== 'zubrex.review') return loginPage(false, true);
  return redirect('/', { 'Set-Cookie': createSession(key) });
}

function acceptGzip(event) {
  return getHeader(event, 'Accept-Encoding').toLowerCase().split(',').some(entry => {
    const [coding, ...parameters] = entry.trim().split(';');
    return coding.trim() === 'gzip' && !parameters.some(parameter => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(parameter));
  });
}

async function serveFile(event, path, reportKey, headOnly) {
  if (!Object.hasOwn(payload.files, path)) return reply(404);
  const file = payload.files[path];
  const isHtml = file.contentType.startsWith('text/html');
  const useGzip = isHtml && acceptGzip(event);
  const headers = { 'Content-Type': file.contentType };
  if (isHtml) {
    headers.Vary = 'Accept-Encoding';
    // Chromium also applies form-action to the redirect after a form POST.
    headers['Content-Security-Policy'] = `${publicHeaders['Content-Security-Policy']} ${signOutDestination}`;
  }
  if (useGzip) headers['Content-Encoding'] = 'gzip';
  if (headOnly) return reply(200, '', headers);

  const decipher = createDecipheriv('aes-256-gcm', reportKey, Buffer.from(file.iv, 'base64'));
  decipher.setAAD(Buffer.from(path));
  decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
  const contents = Buffer.concat([
    decipher.update(Buffer.from(file.ciphertext, 'base64')),
    decipher.final(),
  ]);
  if (useGzip) {
    const compressed = await compress(contents);
    return { ...reply(200, compressed.toString('base64'), headers), isBase64Encoded: true };
  }
  if (isHtml) return reply(200, contents.toString('utf8'), headers);
  return { ...reply(200, contents.toString('base64'), headers), isBase64Encoded: true };
}

exports.handler = async function handler(event) {
  let path;
  try {
    path = requestPath(event);
  } catch {
    return reply(400);
  }
  if (!path) return reply(404);

  const method = event.httpMethod;
  const headOnly = method === 'HEAD';
  try {
    if (path === '/logout' && (method === 'POST' || method === 'GET')) {
      if (!sameOriginAction(event)) return reply(403);
      return redirect(signOutDestination, { 'Set-Cookie': cookie('', 0) });
    }
    if (path === '/login' && method === 'POST') return await login(event);
    if (method !== 'GET' && !headOnly) return reply(405, '', { Allow: 'GET, HEAD' });

    const key = activeReportKey(event);
    if (path === '/login') return key ? redirect('/') : loginPage(headOnly);
    if (!key) return path === '/' ? loginPage(headOnly) : reply(401);

    return await serveFile(event, path === '/' ? payload.index : path, key, headOnly);
  } catch {
    return reply(500, 'The report is temporarily unavailable.');
  }
};
