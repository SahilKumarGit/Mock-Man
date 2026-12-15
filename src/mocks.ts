// Mock registry and lifecycle. Every folder in mocks/ with a mock.json is a
// mock; it runs as its own process on its own port, with PORT and DB_PATH set
// by MockMan, so mocks need no knowledge of MockMan.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startShare, PROVIDERS, type Provider, type Share } from './share.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MOCKS_DIR = resolve(process.env.MOCKMAN_MOCKS || join(ROOT, 'mocks'));
export const DATA_DIR = resolve(process.env.MOCKMAN_DATA || join(ROOT, 'data'));
const SETTINGS_FILE = join(DATA_DIR, 'mockman.json');
const LOG_LINES = 500;

interface Setting {
  env: string;
  label: string;
  type?: 'boolean';
  default: string;
}
interface Manifest {
  name: string;
  description?: string;
  build?: string;
  output?: string;
  start: string[];
  defaultPort: number;
  healthPath: string;
  infoPath?: string;
  uiPath?: string;
  settings?: Setting[];
  share?: { paths: string[]; env?: Record<string, string>; secrets?: string[] };
  /** Shown in the Connection dialog; {placeholders} are filled from the info response and {baseUrl}. */
  connection?: { fields?: [string, string][]; requests?: TryRequest[] };
}
/** A ready-made request shown in the Connection dialog; strings may hold {placeholders}. */
interface TryRequest {
  label: string;
  note?: string;
  method: string;
  path: string;
  basicAuth?: [string, string];
  headers?: Record<string, string>;
  form?: Record<string, string>;
  json?: unknown;
}
interface Saved {
  port?: number;
  env?: Record<string, string>;
  secrets?: Record<string, string>;
  tunnel?: Provider;
}
export interface Mock {
  id: string;
  dir: string;
  m: Manifest;
  status: 'stopped' | 'building' | 'starting' | 'running' | 'stopping' | 'error';
  error?: string;
  proc?: ChildProcess;
  logs: string[];
  sharing: boolean;
  share?: Share;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function loadManifests(): Map<string, Mock> {
  const out = new Map<string, Mock>();
  if (!existsSync(MOCKS_DIR)) return out;
  for (const id of readdirSync(MOCKS_DIR).sort()) {
    const dir = join(MOCKS_DIR, id);
    const file = join(dir, 'mock.json');
    if (id.startsWith('_') || !existsSync(file)) continue;
    try {
      const m = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
      if (!m.name || !Array.isArray(m.start) || !m.start.length || !Number.isInteger(m.defaultPort) || !m.healthPath || !m.build !== !m.output) {
        throw new Error('needs name, start[], defaultPort and healthPath (and build together with output)');
      }
      out.set(id, { id, dir, m, status: 'stopped', logs: [], sharing: false });
    } catch (e: any) {
      console.warn(`Skipping mocks/${id}: ${e.message}`);
    }
  }
  return out;
}

export const mocks = loadManifests();
const saved: Record<string, Saved> = existsSync(SETTINGS_FILE) ? JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) : {};

/** Tunnel chosen when MockMan was started (mockman.sh sets it): tailscale or cloudflare becomes every mock's provider; none turns sharing off. */
const ENV_TUNNEL = process.env.MOCKMAN_TUNNEL ?? '';
const SHARING_OFF = ENV_TUNNEL === 'none';
if ((PROVIDERS as string[]).includes(ENV_TUNNEL)) for (const x of mocks.values()) if (x.m.share) (saved[x.id] ??= {}).tunnel = ENV_TUNNEL as Provider;
function save() {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(saved, null, 2), { mode: 0o600 });
}

const portOf = (x: Mock) => saved[x.id]?.port ?? x.m.defaultPort;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function log(x: Mock, text: string) {
  x.logs.push(...text.split('\n').filter(Boolean));
  if (x.logs.length > LOG_LINES) x.logs.splice(0, x.logs.length - LOG_LINES);
}

function fail(x: Mock, msg: string) {
  x.status = 'error';
  x.error = msg;
  log(x, `[mockman] ${msg}`);
}

