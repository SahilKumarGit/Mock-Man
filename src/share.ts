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
      return res.end(JSON.stringify({ title: 'Not available on the public URL', status: 404 }));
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

/** Opens the proxy and a quick tunnel to it. Returns at once; `status` and `url` fill in as the tunnel comes up. */
export function startShare(target: number, paths: string[], binDir: string, log: (s: string) => void): Share {
  let proxy: Server | undefined;
  let tunnel: ChildProcess | undefined;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  const share: Share = {
    status: 'connecting',
    close() {
      closed = true;
      clearTimeout(timer);
      tunnel?.kill();
      proxy?.close();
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
    const bin = await cloudflared(binDir, log);
    if (closed) return proxy.close();
    tunnel = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${p.port}`]);
    const onOutput = (d: Buffer) => {
      const text = d.toString();
      text.split('\n').filter(Boolean).forEach(log);
      const url = text.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/)?.[0];
      if (url && share.status === 'connecting') {
        clearTimeout(timer);
        share.url = url;
        share.status = 'online';
      }
    };
    tunnel.stdout?.on('data', onOutput);
    tunnel.stderr?.on('data', onOutput);
    tunnel.on('error', (e) => fail(`cloudflared failed to start: ${e.message}`));
    tunnel.on('exit', (code) => fail(`Tunnel stopped (exit ${code})`));
    timer = setTimeout(() => fail('No tunnel URL after 60 s. Is trycloudflare.com reachable from this network?'), 60_000);
  })().catch((e) => fail(e.message));

  return share;
}
