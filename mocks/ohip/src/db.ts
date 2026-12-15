// SQLite persistence. The in-memory Store stays the source of truth while the
// process runs; every change is written through to SQLite in small batched
// transactions so a restart picks up exactly where it stopped: reservations,
// profiles, guest messages, the event log (offsets), consumer positions,
// id sequences, business date and chaos settings.
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config } from './config.js';
import { store, type Reservation, type Profile, type GuestMessage } from './store.js';
import { eventLog, type OhipEvent } from './events.js';
import { authSettings } from './auth.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS guest_messages (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (offset INTEGER PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS consumer_positions (consumer TEXT PRIMARY KEY, offset INTEGER NOT NULL);
`;

export interface Persistence {
  path: string;
  restored: boolean;
  counts(): Record<string, number>;
  flush(): void;
  close(): void;
}

/** Opens the database and restores state. Returns null when persistence is disabled. */
export function initPersistence(): Persistence | null {
  if (!config.dbPath || config.dbPath === 'off' || config.dbPath === 'false') return null;
  const path = config.dbPath === ':memory:' ? ':memory:' : resolve(config.dbPath);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(SCHEMA);

  const q = {
    getMeta: db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    upRes: db.prepare('INSERT INTO reservations (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
    upProf: db.prepare('INSERT INTO profiles (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
    upMsg: db.prepare('INSERT INTO guest_messages (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'),
    insEvent: db.prepare('INSERT OR REPLACE INTO events (offset, data) VALUES (?, ?)'),
    trimEvents: db.prepare('DELETE FROM events WHERE offset < ?'),
    upPos: db.prepare('INSERT INTO consumer_positions (consumer, offset) VALUES (?, ?) ON CONFLICT(consumer) DO UPDATE SET offset = excluded.offset'),
  };

  // ------------------------------------------------------------- restore
  const restored = !!q.getMeta.get('initialized');
  if (restored) {
    const rows = <T>(table: string) => (db.prepare(`SELECT data FROM ${table}`).all() as { data: string }[]).map((r) => JSON.parse(r.data) as T);
    store.reservations = new Map(rows<Reservation>('reservations').sort((a, b) => Number(a.id) - Number(b.id)).map((r) => [r.id, r]));
    store.profiles = new Map(rows<Profile>('profiles').sort((a, b) => Number(a.id) - Number(b.id)).map((p) => [p.id, p]));
    store.messages = new Map(rows<GuestMessage>('guest_messages').sort((a, b) => Number(a.id) - Number(b.id)).map((m) => [m.id, m]));
    const seq = q.getMeta.get('seq');
    if (seq) Object.assign(store.seq, JSON.parse(seq.value), { job: 0 });
    const bd = q.getMeta.get('businessDate');
    // An explicit BUSINESS_DATE env var wins over the saved one.
    if (bd && !process.env.BUSINESS_DATE) store.businessDate = bd.value;
    const rooms = q.getMeta.get('rooms');
    if (rooms) store.customRooms = JSON.parse(rooms.value);
    const chaos = q.getMeta.get('chaos');
    if (chaos) eventLog.chaos = { ...eventLog.chaos, ...JSON.parse(chaos.value), paused: false };
    const auth = q.getMeta.get('auth');
    if (auth) {
      const a = JSON.parse(auth.value);
      authSettings.generation = Number(a.generation) || 0;
      if (a.tokenTtlSeconds) authSettings.tokenTtlSeconds = a.tokenTtlSeconds;
      // STRICT_AUTH env var, when set, wins over the saved toggle.
      if (process.env.STRICT_AUTH === undefined) authSettings.required = !!a.required;
    }
    const events = (db.prepare('SELECT data FROM events ORDER BY offset').all() as { data: string }[]).map((r) => JSON.parse(r.data) as OhipEvent);
    const next = q.getMeta.get('nextOffset');
    const positions = (db.prepare('SELECT consumer, offset FROM consumer_positions').all() as { consumer: string; offset: number }[]).map((r) => [r.consumer, r.offset] as [string, number]);
    eventLog.load(events, next ? Number(next.value) : config.offsetStart, positions);
  }

  // ------------------------------------------------------------- write-through
  const pendingEvents: OhipEvent[] = [];
  const pendingPositions = new Map<string, number>();
  let scheduled = false;

  const flush = db.transaction(() => {
    const d = store.dirty;
    for (const id of d.res) {
      const r = store.reservations.get(id);
      if (r) q.upRes.run(id, JSON.stringify(r));
    }
    for (const id of d.prof) {
      const p = store.profiles.get(id);
      if (p) q.upProf.run(id, JSON.stringify(p));
    }
    for (const id of d.msg) {
      const m = store.messages.get(id);
      if (m) q.upMsg.run(id, JSON.stringify(m));
    }
    d.res.clear();
    d.prof.clear();
    d.msg.clear();
    for (const e of pendingEvents.splice(0)) q.insEvent.run(Number(e.metadata.offset), JSON.stringify(e));
    const oldest = eventLog.oldestOffset();
    if (oldest !== undefined) q.trimEvents.run(oldest);
    for (const [k, v] of pendingPositions) q.upPos.run(k, v);
    pendingPositions.clear();
    if (d.meta) {
      q.setMeta.run('seq', JSON.stringify(store.seq));
      q.setMeta.run('businessDate', store.businessDate);
      q.setMeta.run('nextOffset', String(eventLog.peekNextOffset()));
      q.setMeta.run('chaos', JSON.stringify(eventLog.chaos));
      q.setMeta.run('rooms', JSON.stringify(store.customRooms));
      q.setMeta.run('auth', JSON.stringify(authSettings));
      q.setMeta.run('initialized', new Date().toISOString());
      d.meta = false;
    }
  });

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      try {
        flush();
      } catch (e) {
        console.error('[sqlite] flush failed:', e);
      }
    });
  };

  store.on('dirty', schedule);
  eventLog.on('event', (e: OhipEvent) => {
    pendingEvents.push(e);
    store.dirty.meta = true; // nextOffset moved
    schedule();
  });
  eventLog.on('position', (consumer: string, offset: number) => {
    pendingPositions.set(consumer, offset);
    schedule();
  });
  store.on('reset', () => {
    db.exec('DELETE FROM reservations; DELETE FROM profiles; DELETE FROM guest_messages;');
    store.dirty.meta = true;
  });
  eventLog.on('reset', () => {
    db.exec('DELETE FROM events; DELETE FROM consumer_positions;');
    pendingEvents.length = 0;
    pendingPositions.clear();
    store.dirty.meta = true;
    schedule();
  });

  return {
    path,
    restored,
    counts: () => ({
      reservations: (db.prepare('SELECT count(*) n FROM reservations').get() as { n: number }).n,
      profiles: (db.prepare('SELECT count(*) n FROM profiles').get() as { n: number }).n,
      guestMessages: (db.prepare('SELECT count(*) n FROM guest_messages').get() as { n: number }).n,
      events: (db.prepare('SELECT count(*) n FROM events').get() as { n: number }).n,
    }),
    flush: () => flush(),
    close: () => {
      try {
        flush();
      } finally {
        db.close();
      }
    },
  };
}
