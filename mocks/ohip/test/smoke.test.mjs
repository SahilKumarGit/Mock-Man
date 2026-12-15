// Smoke tests: start the server, drive state over REST, and consume the
// stream with a real graphql-ws client. Run with `npm test`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { createClient } from 'graphql-ws';

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
const KEY = createHash('sha256').update('mock-app-key').digest('hex');
const WS = `ws://localhost:${PORT}/subscriptions?key=${KEY}`;
const H = '/rsv/v1/hotels/OHIPSB02';
let proc;

const api = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', 'x-hotelid': 'OHIPSB02', 'x-app-key': 'mock-app-key' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Q = (extra = '') => `subscription { newEvent(input: { chainCode: "OHIPCHAIN" ${extra} }) { metadata { offset uniqueEventId } moduleName eventName primaryKey hotelId detail { oldValue newValue elementName } } }`;

function consume(query, { onClose } = {}) {
  const events = [];
  const errors = [];
  const client = createClient({
    url: WS,
    webSocketImpl: WebSocket,
    connectionParams: { Authorization: 'Bearer test', 'x-app-key': 'mock-app-key' },
    retryAttempts: 0,
    lazy: false,
    on: { closed: (e) => onClose?.(e) },
  });
  const done = new Promise((resolve) => client.subscribe({ query }, { next: (m) => (m.data?.newEvent ? events.push(m.data.newEvent) : errors.push(m.errors)), error: resolve, complete: resolve }));
  return { events, errors, client, done };
}

before(async () => {
  proc = spawn(process.execPath, ['dist/server.js'], { env: { ...process.env, PORT: String(PORT), SEED_COUNT: '10', DB_PATH: 'off' }, stdio: 'pipe' });
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(BASE + '/mock/api/info');
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error('server did not start');
});
after(() => proc.kill());

test('REST lifecycle emits OHIP events over graphql-ws', async (t) => {
  const c = consume(Q());
  t.after(() => c.client.dispose());
  await sleep(300);
  const created = await api('POST', `${H}/reservations`, { reservations: { reservation: [{ roomStay: { arrivalDate: '2030-01-01', departureDate: '2030-01-03', roomRates: [{ roomType: 'DLX', ratePlanCode: 'BAR' }] }, reservationGuests: [{ profileInfo: { profile: { customer: { personName: [{ givenName: 'Ada', surname: 'Lovelace' }] } } } }] }] } });
  assert.equal(created.status, 201);
  const id = created.body.reservations.reservationIdList[0].id;
  assert.equal((await api('POST', `/fof/v1/hotels/OHIPSB02/reservations/${id}/advanceCheckIns`)).status, 200);
  assert.equal((await api('POST', `/fof/v1/hotels/OHIPSB02/reservations/${id}/checkIns`, { reservation: { roomId: '920' } })).status, 200);
  const gm = await api('POST', `${H}/reservations/${id}/guestMessages`, { guestMessages: [{ message: { messageText: 'Hello' } }] });
  const mid = gm.body.guestMessages[0].id;
  assert.equal((await api('PUT', `${H}/reservations/${id}/guestMessages/${mid}`, { guestMessages: [{ message: { messageText: 'Hello again' }, delivery: { deliveryStatus: 'Mr' } }] })).status, 200);
  assert.equal((await api('DELETE', `${H}/reservations/${id}/guestMessages/${mid}`)).status, 200);
  assert.equal((await api('DELETE', `/fof/v1/hotels/OHIPSB02/reservations/${id}/checkIns`)).status, 200);
  assert.equal((await api('POST', `/fof/v1/hotels/OHIPSB02/reservations/${id}/checkIns`, {})).status, 200);
  assert.equal((await api('POST', `/csh/v1/hotels/OHIPSB02/reservations/${id}/checkOuts`, { reservation: {} })).status, 200);
  assert.equal((await api('POST', `/csh/v1/hotels/OHIPSB02/reservations/${id}/reverseCheckOuts`)).status, 200);
  // invalid transition is rejected with an OHIP-style error
  const bad = await api('POST', `${H}/reservations/${id}/cancellations`, {});
  assert.equal(bad.status, 409);
  assert.ok(bad.body['o:errorCode']);
  await sleep(300);
  const names = c.events.map((e) => e.eventName);
  assert.deepEqual(names, ['NEW PROFILE', 'NEW RESERVATION', 'ADVANCE CHECK IN', 'CHECK IN', 'NEW GUEST MESSAGE', 'UPDATE GUEST MESSAGE', 'DELETE GUEST MESSAGE', 'REVERSE CHECK IN', 'CHECK IN', 'CHECK OUT', 'REVERSE CHECK OUT']);
  const ci = c.events[3];
  assert.equal(ci.moduleName, 'RESERVATION');
  assert.equal(ci.primaryKey, id);
  assert.equal(typeof ci.metadata.offset, 'string');
  const st = ci.detail.find((d) => d.elementName === 'RESERVATION STATUS');
  assert.deepEqual([st.oldValue, st.newValue], ['RESERVED', 'CHECKED IN']);
  // offsets strictly increase
  const offs = c.events.map((e) => Number(e.metadata.offset));
  assert.ok(offs.every((o, i) => i === 0 || o > offs[i - 1]));
  // REST reads reflect state
  const detail = await api('GET', `${H}/reservations/${id}`);
  assert.equal(detail.body.reservations.reservation[0].reservationStatus, 'InHouse');
  assert.equal(detail.body.reservations.reservation[0].roomStay.currentRoomInfo.roomId, '920');
  const search = await api('POST', `${H}/reservations/searches`, { limit: 200, offset: 1, reservationStatuses: ['InHouse', 'CheckedIn', 'DueOut'] });
  assert.ok(search.body.reservations.reservationInfo.some((r) => r.reservationIdList[0].id === id));
  await c.client.dispose();
});

