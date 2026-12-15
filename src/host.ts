#!/usr/bin/env node
// MockMan host: serves the dashboard and the API it uses to run mocks.
// It listens on 127.0.0.1 only and accepts requests only for its own
// localhost address, because it can start processes on this machine.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { ROOT, MOCKS_DIR, mocks, view, start, stop, restart, reset, updateSettings, setSharing, info, send, stopAll, ApiError, type Mock } from './mocks.js';

const PORT = Number(process.env.MOCKMAN_PORT || 4000);
const LOCAL = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const actions: Record<string, (x: Mock) => Promise<void>> = { start, stop, restart, reset };

async function readJson(req: IncomingMessage) {
  let raw = '';
  for await (const c of req) raw += c;
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new ApiError(400, 'Body is not valid JSON.');
  }
}

/** Runs a long action in the background; the dashboard follows progress by polling the status. */
const background = (p: Promise<void>) => p.catch((e) => console.error(e));

async function handle(req: IncomingMessage, path: string) {
  if (req.method === 'GET' && path === '/api/mocks') return [...mocks.values()].map(view);
  const m = path.match(/^\/api\/mocks\/([^/]+)\/(\w+)$/);
  const x = m && mocks.get(m[1]);
  if (!m || !x) throw new ApiError(404, 'Not found.');
  const action = m[2];

  if (req.method === 'GET' && action === 'info') return info(x);
  if (req.method === 'GET' && action === 'logs') return x.logs;
  if (req.method === 'GET') throw new ApiError(404, 'Not found.');
  if (req.method === 'POST' && action === 'send') return send(x, await readJson(req));
  if (x.status === 'building' || x.status === 'stopping') throw new ApiError(409, `${x.m.name} is ${x.status}. Try again when it finishes.`);

  if (req.method === 'POST' && actions[action]) background(actions[action](x));
  else if (req.method === 'PUT' && action === 'settings') {
    if (updateSettings(x, await readJson(req))) background(restart(x));
  } else if (req.method === 'POST' && action === 'share') {
    const b = await readJson(req);
    if (setSharing(x, !!b.enabled, b.tunnel)) background(restart(x));
  } else throw new ApiError(404, 'Not found.');
  return view(x);
}

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const origin = req.headers.origin?.replace(/^https?:\/\//, '');
  if (!LOCAL.has(req.headers.host ?? '') || (req.method !== 'GET' && origin && !LOCAL.has(origin))) {
    return send(403, { error: 'MockMan only accepts requests from its own localhost page.' });
  }
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(readFileSync(join(ROOT, 'public', 'index.html')));
  }
  try {
    send(200, await handle(req, path));
  } catch (e: any) {
    if (!(e instanceof ApiError)) console.error(e);
    send(e instanceof ApiError ? e.status : 500, { error: e.message });
  }
});

server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Run with MOCKMAN_PORT=<port> to use another.` : e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`MockMan is running on ${url}`);
  console.log(`  Mocks (${mocks.size}) from ${MOCKS_DIR}: ${[...mocks.values()].map((x) => x.m.name).join(', ') || 'none'}`);
  console.log('  Ctrl+C stops MockMan and every mock it started.');
  if (!process.env.MOCKMAN_NO_OPEN) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('Stopping mocks...');
  await stopAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
