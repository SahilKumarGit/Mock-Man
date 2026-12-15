import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { config } from './config.js';

export interface Detail {
  oldValue: string;
  newValue: string;
  elementName: string;
  scopeFrom: string;
  scopeTo: string;
  elementType: string | null;
  elementRole: string | null;
  elementSequence: number | null;
}

export interface OhipEvent {
  metadata: { offset: string; uniqueEventId: string };
  moduleName: string;
  eventName: string;
  primaryKey: string;
  timestamp: string;
  hotelId: string;
  chainCode: string;
  publisherId: string;
  actionInstanceId: string;
  detail: Detail[];
  /** Mock-only: offset of the event this one re-plays (not part of the GraphQL schema). */
  replayOf?: string;
}

export interface EventInput {
  module: 'Reservation' | 'Profile' | string;
  eventName: string;
  primaryKey: string;
  hotelId?: string;
  detail: Array<Partial<Detail> & { elementName: string }>;
  /** Used verbatim instead of the configured module name casing. */
  moduleNameRaw?: string;
}

export interface ChaosSettings {
  drop: { enabled: boolean; rate: number };
  duplicate: { enabled: boolean; rate: number };
  delay: { enabled: boolean; ms: number; jitterMs: number };
  reorder: { enabled: boolean; window: number };
  paused: boolean;
}

export const defaultChaos = (): ChaosSettings => ({
  drop: { enabled: false, rate: 0.1 },
  duplicate: { enabled: false, rate: 0.1 },
  delay: { enabled: false, ms: 1000, jitterMs: 500 },
  reorder: { enabled: false, window: 3 },
  paused: false,
});

export interface Subscriber {
  id: string;
  consumerKey: string;
  hotelCode?: string;
  /** Receives events after chaos has been applied. */
  deliver(evt: OhipEvent): void;
  // per-subscriber chaos state
  reorderBuf: OhipEvent[];
  reorderTimer?: NodeJS.Timeout;
  pausedBuf: OhipEvent[];
}

export const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export function ohipTimestamp(d = new Date(), ms = 3): string {
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return ms === 3 ? `${base}.${pad(d.getUTCMilliseconds(), 3)}` : `${base}.0`;
}

function moduleName(m: string): string {
  return config.moduleNameCase === 'upper' ? m.toUpperCase() : m.charAt(0).toUpperCase() + m.slice(1).toLowerCase();
}

export function mkDetail(d: Partial<Detail> & { elementName: string }): Detail {
  return {
    oldValue: d.oldValue ?? '',
    newValue: d.newValue ?? '',
    elementName: d.elementName,
    scopeFrom: d.scopeFrom ?? '',
    scopeTo: d.scopeTo ?? '',
    elementType: d.elementType ?? null,
    elementRole: d.elementRole ?? null,
    elementSequence: d.elementSequence ?? null,
  };
}

export const deltaView = (e: OhipEvent): OhipEvent => ({ ...e, detail: e.detail.filter((d) => d.oldValue !== d.newValue) });

export interface DeliveryStats {
  published: number;
  delivered: number;
  dropped: number;
  duplicated: number;
  delayed: number;
  reordered: number;
}

/**
 * Append-only event log with monotonically increasing string offsets, a ring
 * buffer for replay, per-consumer positions, and chaos applied at delivery.
 */
export class EventLog extends EventEmitter {
  private events: OhipEvent[] = [];
  private nextOffset = config.offsetStart;
  private actionInstance = 7_000_000;
  private subscribers = new Map<string, Subscriber>();
  /** consumerKey -> last offset delivered (number) */
  readonly positions = new Map<string, number>();
  chaos: ChaosSettings = defaultChaos();
  stats: DeliveryStats = { published: 0, delivered: 0, dropped: 0, duplicated: 0, delayed: 0, reordered: 0 };

  reset() {
    this.events = [];
    this.nextOffset = config.offsetStart;
    this.positions.clear();
    this.stats = { published: 0, delivered: 0, dropped: 0, duplicated: 0, delayed: 0, reordered: 0 };
    this.emit('reset');
  }

  publish(input: EventInput): OhipEvent {
    const evt: OhipEvent = {
      metadata: { offset: String(this.nextOffset++), uniqueEventId: randomUUID() },
      moduleName: input.moduleNameRaw ?? moduleName(input.module),
      eventName: input.eventName,
      primaryKey: String(input.primaryKey),
      timestamp: ohipTimestamp(),
      hotelId: input.hotelId ?? config.hotelId,
      chainCode: config.chainCode,
      publisherId: config.publisherId,
      actionInstanceId: String(++this.actionInstance),
      detail: input.detail.map(mkDetail),
    };
    return this.append(evt);
  }

  /**
   * Re-publish a past event as a new one: new offset, timestamp and action
   * instance, same module/event/key/detail. keepUniqueId=true reuses the
   * original uniqueEventId to look like an OHIP redelivery.
   */
  republish(offset: string, keepUniqueId = false): OhipEvent {
    const orig = this.events.find((e) => e.metadata.offset === String(offset));
    if (!orig) throw new Error(`Event at offset ${offset} is not in the buffer`);
    const evt: OhipEvent = {
      ...structuredClone(orig),
      metadata: { offset: String(this.nextOffset++), uniqueEventId: keepUniqueId ? orig.metadata.uniqueEventId : randomUUID() },
      timestamp: ohipTimestamp(),
      actionInstanceId: String(++this.actionInstance),
      replayOf: orig.replayOf ?? orig.metadata.offset,
    };
    return this.append(evt);
  }

