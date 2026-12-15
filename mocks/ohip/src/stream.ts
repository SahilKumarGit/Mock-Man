// OHIP Streaming API mock: GraphQL subscription `newEvent` over graphql-ws
// (subprotocol graphql-transport-ws) at /subscriptions?key=SHA256(appKey).
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
import { useServer } from 'graphql-ws/use/ws';
import { buildSchema, GraphQLError, type GraphQLObjectType } from 'graphql';
import { config } from './config.js';
import { eventLog, deltaView, type OhipEvent, type Subscriber } from './events.js';
import { authSettings, verifyToken, appKeyHashOk } from './auth.js';

export const typeDefs = /* GraphQL */ `
  input NewEventInput {
    chainCode: String!
    hotelCode: String
    "Replay from this offset (a string). Events from this offset onward are sent first."
    offset: String
    "\\"highest\\" starts from the most recent event only."
    offsetType: String
    "Only send detail elements whose value changed."
    delta: Boolean
  }
  type Metadata {
    offset: String
    uniqueEventId: String
  }
  type Detail {
    oldValue: String
    newValue: String
    elementName: String
    scopeFrom: String
    scopeTo: String
    elementType: String
    elementRole: String
    elementSequence: Int
  }
  type Event {
    metadata: Metadata
    moduleName: String
    eventName: String
    primaryKey: String
    timestamp: String
    hotelId: String
    chainCode: String
    publisherId: String
    actionInstanceId: String
    detail: [Detail]
  }
  type Query {
    ping: String
  }
  type Subscription {
    newEvent(input: NewEventInput!): Event
  }
`;

export const schema = buildSchema(typeDefs);

// ---------------------------------------------------------------------------
// Connection bookkeeping (shown in the UI)
// ---------------------------------------------------------------------------
export interface ConsumerInfo {
  connId: string;
  remote: string;
  keyHash: string;
  connectedAt: string;
  initPayloadKeys: string[];
  authOk: boolean;
  authError?: string;
  subscriptions: Array<{ id: string; chainCode: string; hotelCode?: string; delta: boolean; offset?: string; offsetType?: string; replayed: number }>;
  lastOffset?: string;
  received: number;
}

export const streamState = new EventEmitter();
const consumers = new Map<WebSocket, ConsumerInfo>();
/** single-consumer lock: keyHash|chainCode -> socket */
const locks = new Map<string, WebSocket>();
let outageUntil = 0;

export function listConsumers(): ConsumerInfo[] {
  return [...consumers.values()];
}

export function disconnectAll(code = 1000, reason = 'Normal Close') {
  let n = 0;
  for (const s of consumers.keys()) {
    s.close(code, reason);
    n++;
  }
  return n;
}

/** Simulate an OCI Streaming outage: drop sockets with 4504 and refuse new ones. */
export function outage(seconds: number) {
  outageUntil = Date.now() + seconds * 1000;
  return disconnectAll(4504, 'Service Timeout');
}

export function outageRemaining() {
  return Math.max(0, Math.ceil((outageUntil - Date.now()) / 1000));
}

const changed = () => streamState.emit('changed');

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------
interface Ctx {
  socket: WebSocket;
  info: ConsumerInfo;
  subId: string;
}

function makeQueue(onReturn: () => void) {
  const buf: OhipEvent[] = [];
  let waiting: ((r: IteratorResult<OhipEvent>) => void) | null = null;
  let done = false;
  const it: AsyncIterableIterator<OhipEvent> = {
    next() {
      if (buf.length) return Promise.resolve({ value: buf.shift()!, done: false });
      if (done) return Promise.resolve({ value: undefined, done: true });
      return new Promise((r) => (waiting = r));
    },
    return() {
      done = true;
      onReturn();
      if (waiting) waiting({ value: undefined, done: true });
      waiting = null;
      return Promise.resolve({ value: undefined, done: true });
    },
    [Symbol.asyncIterator]() {
      return it;
    },
  };
  return {
    push(e: OhipEvent) {
      if (done) return;
      if (waiting) {
        const w = waiting;
        waiting = null;
        w({ value: e, done: false });
      } else buf.push(e);
    },
    it,
  };
}

const subField = (schema.getSubscriptionType() as GraphQLObjectType).getFields().newEvent;

