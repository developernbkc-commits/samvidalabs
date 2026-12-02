/** Local-only static preview. Does not emulate or submit Netlify forms. */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./samvidalabs_public_website/', import.meta.url));
const mimeTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm'
};
const insideRoot = file => file === resolve(root) || file.startsWith(resolve(root) + sep);
const isFile = async file => { try { return (await stat(file)).isFile(); } catch { return false; } };

createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('This local preview does not submit forms.');
    return;
  }
  let url, pathname;
  try {
    url = new URL(request.url, 'http://127.0.0.1:4174');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400).end('Invalid URL');
    return;
  }
  if (/[\\\0:]/.test(pathname)) {
    response.writeHead(400).end('Invalid path');
    return;
  }
  let target = resolve(root, '.' + pathname);
  if (!insideRoot(target)) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  if (pathname === '/') target = join(root, 'index.html');
  else if (pathname.endsWith('/')) {
    const cleanTarget = target + '.html';
    if (await isFile(cleanTarget)) {
      response.writeHead(302, { Location: url.pathname.replace(/\/+$/, '') + url.search });
      response.end();
      return;
    }
    target = join(target, 'index.html');
  } else if (!extname(pathname) && !(await isFile(target))) target += '.html';

  let status = 200;
  if (!(await isFile(target))) {
    target = join(root, '404.html');
    status = 404;
  } else if (target === join(root, '404.html')) status = 404;
  try {
    const content = await readFile(target);
    response.writeHead(status, {
      'Content-Type': mimeTypes[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': content.length
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  } catch {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('The local preview could not read this file.');
  }
}).listen(4174, '127.0.0.1', () => {
  console.log('Local public-site preview: http://127.0.0.1:4174/');
  console.log('GET/HEAD only. Netlify form submissions are not emulated.');
});