const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, () => s.close(() => resolve(true)));
  });

function envFor(x: Mock): NodeJS.ProcessEnv {
  const s = saved[x.id] ?? {};
  return {
    ...process.env,
    ...s.env,
    ...(x.sharing ? { ...x.m.share?.env, ...s.secrets } : {}),
    PORT: String(portOf(x)),
    DB_PATH: join(DATA_DIR, `${x.id}.sqlite`),
  };
}

function build(x: Mock) {
  log(x, `[mockman] Building: ${x.m.build}`);
  return new Promise<void>((resolve, reject) => {
    const p = spawn(x.m.build!, { cwd: x.dir, shell: true });
    p.stdout.on('data', (d) => log(x, String(d)));
    p.stderr.on('data', (d) => log(x, String(d)));
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Build failed (exit ${code}). See the logs.`))));
  });
}

export async function start(x: Mock) {
  if (x.status !== 'stopped' && x.status !== 'error') return;
  x.error = undefined;
  const port = portOf(x);
  try {
    if (!(await portFree(port))) throw new Error(`Port ${port} is already in use. Stop whatever is using it, or change the port in Settings.`);
    if (x.m.build && !existsSync(join(x.dir, x.m.output!))) {
      x.status = 'building';
      await build(x);
    }
    x.status = 'starting';
    log(x, `[mockman] Starting on port ${port}${x.sharing ? ' (shared: credentials required)' : ''}`);
    const [cmd, ...args] = x.m.start;
    const proc = spawn(cmd === 'node' ? process.execPath : cmd, args, { cwd: x.dir, env: envFor(x) });
    x.proc = proc;
    proc.stdout?.on('data', (d) => log(x, String(d)));
    proc.stderr?.on('data', (d) => log(x, String(d)));
    const ended = (why: string) => {
      if (x.proc !== proc) return;
      x.proc = undefined;
      x.share?.close();
      x.share = undefined;
      if (x.status === 'stopping') x.status = 'stopped';
      else if (x.status !== 'error') fail(x, why);
    };
    proc.on('error', (e) => ended(`Could not start: ${e.message}`));
    proc.on('exit', (code, signal) => ended(`Exited (${signal ?? `code ${code}`}). See the logs.`));

    const deadline = Date.now() + 60_000;
    while (x.proc === proc && x.status === 'starting') {
      const ok = await fetch(`http://127.0.0.1:${port}${x.m.healthPath}`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
      if (ok) {
        x.status = 'running';
        if (x.sharing) x.share = openTunnel(x);
        return;
      }
      if (Date.now() > deadline) throw new Error(`No answer on ${x.m.healthPath} within 60 s.`);
      await sleep(300);
    }
  } catch (e: any) {
    fail(x, e.message);
    x.proc?.kill();
  }
}