subField.subscribe = (_root: unknown, args: { input: { chainCode: string; hotelCode?: string; offset?: string; offsetType?: string; delta?: boolean } }, ctx: Ctx) => {
  const { input } = args;
  const { socket, info } = ctx;
  if (input.chainCode !== config.chainCode) {
    setImmediate(() => socket.close(4403, 'Forbidden - You are not authorized to access the resource.'));
    throw new GraphQLError(`Chain ${input.chainCode} is not enabled for streaming`);
  }
  const lockKey = `${info.keyHash}|${input.chainCode}`;
  const holder = locks.get(lockKey);
  if (holder && holder !== socket && holder.readyState === holder.OPEN) {
    setImmediate(() => socket.close(4409, 'Too Many Requests'));
    throw new GraphQLError('Another consumer is already subscribed for this application key and chain');
  }
  locks.set(lockKey, socket);

  // Work out where the stream starts.
  let replay: OhipEvent[] = [];
  if (input.offset !== undefined && input.offset !== null && input.offset !== '') {
    const n = Number(input.offset);
    if (!Number.isFinite(n)) throw new GraphQLError(`offset must be a numeric string, got "${input.offset}"`);
    replay = eventLog.since(n, config.replayInclusive);
  } else if (input.offsetType === 'highest') {
    const l = eventLog.latest();
    replay = l ? [l] : [];
  } else if (input.offsetType === 'lowest') {
    replay = [...eventLog.all()];
  } else if (eventLog.positions.has(lockKey)) {
    replay = eventLog.since(eventLog.positions.get(lockKey)!, false);
  }
  if (input.hotelCode) replay = replay.filter((e) => e.hotelId === input.hotelCode);

  const subInfo = { id: ctx.subId, chainCode: input.chainCode, hotelCode: input.hotelCode, delta: !!input.delta, offset: input.offset, offsetType: input.offsetType, replayed: replay.length };
  info.subscriptions.push(subInfo);

  const subscriberId = randomUUID();
  const q = makeQueue(() => {
    eventLog.removeSubscriber(subscriberId);
    info.subscriptions = info.subscriptions.filter((s) => s !== subInfo);
    changed();
  });
  for (const e of replay) q.push(e);
  const sub: Subscriber = {
    id: subscriberId,
    consumerKey: lockKey,
    hotelCode: input.hotelCode,
    deliver: (e) => q.push(e),
    reorderBuf: [],
    pausedBuf: [],
  };
  eventLog.addSubscriber(sub);
  changed();
  return q.it;
};

subField.resolve = (evt: OhipEvent, args: { input: { chainCode: string; delta?: boolean } }, ctx: Ctx) => {
  const lockKey = `${ctx.info.keyHash}|${args.input.chainCode}`;
  const n = Number(evt.metadata.offset);
  if (n > (eventLog.positions.get(lockKey) ?? -Infinity)) {
    eventLog.positions.set(lockKey, n);
    eventLog.emit('position', lockKey, n);
  }
  ctx.info.lastOffset = evt.metadata.offset;
  ctx.info.received++;
  streamState.emit('delivered');
  return args.input.delta ? deltaView(evt) : evt;
};

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
export function attachStreaming(server: Server) {
  const wss = new WebSocketServer({ server, path: '/subscriptions' });

  wss.on('connection', (socket, req) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const keyHash = url.searchParams.get('key') ?? '';
    const info: ConsumerInfo = {
      connId: randomUUID().slice(0, 8),
      remote: String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? ''),
      keyHash,
      connectedAt: new Date().toISOString(),
      initPayloadKeys: [],
      authOk: false,
      subscriptions: [],
      received: 0,
    };
    consumers.set(socket, info);
    changed();
    if (Date.now() < outageUntil) {
      socket.close(4504, 'Service Timeout');
    }
    socket.on('close', () => {
      consumers.delete(socket);
      for (const [k, s] of locks) if (s === socket) locks.delete(k);
      changed();
    });
  });

  useServer<Record<string, unknown> | undefined, { info?: ConsumerInfo }>(
    {
      schema,
      connectionInitWaitTimeout: config.connectionInitTimeoutMs,
      context: (ctx, id) => ({ socket: ctx.extra.socket, info: consumers.get(ctx.extra.socket)!, subId: id }) as unknown as Record<string, unknown>,
      onConnect: (ctx) => {
        const socket = ctx.extra.socket;
        const info = consumers.get(socket);
        const payload = (ctx.connectionParams ?? {}) as Record<string, unknown>;
        if (info) info.initPayloadKeys = Object.keys(payload);
        const raw = String(payload.Authorization ?? payload.authorization ?? payload.token ?? payload.access_token ?? payload.accessToken ?? '');
        if (authSettings.required) {
          const keyOk = appKeyHashOk(info?.keyHash ?? '');
          const tok = verifyToken(raw);
          if (!keyOk || !tok.ok) {
            if (info) info.authError = !keyOk ? 'invalid hashed app key in ?key=' : (tok as { reason: string }).reason;
            socket.close(4401, 'Unauthorized - Invalid credentials.');
            return false;
          }
        }
        if (info) info.authOk = true;
        changed();
        return true;
      },
    },
    wss,
  );
  return wss;
}
