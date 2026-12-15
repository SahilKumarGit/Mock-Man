import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, appKeyHash } from './config.js';
import { eventLog, type ChaosSettings, type OhipEvent } from './events.js';
import { store, OhipError, type Reservation, type Profile } from './store.js';
import * as O from './ohip.js';
import { initPersistence } from './db.js';
import { authSettings, creds, issueToken, mintToken, revokeAll, restAuthError } from './auth.js';
import { attachStreaming, listConsumers, disconnectAll, outage, outageRemaining, streamState } from './stream.js';

const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../public');

type Handler = (req: IncomingMessage, res: ServerResponse, p: Record<string, string>, ctx: { url: URL; body: any; base: string }) => unknown;
const routes: Array<{ method: string; re: RegExp; keys: string[]; h: Handler }> = [];
function route(method: string, path: string, h: Handler) {
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$');
  routes.push({ method, re, keys, h });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function errorBody(e: OhipError, path: string) {
  return {
    type: `https://www.rfc-editor.org/rfc/rfc9110.html#status.${e.status}`,
    title: e.title,
    status: e.status,
    'o:errorCode': e.errorCode,
    'o:errorPath': path,
    'o:errorDetails': [{ type: 'error', title: e.title, 'o:errorCode': e.errorCode }],
  };
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  const ct = String(req.headers['content-type'] ?? '');
  if (ct.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  try {
    return JSON.parse(raw);
  } catch {
    throw new OhipError(400, 'Request body is not valid JSON', 'REQ-400');
  }
}

const first = <X>(v: X | X[] | undefined): X | undefined => (Array.isArray(v) ? v[0] : v);
const ok = (base: string, extra: object = {}) => ({ links: [], warnings: [], ...extra });

function checkHotel(h: string, req: IncomingMessage) {
  if (!config.strictHotel) return;
  const hdr = String(req.headers['x-hotelid'] ?? h);
  if (h !== config.hotelId || hdr !== config.hotelId) throw new OhipError(403, `Hotel ${h} is not configured in this mock`, 'HOTEL-403');
}

function checkAuth(req: IncomingMessage) {
  const err = restAuthError(req);
  if (err) throw new OhipError(401, err, 'AUTH-401');
}

// ---------------------------------------------------------------------------
// Paging (see README: OFFSET_MODE)
// ---------------------------------------------------------------------------
const OFFSET_MODE = (process.env.OFFSET_MODE ?? 'page') as 'page' | 'item';
function page<X>(items: X[], offsetIn: unknown, limitIn: unknown) {
  const limit = Math.max(1, Math.min(5000, Number(limitIn) || 20));
  const off = Number(offsetIn) || 0;
  let start: number, respOffset: number;
  if (OFFSET_MODE === 'item') {
    start = off;
    respOffset = off + limit;
  } else {
    const p = Math.max(1, off);
    start = (p - 1) * limit;
    respOffset = p * limit;
  }
  const slice = items.slice(start, start + limit);
  return { slice, meta: { totalPages: Math.max(1, Math.ceil(items.length / limit)), offset: respOffset, limit, hasMore: start + limit < items.length, totalResults: items.length } };
}

const STATUS_FILTER: Record<string, (r: Reservation) => boolean> = {
  InHouse: (r) => r.status === 'InHouse',
  CheckedIn: (r) => r.status === 'InHouse',
  DueOut: (r) => store.computedStatus(r) === 'DueOut',
  DueIn: (r) => store.computedStatus(r) === 'DueIn',
  Reserved: (r) => r.status === 'Reserved',
  CheckedOut: (r) => r.status === 'CheckedOut',
  Cancelled: (r) => r.status === 'Cancelled',
  Canceled: (r) => r.status === 'Cancelled',
};

function searchReservations(c: Record<string, any>) {
  const statuses: string[] = ([] as string[]).concat(c.reservationStatuses ?? c.reservationStatus ?? []).filter(Boolean);
  let list = [...store.reservations.values()];
  if (statuses.length) list = list.filter((r) => statuses.some((s) => STATUS_FILTER[s]?.(r)));
  if (c.roomId) list = list.filter((r) => r.roomId === String(c.roomId));
  if (c.surname) list = list.filter((r) => store.profiles.get(r.profileId)?.surname.toLowerCase().startsWith(String(c.surname).toLowerCase()));
  if (c.givenName) list = list.filter((r) => store.profiles.get(r.profileId)?.givenName.toLowerCase().startsWith(String(c.givenName).toLowerCase()));
  if (c.arrivalStartDate) list = list.filter((r) => r.arrivalDate >= c.arrivalStartDate);
  if (c.arrivalEndDate) list = list.filter((r) => r.arrivalDate <= c.arrivalEndDate);
  if (c.departureStartDate) list = list.filter((r) => r.departureDate >= c.departureStartDate);
  if (c.departureEndDate) list = list.filter((r) => r.departureDate <= c.departureEndDate);
  if (c.confirmationNumberList) {
    const set = new Set([].concat(c.confirmationNumberList).map(String));
    list = list.filter((r) => set.has(r.confirmationNo));
  }
  return list;
}

function queryObj(url: URL) {
  const o: Record<string, any> = {};
  for (const k of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(k);
    o[k] = all.length > 1 ? all : all[0];
  }
  if (o.reservationStatuses && !Array.isArray(o.reservationStatuses)) o.reservationStatuses = [o.reservationStatuses];
  return o;
}

// ---------------------------------------------------------------------------
// Request body -> model (lenient: accepts OHIP shapes)
// ---------------------------------------------------------------------------
function reservationFromBody(b: any): Partial<Reservation> & { profile?: Partial<Profile> } {
  const x = first(b?.reservations?.reservation) ?? first(b?.reservations) ?? b?.reservation ?? b ?? {};
  const rs = x.roomStay ?? {};
  const rr = first(rs.roomRates) ?? {};
  const g = first(x.reservationGuests) ?? {};
  const prof = g.profileInfo ?? {};
  const pid = first(prof.profileIdList)?.id;
  const name = first(prof.profile?.customer?.personName);
  return {
    arrivalDate: rs.arrivalDate ?? rr.start ?? x.arrivalDate,
    departureDate: rs.departureDate ?? rr.end ?? x.departureDate,
    roomType: rr.roomType ?? x.roomType,
    roomId: rr.roomId ?? x.roomId,
    ratePlanCode: rr.ratePlanCode ?? x.ratePlanCode,
    rateAmount: first(rr.rates?.rate)?.base?.amountBeforeTax ?? x.rateAmount,
    adults: rr.guestCounts?.adults ?? rs.guestCounts?.adults ?? x.adults,
    children: rr.guestCounts?.children ?? rs.guestCounts?.children ?? x.children,
    marketCode: rr.marketCode ?? x.marketCode,
    sourceCode: rr.sourceCode ?? x.sourceCode,
    paymentMethod: first(x.reservationPaymentMethods)?.paymentMethod ?? x.paymentMethod,
    specialRequest: x.specialRequest,
    profileId: pid ?? x.profileId,
    profile: name ? { givenName: name.givenName, surname: name.surname } : x.profile,
  };
}

function profileFromBody(b: any): Partial<Profile> {
  const d = b?.profileDetails ?? b?.profile ?? b ?? {};
  const name = first(d.customer?.personName) ?? {};
  const addr = first(d.addresses?.addressInfo)?.address ?? {};
  return {
    givenName: name.givenName ?? d.givenName,
    surname: name.surname ?? d.surname,
    email: first(d.emails?.emailInfo)?.email?.emailAddress ?? d.email,
    phone: first(d.telephones?.telephoneInfo)?.telephone?.phoneNumber ?? d.phone,
    addressLine: first(addr.addressLine) ?? d.addressLine,
    city: addr.cityName ?? d.city,
    state: addr.state ?? d.state,
    postalCode: addr.postalCode ?? d.postalCode,
    country: addr.country?.code ?? d.country,
    language: d.customer?.language ?? d.language,
    nationality: d.customer?.citizenCountry?.code ?? d.nationality,
    birthDate: d.customer?.birthDate ?? d.birthDate,
    vip: d.customer?.vip?.vipCode ?? d.vip,
  };
}

function messageFromBody(b: any) {
  const m = first(b?.guestMessages) ?? b ?? {};
  return {
    text: m.message?.messageText ?? m.text,
    typeOfMessage: m.message?.typeOfMessage ?? m.typeOfMessage,
    recipient: m.message?.recipient ?? m.recipient,
    deliveryStatus: m.delivery?.deliveryStatus ?? m.deliveryStatus,
  };
}

// ---------------------------------------------------------------------------
// OHIP REST routes
// ---------------------------------------------------------------------------
route('POST', '/oauth/v1/tokens', (req, res, _p, { body }) => {
  const r = issueToken(req, body ?? {});
  send(res, r.status, r.body);
});

// Reservations
route('GET', '/rsv/v1/hotels/:h/reservations/:id', (req, _res, p, { base }) => {
  checkHotel(p.h, req);
  return O.reservationDetail(store.getReservation(p.id), base);
});
route('GET', '/rsv/v1/hotels/:h/reservations', (req, _res, p, { url }) => {
  checkHotel(p.h, req);
  const q = queryObj(url);
  const { slice, meta } = page(searchReservations(q), q.offset, q.limit);
  return { reservations: { reservationInfo: slice.map(O.reservationInfo), ...meta }, links: [] };
});
route('POST', '/rsv/v1/hotels/:h/reservations/searches', (req, _res, p, { body }) => {
  checkHotel(p.h, req);
  const { slice, meta } = page(searchReservations(body ?? {}), body?.offset, body?.limit);
  return { reservations: { reservationInfo: slice.map(O.reservationInfo), ...meta }, links: [] };
});
route('POST', '/rsv/v1/hotels/:h/reservations', (req, res, p, { body, base }) => {
  checkHotel(p.h, req);
  const r = store.createReservation(reservationFromBody(body));
  const href = `${base}/rsv/v1/hotels/${r.hotelId}/reservations/${r.id}`;
  send(res, 201, { reservations: { reservationIdList: [{ id: r.id, type: 'Reservation' }, { id: r.confirmationNo, type: 'Confirmation' }] }, links: [{ href, rel: 'self', templated: false, method: 'GET', operationId: 'getReservation' }], warnings: [] }, { Location: href });
});
route('PUT', '/rsv/v1/hotels/:h/reservations/:id', (req, _res, p, { body, base }) => {
  checkHotel(p.h, req);
  const patch = reservationFromBody(body);
  delete patch.profileId;
  delete patch.profile;
  return O.reservationDetail(store.updateReservation(p.id, patch), base);
});
route('POST', '/rsv/v1/hotels/:h/reservations/:id/cancellations', (req, _res, p, { body }) => {
  checkHotel(p.h, req);
  const reason = body?.reason?.code ?? first(body?.reservations)?.reason?.code ?? body?.reasonCode;
  const r = store.cancelReservation(p.id, reason);
  return ok('', { cxlActivityLog: [{ reservationIdList: [{ id: r.id, type: 'Reservation' }], cancellationIdList: [{ id: r.cancellationNo, type: 'Cancellation' }], reason: { code: r.cancellationReason } }] });
});

// Front office: check-in / advance check-in and their reversals
route('POST', '/fof/v1/hotels/:h/reservations/:id/checkIns', (req, _res, p, { body, base }) => {
  checkHotel(p.h, req);
  const r = store.checkIn(p.id, body?.reservation?.roomId ?? body?.roomId);
  return { ...O.reservationDetail(r, base), warnings: [] };
});
route('DELETE', '/fof/v1/hotels/:h/reservations/:id/checkIns', (req, _res, p) => {
  checkHotel(p.h, req);
  store.reverseCheckIn(p.id);
  return ok('');
});
route('POST', '/fof/v1/hotels/:h/reservations/:id/advanceCheckIns', (req, _res, p) => {
  checkHotel(p.h, req);
  store.advanceCheckIn(p.id);
  return ok('');
});
route('DELETE', '/fof/v1/hotels/:h/reservations/:id/advanceCheckIns', (req, _res, p) => {
  checkHotel(p.h, req);
  store.reverseAdvanceCheckIn(p.id);
  return ok('');
});

// Cashiering
route('POST', '/csh/v1/hotels/:h/reservations/:id/checkOuts', (req, _res, p, { body }) => {
  checkHotel(p.h, req);
  if (body?.verificationOnly) {
    store.getReservation(p.id);
    return ok('');
  }
  store.checkOut(p.id);
  return ok('');
});
route('POST', '/csh/v1/hotels/:h/reservations/:id/reverseCheckOuts', (req, _res, p) => {
  checkHotel(p.h, req);
  store.reverseCheckOut(p.id);
  return ok('');
});
route('GET', '/csh/v1/hotels/:h/reservations/:id/folios', (req, _res, p) => {
  checkHotel(p.h, req);
  return O.folio(store.getReservation(p.id));
});
route('POST', '/csh/v1/hotels/:h/reservations/:id/charges', (req, res, p, { body }) => {
  checkHotel(p.h, req);
  const r = store.getReservation(p.id);
  if (r.status !== 'InHouse' && r.status !== 'Reserved') throw new OhipError(409, `Cannot post charges to a ${r.status} reservation`, 'CSH-409');
  send(res, 201, O.folioCharges(body, r));
  store.changed();
});

// Profiles
route('GET', '/crm/v1/profiles/:id', (_req, _res, p, { base }) => O.profileDetail(store.getProfile(p.id), base));
route('POST', '/crm/v1/profiles', (_req, res, _p, { body, base }) => {
  const pr = store.createProfile(profileFromBody(body));
  const href = `${base}/crm/v1/profiles/${pr.id}`;
  send(res, 201, { profileIdList: [{ id: pr.id, type: 'Profile' }], links: [{ href, rel: 'self', templated: false, method: 'GET', operationId: 'getProfile' }], warnings: [] }, { Location: href });
});
route('PUT', '/crm/v1/profiles/:id', (_req, _res, p, { body, base }) => O.profileDetail(store.updateProfile(p.id, profileFromBody(body)), base));
route('DELETE', '/crm/v1/profiles/:id', (_req, _res, p) => {
  store.deleteProfile(p.id);
  return ok('');
});

// Guest messages
route('GET', '/rsv/v1/hotels/:h/guestMessages', (req, _res, p, { url }) => {
  checkHotel(p.h, req);
  const q = queryObj(url);
  let list = [...store.messages.values()].filter((m) => !m.deleted && store.reservations.has(m.reservationId));
  if (q.room) list = list.filter((m) => store.reservations.get(m.reservationId)!.roomId === String(q.room));
  if (q.reservationId) list = list.filter((m) => m.reservationId === String(q.reservationId));
  if (q.reservationStatus) list = list.filter((m) => STATUS_FILTER[q.reservationStatus]?.(store.reservations.get(m.reservationId)!) ?? true);
  list.sort((a, b) => Number(b.id) - Number(a.id));
  const { slice, meta } = page(list, q.offset, q.limit ?? 100);
  return { guestMessages: slice.map(O.guestMessage), ...meta, links: [] };
});
route('POST', '/rsv/v1/hotels/:h/reservations/:id/guestMessages', (req, res, p, { body }) => {
  checkHotel(p.h, req);
  const m = store.createMessage(p.id, messageFromBody(body));
  send(res, 201, { guestMessages: [O.guestMessage(m)], links: [], warnings: [] });
});
route('PUT', '/rsv/v1/hotels/:h/reservations/:id/guestMessages/:mid', (req, _res, p, { body }) => {
  checkHotel(p.h, req);
  const m = store.getMessage(p.mid);
  if (m.reservationId !== p.id) throw new OhipError(404, `Guest message ${p.mid} does not belong to reservation ${p.id}`, 'RSV-GM-404');
  store.updateMessage(p.mid, messageFromBody(body));
  return ok('');
});
route('DELETE', '/rsv/v1/hotels/:h/reservations/:id/guestMessages/:mid', (req, _res, p) => {
  checkHotel(p.h, req);
  const m = store.getMessage(p.mid);
  if (m.reservationId !== p.id) throw new OhipError(404, `Guest message ${p.mid} does not belong to reservation ${p.id}`, 'RSV-GM-404');
  store.deleteMessage(p.mid);
  return ok('');
});

// Housekeeping + config
route('PUT', '/hsk/v1/hotels/:h/serviceRequests', (req, _res, p) => {
  checkHotel(p.h, req);
  return ok('');
});
route('GET', '/ent/config/v1/languages', () => O.languages());

// ---------------------------------------------------------------------------
// Control API used by the web UI (/mock/api/...)
// ---------------------------------------------------------------------------
function resView(r: Reservation) {
  const p = store.profiles.get(r.profileId);
  return { ...r, computedStatus: store.computedStatus(r), guestName: p ? `${p.surname}, ${p.givenName}` : '', messageCount: store.messagesFor(r.id).length };
}

function info(base: string) {
  const ws = base.replace(/^http/, 'ws');
  return {
    hotelId: config.hotelId,
    chainCode: config.chainCode,
    appKey: config.appKey,
    appKeyHash: appKeyHash(config.appKey),
    wsUrl: `${ws}/subscriptions?key=${appKeyHash(config.appKey)}`,
    subprotocol: 'graphql-transport-ws',
    authRequired: authSettings.required,
    tokenTtlSeconds: authSettings.tokenTtlSeconds,
    credentials: { ...creds },
    replayInclusive: config.replayInclusive,
    moduleNameCase: config.moduleNameCase,
    offsetMode: OFFSET_MODE,
    businessDate: store.businessDate,
    persistence: persistence ? persistence.path : 'off (in memory)',
    exampleQuery: `subscription { newEvent(input: { chainCode: "${config.chainCode}" }) { metadata { offset uniqueEventId } moduleName eventName primaryKey timestamp hotelId publisherId actionInstanceId detail { oldValue newValue elementName scopeFrom scopeTo } } }`,
  };
}

route('GET', '/mock/api/info', (_q, _s, _p, { base }) => info(base));
route('GET', '/mock/api/rooms', () => store.rooms());
route('GET', '/mock/api/state', (_q, _s, _p, { base }) => ({
  info: info(base),
  reservations: [...store.reservations.values()].map(resView).reverse(),
  profiles: [...store.profiles.values()].filter((p) => !p.deleted).reverse(),
  messages: [...store.messages.values()].filter((m) => !m.deleted).map((m) => ({ ...m, roomId: store.reservations.get(m.reservationId)?.roomId ?? '' })).reverse(),
  jobs: [...store.jobs.values()].reverse().slice(0, 20),
  chaos: eventLog.chaos,
  stats: eventLog.stats,
  consumers: listConsumers(),
  outageRemaining: outageRemaining(),
  eventCount: eventLog.all().length,
  latestOffset: eventLog.latest()?.metadata.offset ?? null,
}));
route('GET', '/mock/api/events', (_q, _s, _p, { url }) => {
  const limit = Number(url.searchParams.get('limit') ?? 300);
  const after = url.searchParams.get('after');
  const all = eventLog.all();
  return after ? eventLog.since(Number(after), false).slice(-limit) : all.slice(-limit);
});
route('POST', '/mock/api/events/replay', (_q, _s, _p, { body }) => {
  const offsets: string[] = (Array.isArray(body?.offsets) ? body.offsets : []).map(String).sort((a: string, b: string) => Number(a) - Number(b));
  if (!offsets.length) throw new OhipError(400, 'offsets is required');
  const keep = !!body?.keepUniqueEventId;
  if (offsets.length === 1 && !body?.intervalMs) {
    try {
      return eventLog.republish(offsets[0], keep);
    } catch (e: any) {
      throw new OhipError(404, e.message);
    }
  }
  return store.startJob(`Play ${offsets.length} event(s)`, offsets, Number(body?.intervalMs) || 0, (o) => eventLog.republish(o, keep).metadata.offset);
});
route('POST', '/mock/api/events', (_q, _s, _p, { body }) => {
  if (!body?.eventName || !body?.primaryKey) throw new OhipError(400, 'eventName and primaryKey are required');
  return eventLog.publish({
    module: body.moduleName ?? 'Reservation',
    moduleNameRaw: body.moduleName,
    eventName: String(body.eventName),
    primaryKey: String(body.primaryKey),
    hotelId: body.hotelId,
    detail: Array.isArray(body.detail) ? body.detail : [],
  });
});

route('POST', '/mock/api/reservations', (_q, _s, _p, { body }) => resView(store.createReservation(body ?? {})));
route('PUT', '/mock/api/reservations/:id', (_q, _s, p, { body }) => resView(store.updateReservation(p.id, body ?? {})));
route('POST', '/mock/api/reservations/bulk', (_q, _s, _p, { body }) => store.bulkCreate(body ?? {}));
route('POST', '/mock/api/reservations/:id/messages', (_q, _s, p, { body }) => store.createMessage(p.id, body ?? {}));
route('POST', '/mock/api/reservations/:id/:action', (_q, _s, p, { body }) => resView(store.runAction(p.id, p.action, body ?? {})));
route('POST', '/mock/api/bulk-action', (_q, _s, _p, { body }) => {
  const ids: string[] = Array.isArray(body?.ids) ? body.ids.map(String) : [];
  if (!ids.length) throw new OhipError(400, 'ids is required');
  return store.bulkAction(ids, String(body.action), Number(body.intervalMs) || 0, body.body ?? {});
});
route('POST', '/mock/api/profiles', (_q, _s, _p, { body }) => store.createProfile(body ?? {}));
route('PUT', '/mock/api/profiles/:id', (_q, _s, p, { body }) => store.updateProfile(p.id, body ?? {}));
route('DELETE', '/mock/api/profiles/:id', (_q, _s, p) => store.deleteProfile(p.id));
route('PUT', '/mock/api/messages/:id', (_q, _s, p, { body }) => store.updateMessage(p.id, body ?? {}));
route('DELETE', '/mock/api/messages/:id', (_q, _s, p) => store.deleteMessage(p.id));
route('POST', '/mock/api/jobs/:id/cancel', (_q, _s, p) => {
  const j = store.jobs.get(p.id);
  if (!j) throw new OhipError(404, 'job not found');
  if (j.status === 'running') j.status = 'cancelled';
  store.changed();
  return j;
});
route('PUT', '/mock/api/chaos', (_q, _s, _p, { body }) => {
  const c = body as ChaosSettings;
  const wasPaused = eventLog.chaos.paused;
  eventLog.chaos = {
    drop: { enabled: !!c.drop?.enabled, rate: clamp01(c.drop?.rate) },
    duplicate: { enabled: !!c.duplicate?.enabled, rate: clamp01(c.duplicate?.rate) },
    delay: { enabled: !!c.delay?.enabled, ms: Math.max(0, Number(c.delay?.ms) || 0), jitterMs: Math.max(0, Number(c.delay?.jitterMs) || 0) },
    reorder: { enabled: !!c.reorder?.enabled, window: Math.max(2, Number(c.reorder?.window) || 3) },
    paused: !!c.paused,
  };
  if (wasPaused && !eventLog.chaos.paused) eventLog.resume();
  store.changed();
  return eventLog.chaos;
});
const clamp01 = (n: unknown) => Math.min(1, Math.max(0, Number(n) || 0));
route('PUT', '/mock/api/auth', (_q, _s, _p, { body }) => {
  if (body?.required !== undefined) authSettings.required = !!body.required;
  if (body?.tokenTtlSeconds !== undefined) authSettings.tokenTtlSeconds = Math.max(5, Number(body.tokenTtlSeconds) || 3600);
  store.changed();
  return authSettings;
});
route('POST', '/mock/api/auth/token', () => mintToken(creds.clientId, 'client_credentials'));
route('POST', '/mock/api/auth/revoke', () => {
  revokeAll();
  store.changed();
  const closed = authSettings.required ? disconnectAll(4401, 'Unauthorized - Invalid credentials.') : 0;
  return { generation: authSettings.generation, closed };
});
route('POST', '/mock/api/stream/disconnect', (_q, _s, _p, { body }) => ({ closed: disconnectAll(Number(body?.code) || 1000, String(body?.reason ?? 'Normal Close')) }));
route('POST', '/mock/api/stream/outage', (_q, _s, _p, { body }) => ({ closed: outage(Number(body?.seconds) || 30) }));
route('POST', '/mock/api/reset', (_q, _s, _p, { body }) => {
  store.reset(body?.count !== undefined ? Number(body.count) : config.seedCount);
  if (body?.clearEvents) eventLog.reset();
  return { reservations: store.reservations.size };
});
route('PUT', '/mock/api/business-date', (_q, _s, _p, { body }) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body?.date ?? '')) throw new OhipError(400, 'date must be YYYY-MM-DD');
  store.businessDate = body.date;
  store.changed();
  return { businessDate: store.businessDate };
});

