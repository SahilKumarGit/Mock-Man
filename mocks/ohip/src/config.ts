import { createHash } from 'node:crypto';

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

export const config = {
  port: Number(env('PORT', '3000')),
  hotelId: env('HOTEL_ID', 'OHIPSB02'),
  hotelName: env('HOTEL_NAME', 'Partner Shared Sandbox 2'),
  chainCode: env('CHAIN_CODE', 'OHIPCHAIN'),
  appKey: env('APP_KEY', 'mock-app-key'),
  publisherId: env('PUBLISHER_ID', '15951'),
  userName: env('USER_NAME', 'OHIPMOCK'),
  currency: env('CURRENCY', 'USD'),
  /** Number of reservations generated on start (silently, no events). */
  seedCount: Number(env('SEED_COUNT', '25')),
  /** First offset handed out by the event log. */
  offsetStart: Number(env('OFFSET_START', '1000')),
  /** Max events kept for replay (ring buffer). */
  eventBufferSize: Number(env('EVENT_BUFFER_SIZE', '100000')),
  /** Retention window for replay; OHIP keeps 7 days. */
  retentionMs: Number(env('RETENTION_HOURS', '168')) * 3600_000,
  /** OHIP replays "from that offset onward": the event at the offset is included. */
  replayInclusive: bool('REPLAY_INCLUSIVE', true),
  /** "upper" gives RESERVATION / PROFILE (as in Oracle's guest message sample); "title" gives Reservation / Profile. */
  moduleNameCase: env('MODULE_NAME_CASE', 'upper') as 'upper' | 'title',
  /** Require the hashed app key in ?key= and a token issued by /oauth/v1/tokens. */
  strictAuth: bool('STRICT_AUTH', false),
  /** Reject REST calls whose x-hotelid / path hotel differs from HOTEL_ID. */
  strictHotel: bool('STRICT_HOTEL', false),
  /** connection_init must arrive within this many ms (OHIP: 5s, close 4408). */
  connectionInitTimeoutMs: Number(env('CONNECTION_INIT_TIMEOUT_MS', '5000')),
  /** SQLite file for persistence. Set DB_PATH=off to keep everything in memory only. */
  dbPath: env('DB_PATH', './data/ohip-mock.sqlite'),
  /** Business date of the mock hotel; defaults to today (UTC). */
  businessDate: env('BUSINESS_DATE', new Date().toISOString().slice(0, 10)),
};

export const appKeyHash = (key: string) => createHash('sha256').update(key).digest('hex');
