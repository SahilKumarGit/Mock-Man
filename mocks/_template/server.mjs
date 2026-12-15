// Minimal MockMan mock. Copy this folder to mocks/<your-id>/ and edit it.
// MockMan sets PORT (and DB_PATH, if you want to persist data).
import { createServer } from 'node:http';

const port = Number(process.env.PORT || 3999);
const items = [{ id: 1, name: process.env.ITEM_NAME || 'Example item' }];

createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const path = new URL(req.url, 'http://localhost').pathname;
  if (req.method === 'GET' && path === '/health') return send(200, { ok: true, itemsUrl: `http://${req.headers['x-forwarded-host'] ?? req.headers.host}/api/items` });
  if (req.method === 'GET' && path === '/api/items') return send(200, items);
  send(404, { error: `No mock route for ${req.method} ${path}` });
}).listen(port, () => console.log(`Example mock on http://localhost:${port}`));