export async function stop(x: Mock) {
  x.share?.close();
  x.share = undefined;
  const proc = x.proc;
  if (!proc) {
    x.status = 'stopped';
    return;
  }
  x.status = 'stopping';
  const exited = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGTERM');
  const t = setTimeout(() => proc.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(t);
}

export async function restart(x: Mock) {
  await stop(x);
  await start(x);
}

export async function reset(x: Mock) {
  const wasRunning = !!x.proc;
  await stop(x);
  for (const ext of ['', '-wal', '-shm']) rmSync(join(DATA_DIR, `${x.id}.sqlite${ext}`), { force: true });
  log(x, '[mockman] Data deleted');
  if (wasRunning) await start(x);
}

/** Validates and saves settings. Returns true when the mock must restart to apply them. */
export function updateSettings(x: Mock, body: any): boolean {
  const port = Number(body?.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new ApiError(400, 'Port must be a whole number from 1024 to 65535.');
  const other = [...mocks.values()].find((o) => o !== x && portOf(o) === port);
  if (other) throw new ApiError(400, `Port ${port} is already set for ${other.m.name}.`);
  const known = new Set((x.m.settings ?? []).map((s) => s.env));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(body?.env ?? {})) {
    if (!known.has(k)) throw new ApiError(400, `Unknown setting ${k}.`);
    env[k] = String(v);
  }
  saved[x.id] = { ...saved[x.id], port, env };
  save();
  return !!x.proc;
}

const providerOf = (x: Mock): Provider => saved[x.id]?.tunnel ?? 'cloudflare';
const openTunnel = (x: Mock) => startShare(portOf(x), x.m.share!.paths, join(DATA_DIR, 'bin'), (s) => log(x, `[tunnel] ${s}`), providerOf(x));

/** Turns sharing on or off, or switches the tunnel provider. Shared mocks run with the manifest's share env and generated secrets. Returns true when a (re)start is needed. */
export function setSharing(x: Mock, on: boolean, provider?: string): boolean {
  if (!x.m.share) throw new ApiError(400, `${x.m.name} cannot be shared.`);
  if (SHARING_OFF) throw new ApiError(400, 'Sharing is off (MockMan was started with tunnel "none"). Run ./mockman.sh again and pick a tunnel.');
  if (provider !== undefined && provider !== providerOf(x)) {
    if (!PROVIDERS.includes(provider as Provider)) throw new ApiError(400, `Tunnel must be one of ${PROVIDERS.join(', ')}.`);
    (saved[x.id] ??= {}).tunnel = provider as Provider;
    save();
    if (on && x.sharing && x.status === 'running') {
      x.share?.close();
      x.share = openTunnel(x);
      return false;
    }
  }
  if (on === x.sharing) return false;
  if (on) {
    const s = (saved[x.id] ??= {});
    s.secrets ??= {};
    for (const k of x.m.share.secrets ?? []) s.secrets[k] ??= randomBytes(16).toString('hex');
    save();
  }
  x.sharing = on;
  return on || !!x.proc;
}

/** The mock's own connection info, as seen locally and through the public URL. */
export async function info(x: Mock) {
  const port = portOf(x);
  const localUrl = `http://localhost:${port}`;
  const publicUrl = x.share?.url;
  const connection = x.m.connection;
  if (!x.m.infoPath || x.status !== 'running') return { localUrl, publicUrl, connection };
  const get = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}${x.m.infoPath}`, { headers }).then((r) => r.json());
  return {
    localUrl,
    publicUrl,
    connection,
    local: await get({ 'x-forwarded-host': `localhost:${port}` }),
    public: publicUrl ? await get({ 'x-forwarded-host': new URL(publicUrl).host, 'x-forwarded-proto': 'https' }) : undefined,
  };
}

/** Sends a request from the dashboard to the mock's own local port (browsers cannot, because of CORS on Authorization). */
export async function send(x: Mock, r: any) {
  if (x.status !== 'running') throw new ApiError(409, `${x.m.name} is not running.`);
  const method = String(r?.method ?? '').toUpperCase();
  const path = String(r?.path ?? '');
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method) || !path.startsWith('/')) throw new ApiError(400, 'Invalid request.');
  const res = await fetch(`http://127.0.0.1:${portOf(x)}${path}`, { method, headers: r.headers ?? {}, body: method === 'GET' ? undefined : r.body });
  return { status: res.status, body: await res.text() };
}

export const view = (x: Mock) => ({
  id: x.id,
  name: x.m.name,
  description: x.m.description ?? '',
  status: x.status,
  error: x.error,
  port: portOf(x),
  uiUrl: x.m.uiPath === undefined ? null : `http://localhost:${portOf(x)}${x.m.uiPath}`,
  hasInfo: !!x.m.infoPath,
  canShare: !!x.m.share && !SHARING_OFF,
  sharing: x.sharing,
  tunnel: providerOf(x),
  share: x.share && { status: x.share.status, url: x.share.url, error: x.share.error },
  settings: (x.m.settings ?? []).map((s) => ({ ...s, value: saved[x.id]?.env?.[s.env] ?? s.default })),
});

export const stopAll = () => Promise.all([...mocks.values()].map(stop));