// ---------------------------------------------------------------------------
// Server-sent events for the UI (the UI never takes the streaming lock)
// ---------------------------------------------------------------------------
const sseClients = new Set<ServerResponse>();
function sse(event: string, data: unknown) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) c.write(msg);
}
let changeTimer: NodeJS.Timeout | undefined;
const notifyChanged = () => {
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = undefined;
    sse('changed', {});
  }, 250);
};
store.on('changed', notifyChanged);
streamState.on('changed', notifyChanged);
eventLog.on('event', (e: OhipEvent) => sse('event', e));
eventLog.on('chaos', (c) => sse('chaos', c));
eventLog.on('reset', () => sse('reset', {}));

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? `localhost:${config.port}`;
  const proto = req.headers['x-forwarded-proto'] ?? 'http';
  const base = `${proto}://${host}`;
  const url = new URL(req.url ?? '/', base);
  const path = url.pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') return send(res, 204, undefined);

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(readFileSync(resolve(PUBLIC_DIR, 'index.html')));
  }
  if (req.method === 'GET' && path === '/mock/api/sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    sseClients.add(res);
    const ka = setInterval(() => res.write(': ka\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ka);
      sseClients.delete(res);
    });
    return;
  }

  try {
    const r = routes.find((x) => x.method === req.method && x.re.test(path));
    if (!r) throw new OhipError(404, `No mock route for ${req.method} ${path}`, 'ROUTE-404');
    const m = path.match(r.re)!;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    if (!path.startsWith('/mock/') && !path.startsWith('/oauth/')) checkAuth(req);
    const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
    const out = await r.h(req, res, params, { url, body, base });
    if (!res.headersSent) send(res, 200, out);
  } catch (e: any) {
    const err = e instanceof OhipError ? e : new OhipError(500, e?.message ?? 'Internal error', 'MOCK-500');
    if (!(e instanceof OhipError)) console.error(e);
    if (!res.headersSent) send(res, err.status, errorBody(err, path));
  }
});

const persistence = initPersistence();
if (!persistence?.restored) store.reset();
attachStreaming(server);
const shutdown = () => {
  persistence?.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
server.listen(config.port, () => {
  const i = info(`http://localhost:${config.port}`);
  console.log(`OHIP mock utility on http://localhost:${config.port}`);
  console.log(`  UI:        http://localhost:${config.port}/`);
  console.log(`  Streaming: ${i.wsUrl}  (subprotocol ${i.subprotocol}, chainCode ${i.chainCode})`);
  console.log(`  Hotel ${config.hotelId}, ${store.reservations.size} reservations, ${eventLog.all().length} buffered events, business date ${store.businessDate}`);
  console.log(persistence ? `  SQLite:    ${persistence.path} (${persistence.restored ? 'restored previous state' : 'new database, seeded'})` : '  SQLite:    off, state is in memory only');
});