test('second consumer on same key and chain is closed with 4409', async () => {
  const a = consume(Q());
  await sleep(300);
  let code;
  const b = consume(Q(), { onClose: (e) => (code = e.code) });
  await sleep(500);
  assert.equal(code, 4409);
  await a.client.dispose();
  await b.client.dispose();
});

test('wrong chain is closed with 4403', async () => {
  let code;
  const c = consume(`subscription { newEvent(input: { chainCode: "NOPE" }) { eventName } }`, { onClose: (e) => (code = e.code) });
  await sleep(500);
  assert.equal(code, 4403);
  await c.client.dispose();
});

test('replay from offset, resume after disconnect, delta mode', async () => {
  await sleep(200);
  const r = (await api('POST', '/mock/api/reservations', { arrivalDate: '2030-02-01', departureDate: '2030-02-02' })).body;
  const all = (await api('GET', '/mock/api/events?limit=5')).body;
  const newRes = all.find((e) => e.eventName === 'NEW RESERVATION' && e.primaryKey === r.id);
  // inclusive replay from the NEW RESERVATION offset
  const c = consume(Q(`offset: "${newRes.metadata.offset}"`));
  await sleep(400);
  assert.equal(c.events[0].metadata.offset, newRes.metadata.offset);
  await c.client.dispose();
  await sleep(200);
  // events while disconnected are delivered on reconnect without an offset
  await api('PUT', `/mock/api/reservations/${r.id}`, { adults: 3 });
  const d = consume(Q('delta: true'));
  await sleep(400);
  const upd = d.events.find((e) => e.eventName === 'UPDATE RESERVATION' && e.primaryKey === r.id);
  assert.ok(upd, 'missed UPDATE RESERVATION was resumed');
  assert.deepEqual(upd.detail.map((x) => x.elementName), ['ADULTS']);
  await d.client.dispose();
});

test('bulk create with interval emits one NEW RESERVATION per reservation', async () => {
  await sleep(200);
  const c = consume(Q('offsetType: "highest"'));
  await sleep(300);
  const job = (await api('POST', '/mock/api/reservations/bulk', { count: 5, intervalMs: 50, arrivalFrom: '2030-03-01', arrivalTo: '2030-03-05', minNights: 1, maxNights: 3, profileMode: 'newSilent' })).body;
  await sleep(800);
  const jobs = (await api('GET', '/mock/api/state')).body.jobs;
  assert.equal(jobs.find((j) => j.id === job.id).done, 5);
  assert.equal(c.events.filter((e) => e.eventName === 'NEW RESERVATION').length, 5);
  await c.client.dispose();
});

