/** Dependency-free checks for all public HTML, local links/assets, CSS, and JS. */
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./samvidalabs_public_website/', import.meta.url));
const baseOrigin = 'https://samvidalabs.com';
const localHosts = new Set(['samvidalabs.com', 'www.samvidalabs.com']);
const failures = [];
const warnings = [];
const normalPath = value => value.split(sep).join('/');
const short = file => normalPath(relative(root, file));
const unescape = value => value.replace(/&(?:amp|quot|apos|lt|gt|#39|#x27);/gi, entity => ({
  '&amp;': '&', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&#x27;': "'", '&lt;': '<', '&gt;': '>'
}[entity.toLowerCase()] ?? entity));
const fileExists = async file => { try { return (await stat(file)).isFile(); } catch { return false; } };
const insideRoot = file => file === resolve(root) || file.startsWith(resolve(root) + sep);

async function filesIn(directory) {
  const result = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, item.name);
    if (item.isDirectory()) result.push(...await filesIn(file));
    else result.push(file);
  }
  return result;
}
function attributes(tag) {
  const result = {};
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    result[match[1].toLowerCase()] = unescape(match[2] ?? match[3] ?? match[4]);
  }
  return result;
}
function cleanRoute(file) {
  const pathname = '/' + short(file);
  return pathname.replace(/index\.html$/, '').replace(/\.html$/, '');
}
async function resolveLocal(reference, basePath) {
  if (!reference || /^(?:mailto:|tel:|data:|javascript:|blob:)/i.test(reference)) return null;
  let url;
  try { url = new URL(reference, baseOrigin + basePath); }
  catch { return { error: `invalid URL ${reference}` }; }
  if (!localHosts.has(url.hostname)) return null;
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return { error: `invalid encoded path ${reference}` }; }
  if (/[\\\0:]/.test(pathname)) return { error: `invalid local path ${reference}` };
  let target = resolve(root, '.' + pathname);
  if (!insideRoot(target)) return { error: `path escapes the public directory: ${reference}` };
  try {
    if ((await stat(target)).isDirectory()) target = join(target, 'index.html');
  } catch {
    if (!extname(target)) target += '.html';
  }
  // Match the clean-page trailing-slash redirect supported by the preview.
  if (!(await fileExists(target)) && pathname.endsWith('/')) {
    target = resolve(root, '.' + pathname.replace(/\/+$/, '') + '.html');
  }
  if (!(await fileExists(target))) return { error: `missing local target ${reference}` };
  let hash;
  try { hash = decodeURIComponent(url.hash.slice(1)); } catch { hash = url.hash.slice(1); }
  return { target, hash };
}

const allFiles = await filesIn(root);
const htmlFiles = allFiles.filter(file => extname(file) === '.html');
const htmlDocuments = new Map(await Promise.all(htmlFiles.map(async file => [file, await readFile(file, 'utf8')])));
let checkedLocalReferences = 0;
for (const [file, html] of htmlDocuments) {
  const label = short(file);
  const tags = [...html.matchAll(/<[a-z][^>]*>/gi)].map(match => ({
    name: match[0].match(/^<([a-z][\w-]*)/i)[1].toLowerCase(),
    attrs: attributes(match[0])
  }));
  const ids = tags.flatMap(tag => tag.attrs.id ? [tag.attrs.id] : []);
  if (new Set(ids).size !== ids.length) failures.push(`${label}: duplicate element IDs`);
  if (!/<title>\s*[^<]+<\/title>/i.test(html)) failures.push(`${label}: missing title`);
  const meta = name => tags.find(tag => tag.name === 'meta' && tag.attrs.name?.toLowerCase() === name)?.attrs.content;
  const og = name => tags.find(tag => tag.name === 'meta' && tag.attrs.property?.toLowerCase() === name)?.attrs.content;
  if (!meta('description')?.trim()) failures.push(`${label}: missing description`);
  if (!meta('viewport')?.includes('width=device-width')) failures.push(`${label}: missing responsive viewport`);
  for (const property of ['og:title', 'og:description', 'og:url']) if (!og(property)?.trim()) failures.push(`${label}: missing ${property}`);
  const canonicals = tags.filter(tag => tag.name === 'link' && tag.attrs.rel?.split(/\s+/).includes('canonical'));
  if (canonicals.length !== 1) failures.push(`${label}: expected one canonical link`);
  else {
    try {
      const canonical = new URL(canonicals[0].attrs.href);
      if (canonical.protocol !== 'https:' || canonical.hostname !== 'samvidalabs.com') failures.push(`${label}: canonical must retain the public HTTPS domain`);
      if (canonical.pathname.replace(/\/$/, '') !== cleanRoute(file).replace(/\/$/, '')) failures.push(`${label}: canonical does not match its clean route`);
    } catch { failures.push(`${label}: invalid canonical URL`); }
  }
  if (!tags.some(tag => tag.name === 'header') || !tags.some(tag => tag.name === 'footer')) failures.push(`${label}: missing shared header or footer`);
  for (const tag of tags) {
    for (const name of ['src', 'href', 'action', 'poster']) {
      if (!(name in tag.attrs)) continue;
      const ref = tag.attrs[name];
      const destination = await resolveLocal(ref, cleanRoute(file));
      if (!destination) continue;
      checkedLocalReferences++;
      if (destination.error) { failures.push(`${label}: ${destination.error}`); continue; }
      if (destination.hash && extname(destination.target) === '.html') {
        const targetHTML = htmlDocuments.get(destination.target) ?? await readFile(destination.target, 'utf8');
        const targetIDs = [...targetHTML.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/g)].map(match => unescape(match[1] ?? match[2]));
        if (!targetIDs.includes(destination.hash)) failures.push(`${label}: missing anchor ${ref}`);
      }
    }
  }
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (attributes(match[1]).type === 'application/ld+json') {
      try { JSON.parse(match[2]); } catch { failures.push(`${label}: invalid JSON-LD`); }
    }
  }
}

const cssFiles = allFiles.filter(file => extname(file) === '.css');
for (const file of cssFiles) {
  const css = await readFile(file, 'utf8');
  const structural = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '');
  let depth = 0;
  for (const character of structural) {
    if (character === '{') depth++;
    if (character === '}') depth--;
    if (depth < 0) break;
  }
  if (depth !== 0) failures.push(`${short(file)}: unbalanced CSS blocks`);
  for (const match of css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))\s*\)/gi)) {
    const ref = match[1] ?? match[2] ?? match[3];
    if (ref.startsWith('#') || /^(?:https?:|data:|blob:)/i.test(ref)) continue;
    const cssBase = '/' + normalPath(relative(root, file));
    const destination = await resolveLocal(ref, cssBase);
    if (destination?.error) failures.push(`${short(file)}: ${destination.error}`);
  }
}
const jsFiles = allFiles.filter(file => ['.js', '.mjs'].includes(extname(file)));
for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.error || result.status !== 0) failures.push(`${short(file)}: JavaScript syntax check failed: ${(result.error?.message ?? result.stderr).trim()}`);
}
if (!allFiles.some(file => short(file) === '404.html')) failures.push('Missing real 404.html page');
console.log(JSON.stringify({
  publicDirectory: root, htmlDocuments: htmlFiles.length,
  cssFiles: cssFiles.length, javascriptFiles: jsFiles.length,
  checkedLocalReferences, warnings, failures
}, null, 2));
if (failures.length) process.exitCode = 1;
