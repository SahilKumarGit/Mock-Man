// Host tests: run MockMan against a copy of the template mock in a temp folder.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect, createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedPath, startProxy } from '../dist/share.js';

const root = new URL('..', import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), 'mockman-test-'));
const HOST_PORT = 4900 + Math.floor(Math.random() * 50);
const MOCK_PORT = 4960 + Math.floor(Math.random() * 30);
const BASE = `http://localhost:${HOST_PORT}`;
let host;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (method, path, body, headers = {}) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const mock = async () => (await api('GET', '/api/mocks')).body.find((x) => x.id === 'example');
async function waitFor(status) {
  for (let i = 0; i < 100; i++) {
    const x = await mock();
    if (x.status === status) return x;
    await sleep(100);
  }
  assert.fail(`never reached ${status}: ${JSON.stringify(await mock())}`);
}
const portOpen = (port) => new Promise((r) => connect(port, '127.0.0.1').on('connect', function () { this.destroy(); r(true); }).on('error', () => r(false)));

before(async () => {
  cpSync(join(root, 'mocks/_template'), join(tmp, 'mocks/example'), { recursive: true });
  host = spawn(process.execPath, [join(root, 'dist/host.js')], {
    env: { ...process.env, MOCKMAN_PORT: String(HOST_PORT), MOCKMAN_MOCKS: join(tmp, 'mocks'), MOCKMAN_DATA: join(tmp, 'data'), MOCKMAN_NO_OPEN: '1' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await portOpen(HOST_PORT)); i++) await sleep(100);
});
after(() => {
  host?.kill('SIGKILL');
  rmSync(tmp, { recursive: true, force: true });
});

test('lists mocks from mock.json; folders starting with _ are skipped', async () => {
  const { body } = await api('GET', '/api/mocks');
  assert.deepEqual(body.map((x) => x.id), ['example']);
  assert.equal(body[0].status, 'stopped');
});

test('rejects other hosts and cross-origin writes', async () => {
  const badHost = await new Promise((r) => request({ port: HOST_PORT, path: '/api/mocks', headers: { host: 'evil.example' } }, (res) => r(res.statusCode)).end());
  assert.equal(badHost, 403);
  assert.equal((await api('POST', '/api/mocks/example/start', {}, { origin: 'https://evil.example' })).status, 403);
});

test('settings accept only declared keys and valid ports', async () => {
  assert.equal((await api('PUT', '/api/mocks/example/settings', { port: MOCK_PORT, env: { NODE_OPTIONS: '--x' } })).status, 400);
  assert.equal((await api('PUT', '/api/mocks/example/settings', { port: 80, env: {} })).status, 400);
  const ok = await api('PUT', '/api/mocks/example/settings', { port: MOCK_PORT, env: { ITEM_NAME: 'Widget' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.port, MOCK_PORT);
});

test('start runs the mock with its settings, stop ends it', async () => {
  await api('POST', '/api/mocks/example/start');
  await waitFor('running');
  const items = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/api/items`)).json();
  assert.equal(items[0].name, 'Widget');
  const info = (await api('GET', '/api/mocks/example/info')).body;
  assert.equal(info.local.itemsUrl, `http://localhost:${MOCK_PORT}/api/items`);
  await api('POST', '/api/mocks/example/stop');
  await waitFor('stopped');
  assert.equal(await portOpen(MOCK_PORT), false);
});

test('send forwards a request to the running mock only', async () => {
  await api('POST', '/api/mocks/example/start');
  await waitFor('running');
  const ok = await api('POST', '/api/mocks/example/send', { method: 'GET', path: '/api/items', headers: { authorization: 'Bearer x' } });
  assert.equal(ok.body.status, 200);
  assert.equal(JSON.parse(ok.body.body)[0].name, 'Widget');
  assert.equal((await api('POST', '/api/mocks/example/send', { method: 'GET', path: 'http://evil.example/' })).status, 400);
  await api('POST', '/api/mocks/example/stop');
  await waitFor('stopped');
  assert.equal((await api('POST', '/api/mocks/example/send', { method: 'GET', path: '/api/items' })).status, 409);
});

test('a busy port gives a clear error', async () => {
  const blocker = netServer().listen(MOCK_PORT);
  await new Promise((r) => blocker.once('listening', r));
  await api('POST', '/api/mocks/example/start');
  const x = await waitFor('error');
  assert.match(x.error, /already in use/);
  blocker.close();
});

test('stopping MockMan stops its mocks', async () => {
  await api('POST', '/api/mocks/example/start');
  await waitFor('running');
  host.kill('SIGTERM');
  await new Promise((r) => host.once('exit', r));
  assert.equal(await portOpen(MOCK_PORT), false);
});

test('allowedPath normalises before matching', () => {
  const paths = ['/rsv/', '/subscriptions'];
  assert.equal(allowedPath('/rsv/v1/x?a=1', paths), '/rsv/v1/x?a=1');
  assert.equal(allowedPath('/subscriptions?key=k', paths), '/subscriptions?key=k');
  assert.equal(allowedPath('/subscriptionsX', paths), null);
  assert.equal(allowedPath('/rsv/../mock/api/info', paths), null);
  assert.equal(allowedPath('/rsv/%2e%2e/mock/api/info', paths), null);
  assert.equal(allowedPath('/', paths), null);
});

test('share proxy forwards allowed paths with the original host and blocks the rest', async () => {
  const target = createServer((req, res) => res.end(JSON.stringify({ path: req.url, host: req.headers.host })));
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const { server, port } = await startProxy(target.address().port, ['/api/']);
  const get = (path) => new Promise((r) => request({ port, path, headers: { host: 'x.trycloudflare.com' } }, (res) => {
    let b = '';
    res.on('data', (d) => (b += d)).on('end', () => r({ status: res.statusCode, body: b }));
  }).end());
  const ok = await get('/api/items');
  assert.deepEqual(JSON.parse(ok.body), { path: '/api/items', host: 'x.trycloudflare.com' });
  assert.equal((await get('/mock/api/info')).status, 404);
  assert.equal((await get('/api/../mock/api/info')).status, 404);
  server.close();
  target.close();
});