test('bulk random update emits UPDATE RESERVATION with changed values for each reservation', async () => {
  await sleep(200);
  const ids = (await api('GET', '/mock/api/state')).body.reservations.filter((r) => r.status === 'Reserved').slice(0, 3).map((r) => r.id);
  const c = consume(Q('offsetType: "highest"'));
  await sleep(300);
  await api('POST', '/mock/api/bulk-action', { ids, action: 'update', intervalMs: 0, body: { random: true } });
  await sleep(500);
  const updates = c.events.filter((e) => e.eventName === 'UPDATE RESERVATION');
  assert.deepEqual(updates.map((e) => e.primaryKey).sort(), [...ids].sort());
  for (const e of updates) assert.ok(e.detail.filter((d) => d.oldValue !== d.newValue).length >= 2);
  await c.client.dispose();
});

test('create with a room: existing room is used, new number is created, auto picks a free room', async () => {
  const r = (await api('POST', '/mock/api/reservations', { roomId: '405', roomType: 'STA' })).body;
  assert.deepEqual([r.roomId, r.roomType], ['405', 'DLX']);
  const n = (await api('POST', '/mock/api/reservations', { roomId: '7001', roomType: 'STE' })).body;
  assert.deepEqual([n.roomId, n.roomType], ['7001', 'STE']);
  assert.ok((await api('GET', '/mock/api/rooms')).body.some((x) => x.roomId === '7001'));
  assert.equal((await api('POST', '/mock/api/reservations', { roomId: 'bad room!' })).status, 400);
  const held = new Set((await api('GET', '/mock/api/state')).body.reservations.filter((x) => ['Reserved', 'InHouse'].includes(x.status)).map((x) => x.roomId));
  const a = (await api('POST', '/mock/api/reservations', { autoRoom: true, roomType: 'DLX' })).body;
  assert.equal(a.roomType, 'DLX');
  assert.ok(a.roomId && !held.has(a.roomId));
});

test('bulk create with a starting room number gives consecutive rooms, creating missing ones', async () => {
  const job = (await api('POST', '/mock/api/reservations/bulk', { count: 3, intervalMs: 0, arrivalFrom: '2030-04-01', arrivalTo: '2030-04-01', roomStart: '8001', roomType: 'STA', profileMode: 'newSilent' })).body;
  await sleep(300);
  const ids = (await api('GET', '/mock/api/state')).body.jobs.find((j) => j.id === job.id).createdIds;
  const res = (await api('GET', '/mock/api/state')).body.reservations.filter((r) => ids.includes(r.id));
  assert.deepEqual(res.map((r) => r.roomId).sort(), ['8001', '8002', '8003']);
  assert.equal((await api('POST', '/mock/api/reservations/bulk', { count: 1, roomStart: 'A1' })).status, 400);
});

test('bulk edit: room range gives distinct free rooms in order, values and ranges apply, bad specs are rejected', async () => {
  const state = (await api('GET', '/mock/api/state')).body;
  const ids = state.reservations.filter((r) => r.status === 'Reserved').slice(0, 3).map((r) => r.id);
  const busy = new Set((await api('GET', '/mock/api/rooms')).body.filter((x) => x.occupiedBy).map((x) => x.roomId));
  const fields = { roomId: { mode: 'range', from: '301', to: '320' }, ratePlanCode: { mode: 'value', value: 'AAA' }, nights: { mode: 'range', from: '2', to: '2' } };
  assert.equal((await api('POST', '/mock/api/bulk-action', { ids, action: 'update', body: { fields } })).status, 200);
  await sleep(300);
  const after = (await api('GET', '/mock/api/state')).body.reservations.filter((r) => ids.includes(r.id));
  const rooms = after.map((r) => r.roomId);
  assert.equal(new Set(rooms).size, 3);
  for (const r of after) {
    assert.ok(r.roomId >= '301' && r.roomId <= '320' && !busy.has(r.roomId));
    assert.equal(r.ratePlanCode, 'AAA');
    assert.equal((Date.parse(r.departureDate) - Date.parse(r.arrivalDate)) / 86400000, 2);
  }
  assert.equal((await api('POST', '/mock/api/bulk-action', { ids, action: 'update', body: { fields: { adults: { mode: 'range', from: '4', to: '1' } } } })).status, 400);
  assert.equal((await api('POST', '/mock/api/bulk-action', { ids, action: 'update', body: { fields: { status: { mode: 'random' } } } })).status, 400);
});

