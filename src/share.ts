// Public access to a running mock through a Cloudflare quick tunnel.
// The tunnel points at a small proxy, not at the mock, so only the paths the
// mock's manifest lists (its real API) are reachable from the internet. The
// mock's own UI and control API stay local.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { delimiter, join } from 'node:path';

export interface Share {
  status: 'connecting' | 'online' | 'error';
  url?: string;
  error?: string;
  close(): void;
}

/** Normalised path + query if it is under one of `paths`, else null. Normalising first stops `/rsv/../mock/...`. */
export function allowedPath(raw: string | undefined, paths: string[]): string | null {
  const u = new URL(raw ?? '/', 'http://mock');
  const p = u.pathname;
  return paths.some((a) => (a.endsWith('/') ? p.startsWith(a) : p === a || p.startsWith(a + '/'))) ? p + u.search : null;
}

/** Proxy on a random local port that forwards allowed HTTP and WebSocket traffic to `target`. */
export function startProxy(target: number, paths: string[]): Promise<{ server: Server; port: number }> {
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const path = allowedPath(req.url, paths);
    if (!path) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ title: 'Not available on the public URL', status: 404, detail: 'This URL serves only the mock API. The UI and control API stay on localhost.', publicPaths: paths }));
    }
    const up = request({ host: '127.0.0.1', port: target, method: req.method, path, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  });
  server.on('upgrade', (req, socket: Socket, head) => {
    const path = allowedPath(req.url, paths);
    if (!path) return socket.destroy();
    const up = connect(target, '127.0.0.1', () => {
      let lines = `${req.method} ${path} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(lines + '\r\n');
      up.write(head);
      socket.pipe(up).pipe(socket);
    });
    for (const s of [socket, up]) {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    }
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  server.on('close', () => sockets.forEach((s) => s.destroy()));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

const run = (cmd: string) =>
  new Promise<void>((resolve, reject) =>
    spawn(cmd, { shell: true, stdio: 'ignore' }).on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`"${cmd}" failed`)))),
  );

/** cloudflared from PATH, else from binDir, else downloaded into binDir (macOS and Linux). */
async function cloudflared(binDir: string, log: (s: string) => void): Promise<string> {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const found = [...(process.env.PATH ?? '').split(delimiter), binDir].map((d) => join(d, exe)).find((f) => existsSync(f));
  if (found) return found;
  const os = process.platform;
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch as string];
  if ((os !== 'darwin' && os !== 'linux') || !arch) throw new Error('cloudflared is not installed. Install it: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
  mkdirSync(binDir, { recursive: true });
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
  const file = join(binDir, exe);
  log(`Downloading cloudflared into ${binDir}`);
  await run(os === 'darwin' ? `curl -fsSL ${base}/cloudflared-darwin-${arch}.tgz | tar -xz -C "${binDir}"` : `curl -fsSL ${base}/cloudflared-linux-${arch} -o "${file}" && chmod +x "${file}"`);
  return file;
}

export type Provider = 'cloudflare' | 'tailscale';
export const PROVIDERS: Provider[] = ['cloudflare', 'tailscale'];

/** Tailscale Funnel serves only these public HTTPS ports, so at most three mocks can be shared through it at once. */
const FUNNEL_PORTS = [443, 8443, 10000];
const funnelInUse = new Set<number>();

function tailscaleBin(): string {
  const found = (process.env.PATH ?? '').split(delimiter).map((d) => join(d, 'tailscale')).find((f) => existsSync(f));
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  if (found) return found;
  if (existsSync(app)) return app;
  throw new Error('Tailscale is not installed. Install it from https://tailscale.com/download and sign in.');
}

async function tailscaleJson(bin: string, args: string[]): Promise<any> {
  const out = await new Promise<string>((resolve, reject) => {
    let text = '';
    const p = spawn(bin, args);
    p.stdout.on('data', (d) => (text += d));
    p.on('error', reject);
    p.on('exit', () => resolve(text));
  });
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`Could not read "tailscale ${args.join(' ')}". Is the Tailscale app running?`);
  }
}

/** Public ports already served on this machine, including foreground `tailscale funnel` sessions started outside MockMan. */
async function funnelPortsTaken(bin: string): Promise<Set<number>> {
  const s = await tailscaleJson(bin, ['serve', 'status', '--json']);
  const configs = [s, ...Object.values(s?.Foreground ?? {})] as Array<{ TCP?: Record<string, unknown> }>;
  return new Set(configs.flatMap((c) => Object.keys(c?.TCP ?? {}).map(Number)));
}

/** This machine's ts.net name, e.g. host.tailnet.ts.net, or an error saying why Funnel cannot be used. */
async function tailscaleName(bin: string): Promise<string> {
  const s = await tailscaleJson(bin, ['status', '--json']);
  if (s.BackendState !== 'Running') throw new Error(`Tailscale is ${s.BackendState}. Open Tailscale and sign in.`);
  const name = String(s.Self?.DNSName ?? '').replace(/\.$/, '');
  if (!name) throw new Error('This machine has no ts.net name. Turn on MagicDNS and HTTPS certificates in the Tailscale admin console.');
  return name;
}

/** Opens the proxy and a public tunnel to it. Returns at once; `status` and `url` fill in as the tunnel comes up. */
export function startShare(target: number, paths: string[], binDir: string, log: (s: string) => void, provider: Provider = 'cloudflare'): Share {
  let proxy: Server | undefined;
  let tunnel: ChildProcess | undefined;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let funnelPort: number | undefined;
  const share: Share = {
    status: 'connecting',
    close() {
      closed = true;
      clearTimeout(timer);
      // Foreground `tailscale funnel` removes its config when interrupted.
      tunnel?.kill(provider === 'tailscale' ? 'SIGINT' : 'SIGTERM');
      proxy?.close();
      if (funnelPort !== undefined) funnelInUse.delete(funnelPort);
    },
  };
  const fail = (msg: string) => {
    if (closed) return;
    log(msg);
    share.close();
    share.status = 'error';
    share.error = msg;
  };

  (async () => {
    const p = await startProxy(target, paths);
    proxy = p.server;
    let bin: string, args: string[], fixedUrl: string | undefined;
    if (provider === 'tailscale') {
      bin = tailscaleBin();
      const name = await tailscaleName(bin);
      const taken = await funnelPortsTaken(bin);
      funnelPort = FUNNEL_PORTS.find((x) => !funnelInUse.has(x) && !taken.has(x));
      if (funnelPort === undefined) throw new Error('Tailscale Funnel allows 3 public ports (443, 8443, 10000) and all are in use. Stop sharing another mock, or stop a "tailscale funnel" you started yourself.');
      funnelInUse.add(funnelPort);
      fixedUrl = `https://${name}${funnelPort === 443 ? '' : `:${funnelPort}`}`;
      args = ['funnel', `--https=${funnelPort}`, `http://127.0.0.1:${p.port}`];
    } else {
      bin = await cloudflared(binDir, log);
      args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${p.port}`];
    }
    if (closed) return share.close();
    tunnel = spawn(bin, args);
    const online = (url: string) => {
      if (share.status !== 'connecting') return;
      clearTimeout(timer);
      share.url = url;
      share.status = 'online';
      share.error = undefined;
    };
    const onOutput = (d: Buffer) => {
      const text = d.toString();
      text.split('\n').filter(Boolean).forEach(log);
      if (fixedUrl) {
        if (/Available on the internet/i.test(text)) online(fixedUrl);
        const enable = text.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0];
        if (enable) share.error = `Turn on Funnel for this machine, then share again: ${enable}`;
      } else {
        const url = text.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/)?.[0];
        if (url) online(url);
      }
    };
    tunnel.stdout?.on('data', onOutput);
    tunnel.stderr?.on('data', onOutput);
    tunnel.on('error', (e) => fail(`${provider} failed to start: ${e.message}`));
    tunnel.on('exit', (code) => fail(share.error ?? `Tunnel stopped (exit ${code})`));
    timer = setTimeout(() => fail(share.error ?? (fixedUrl ? 'Tailscale Funnel did not come up within 60 s. See the logs.' : 'No tunnel URL after 60 s. Is trycloudflare.com reachable from this network?')), 60_000);
  })().catch((e) => fail(e.message));

  return share;
}