  private append(evt: OhipEvent): OhipEvent {
    this.events.push(evt);
    this.trim();
    this.stats.published++;
    this.emit('event', evt);
    for (const sub of this.subscribers.values()) this.dispatch(sub, evt);
    return evt;
  }

  private trim() {
    const cutoff = Date.now() - config.retentionMs;
    while (this.events.length > config.eventBufferSize) this.events.shift();
    while (this.events.length && Date.parse(this.events[0].timestamp.replace(' ', 'T') + 'Z') < cutoff) this.events.shift();
  }

  /** Restore persisted events (oldest first) and the next offset to hand out. */
  load(events: OhipEvent[], nextOffset: number, positions: Array<[string, number]>) {
    this.events = events;
    this.nextOffset = Math.max(nextOffset, config.offsetStart);
    this.positions.clear();
    for (const [k, v] of positions) this.positions.set(k, v);
    const last = events[events.length - 1];
    if (last) this.actionInstance = Math.max(this.actionInstance, Number(last.actionInstanceId) || 0);
    this.trim();
  }

  peekNextOffset() {
    return this.nextOffset;
  }

  all(): readonly OhipEvent[] {
    return this.events;
  }

  latest(): OhipEvent | undefined {
    return this.events[this.events.length - 1];
  }

  /** Events with offset >= from (inclusive) or > from (exclusive). */
  since(from: number, inclusive: boolean): OhipEvent[] {
    return this.events.filter((e) => (inclusive ? Number(e.metadata.offset) >= from : Number(e.metadata.offset) > from));
  }

  oldestOffset(): number | undefined {
    return this.events.length ? Number(this.events[0].metadata.offset) : undefined;
  }

  addSubscriber(sub: Subscriber) {
    this.subscribers.set(sub.id, sub);
    this.emit('consumers');
  }

  removeSubscriber(id: string) {
    const s = this.subscribers.get(id);
    if (s?.reorderTimer) clearTimeout(s.reorderTimer);
    this.subscribers.delete(id);
    this.emit('consumers');
  }

  subscriberCount() {
    return this.subscribers.size;
  }

  /** Flush events held back while the stream was paused. */
  resume() {
    for (const sub of this.subscribers.values()) {
      const held = sub.pausedBuf.splice(0);
      for (const e of held) this.dispatch(sub, e, true);
    }
  }

  private dispatch(sub: Subscriber, evt: OhipEvent, fromPause = false) {
    if (sub.hotelCode && sub.hotelCode !== evt.hotelId) return;
    const c = this.chaos;
    if (c.paused && !fromPause) {
      sub.pausedBuf.push(evt);
      return;
    }
    if (c.drop.enabled && Math.random() < c.drop.rate) {
      this.stats.dropped++;
      this.emit('chaos', { kind: 'drop', offset: evt.metadata.offset, subscriber: sub.id });
      return;
    }
    const copies = c.duplicate.enabled && Math.random() < c.duplicate.rate ? 2 : 1;
    if (copies === 2) {
      this.stats.duplicated++;
      this.emit('chaos', { kind: 'duplicate', offset: evt.metadata.offset, subscriber: sub.id });
    }
    for (let i = 0; i < copies; i++) {
      if (c.reorder.enabled && c.reorder.window > 1) this.reorderPush(sub, evt);
      else this.delayed(sub, evt);
    }
  }

  private reorderPush(sub: Subscriber, evt: OhipEvent) {
    sub.reorderBuf.push(evt);
    const flush = () => {
      if (sub.reorderTimer) clearTimeout(sub.reorderTimer);
      sub.reorderTimer = undefined;
      const batch = sub.reorderBuf.splice(0);
      const before = batch.map((e) => e.metadata.offset).join(',');
      for (let i = batch.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [batch[i], batch[j]] = [batch[j], batch[i]];
      }
      if (batch.map((e) => e.metadata.offset).join(',') !== before) {
        this.stats.reordered++;
        this.emit('chaos', { kind: 'reorder', offsets: batch.map((e) => e.metadata.offset), subscriber: sub.id });
      }
      for (const e of batch) this.delayed(sub, e);
    };
    if (sub.reorderBuf.length >= this.chaos.reorder.window) flush();
    else if (!sub.reorderTimer) sub.reorderTimer = setTimeout(flush, 2000);
  }

  private delayed(sub: Subscriber, evt: OhipEvent) {
    const d = this.chaos.delay;
    if (!d.enabled) return this.send(sub, evt);
    const ms = Math.max(0, d.ms + (Math.random() * 2 - 1) * d.jitterMs);
    this.stats.delayed++;
    setTimeout(() => this.subscribers.has(sub.id) && this.send(sub, evt), ms);
  }

  private send(sub: Subscriber, evt: OhipEvent) {
    this.stats.delivered++;
    sub.deliver(evt);
  }
}

export const eventLog = new EventLog();