test('chaos duplicate delivers the same offset twice', async () => {
  await sleep(200);
  await api('PUT', '/mock/api/chaos', { duplicate: { enabled: true, rate: 1 } });
  const c = consume(Q('offsetType: "highest"'));
  await sleep(300);
  const before = c.events.length;
  const p = (await api('POST', '/mock/api/profiles', { givenName: 'Dup', surname: 'Test' })).body;
  await sleep(300);
  const got = c.events.slice(before).filter((e) => e.primaryKey === p.id);
  assert.equal(got.length, 2);
  assert.equal(got[0].metadata.uniqueEventId, got[1].metadata.uniqueEventId);
  await api('PUT', '/mock/api/chaos', {});
  await c.client.dispose();
});

test('events can be played again with a new offset, optionally keeping uniqueEventId', async () => {
  await sleep(200);
  const p = (await api('POST', '/mock/api/profiles', { givenName: 'Re', surname: 'Play' })).body;
  const orig = (await api('GET', '/mock/api/events?limit=5')).body.find((e) => e.primaryKey === p.id);
  const c = consume(Q('offsetType: "highest"'));
  await sleep(300);
  const a = (await api('POST', '/mock/api/events/replay', { offsets: [orig.metadata.offset] })).body;
  const b = (await api('POST', '/mock/api/events/replay', { offsets: [orig.metadata.offset], keepUniqueEventId: true })).body;
  await sleep(300);
  assert.ok(Number(a.metadata.offset) > Number(orig.metadata.offset));
  assert.notEqual(a.metadata.uniqueEventId, orig.metadata.uniqueEventId);
  assert.equal(b.metadata.uniqueEventId, orig.metadata.uniqueEventId);
  assert.equal(a.replayOf, orig.metadata.offset);
  const got = c.events.filter((e) => e.primaryKey === p.id && e.eventName === 'NEW PROFILE');
  assert.ok(got.length >= 2);
  assert.equal((await api('POST', '/mock/api/events/replay', { offsets: ['999999'] })).status, 404);
  await c.client.dispose();
});

test('credentials: OAuth grants, REST and stream auth, revoke', async () => {
  await sleep(200);
  await api('PUT', '/mock/api/auth', { required: true });
  try {
    const form = (o) => new URLSearchParams(o).toString();
    const basic = 'Basic ' + Buffer.from('mock-client-id:mock-client-secret').toString('base64');
    const tok = (headers, body) => fetch(BASE + '/oauth/v1/tokens', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: form(body) });
    assert.equal((await tok({ 'x-app-key': 'mock-app-key' }, { grant_type: 'password', username: 'mock-user', password: 'mock-password' })).status, 401, 'no client auth');
    assert.equal((await tok({ authorization: basic }, { grant_type: 'password', username: 'mock-user', password: 'mock-password' })).status, 401, 'no app key');
    const badPw = await tok({ authorization: basic, 'x-app-key': 'mock-app-key' }, { grant_type: 'password', username: 'mock-user', password: 'nope' });
    assert.equal(badPw.status, 400);
    assert.equal((await badPw.json()).error, 'invalid_grant');
    assert.equal((await tok({ authorization: basic, 'x-app-key': 'mock-app-key' }, { grant_type: 'client_credentials' })).status, 400, 'OCIM needs enterpriseId');
    const ocim = await (await tok({ authorization: basic, 'x-app-key': 'mock-app-key', enterpriseId: 'MOCKENT' }, { grant_type: 'client_credentials', scope: 'x' })).json();
    const pw = await (await tok({ authorization: basic, 'x-app-key': 'mock-app-key' }, { grant_type: 'password', username: 'mock-user', password: 'mock-password' })).json();
    assert.equal(pw.token_type, 'Bearer');
    const get = (h) => fetch(BASE + `${H}/reservations/100001`, { headers: h });
    assert.equal((await get({ 'x-app-key': 'mock-app-key' })).status, 401);
    assert.equal((await get({ authorization: 'Bearer ' + pw.access_token })).status, 401);
    assert.equal((await get({ authorization: 'Bearer ' + pw.access_token, 'x-app-key': 'mock-app-key' })).status, 200);
    assert.equal((await get({ authorization: 'Bearer ' + ocim.access_token, 'x-app-key': 'mock-app-key' })).status, 200);
    // stream: bad token -> 4401, good token -> events
    let code;
    const bad = createClient({ url: WS, webSocketImpl: WebSocket, connectionParams: { Authorization: 'Bearer nope' }, retryAttempts: 0, lazy: false, on: { closed: (e) => (code = e.code) } });
    await sleep(400);
    assert.equal(code, 4401);
    await bad.dispose();
    const got = [];
    const good = createClient({ url: WS, webSocketImpl: WebSocket, connectionParams: { Authorization: 'Bearer ' + ocim.access_token }, retryAttempts: 0 });
    good.subscribe({ query: Q('offsetType: "highest"') }, { next: (m) => m.data && got.push(m.data.newEvent), error: () => {}, complete: () => {} });
    await sleep(300);
    await api('POST', '/mock/api/profiles', { givenName: 'Auth', surname: 'Ok' });
    await sleep(300);
    assert.ok(got.some((e) => e.eventName === 'NEW PROFILE'));
    await good.dispose();
    // revoke invalidates old tokens
    await api('POST', '/mock/api/auth/revoke');
    assert.equal((await get({ authorization: 'Bearer ' + pw.access_token, 'x-app-key': 'mock-app-key' })).status, 401);
  } finally {
    await api('PUT', '/mock/api/auth', { required: false });
  }
});

