/**
 * Static server for the manual and end-to-end test pages. Two origins, so pages can open
 * cross-site targets: http://localhost:8080 and http://127.0.0.1:8081 (spec 10).
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

function handler(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const name = url.pathname === '/' ? 'index.html' : normalize(url.pathname).replace(/^([/\\])+/, '');
  const file = join(ROOT, name);
  if (name.includes('..') || !file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  createReadStream(file).pipe(res);
}

// Both servers listen on loopback. `localhost` and `127.0.0.1` are different sites to the browser.
for (const port of [8080, 8081]) {
  createServer(handler).listen(port, '127.0.0.1', () => {
    process.stdout.write(`serving test pages on port ${port}\n`);
  });
}