test('SQLite: state, offsets and consumer position survive a restart', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ohipdb-'));
  const port = PORT + 50;
  const base = `http://localhost:${port}`;
  const ws = `ws://localhost:${port}/subscriptions?key=${KEY}`;
  const start = async () => {
    const p = spawn(process.execPath, ['dist/server.js'], { env: { ...process.env, PORT: String(port), SEED_COUNT: '5', DB_PATH: join(dir, 'db.sqlite') }, stdio: 'pipe' });
    for (let i = 0; i < 50; i++) {
      try { await fetch(base + '/mock/api/info'); return p; } catch { await sleep(100); }
    }
    throw new Error('no start');
  };
  const call = async (m, path, body) => (await fetch(base + path, { method: m, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
  const sub = (events) => {
    const c = createClient({ url: ws, webSocketImpl: WebSocket, connectionParams: { Authorization: 'Bearer t' }, retryAttempts: 0, lazy: false });
    c.subscribe({ query: Q() }, { next: (m) => m.data && events.push(m.data.newEvent), error: () => {}, complete: () => {} });
    return c;
  };
  try {
    let p = await start();
    const first = [];
    let c = sub(first);
    await sleep(300);
    const r = await call('POST', '/mock/api/reservations', { arrivalDate: '2031-01-01', departureDate: '2031-01-02' });
    await call('POST', `/mock/api/reservations/${r.id}/checkIn`, {});
    await sleep(300);
    await c.dispose();
    await sleep(100);
    await call('POST', `/mock/api/reservations/${r.id}/checkOut`, {}); // emitted while disconnected
    await sleep(200);
    const lastOffset = (await call('GET', '/mock/api/state')).latestOffset;
    p.kill('SIGTERM');
    await new Promise((res) => p.on('exit', res));

    p = await start();
    const st = await call('GET', '/mock/api/state');
    const again = st.reservations.find((x) => x.id === r.id);
    assert.equal(again?.status, 'CheckedOut', 'reservation restored with its status');
    assert.equal(st.reservations.length, 6);
    assert.equal(st.latestOffset, lastOffset, 'event log restored');
    // the consumer resumes after its saved position: gets the missed CHECK OUT
    const second = [];
    c = sub(second);
    await sleep(400);
    assert.deepEqual(second.map((e) => e.eventName), ['CHECK OUT']);
    // new events continue the offset sequence and new ids continue the sequence
    const r2 = await call('POST', '/mock/api/reservations', {});
    await sleep(300);
    assert.equal(Number(r2.id), Number(r.id) + 1);
    assert.ok(Number(second.at(-1).metadata.offset) > Number(lastOffset));
    await c.dispose();
    p.kill('SIGTERM');
    await new Promise((res) => p.on('exit', res));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
