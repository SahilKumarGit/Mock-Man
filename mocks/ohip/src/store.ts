import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { eventLog, ohipTimestamp } from './events.js';

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export type ResStatus = 'Reserved' | 'InHouse' | 'CheckedOut' | 'Cancelled';

export interface Reservation {
  id: string;
  confirmationNo: string;
  hotelId: string;
  profileId: string;
  status: ResStatus;
  advanceCheckedIn: boolean;
  arrivalDate: string;
  departureDate: string;
  roomId: string;
  roomType: string;
  ratePlanCode: string;
  rateAmount: number;
  adults: number;
  children: number;
  marketCode: string;
  sourceCode: string;
  paymentMethod: string;
  specialRequest: string;
  cancellationNo?: string;
  cancellationReason?: string;
  checkInTime?: string;
  checkOutTime?: string;
  balance: number;
  createDateTime: string;
  lastModifyDateTime: string;
}

export interface Profile {
  id: string;
  givenName: string;
  surname: string;
  email: string;
  phone: string;
  addressLine: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  language: string;
  nationality: string;
  birthDate: string;
  vip: string;
  profileType: string;
  deleted: boolean;
  createDateTime: string;
  lastModifyDateTime: string;
}

export interface GuestMessage {
  id: string;
  reservationId: string;
  text: string;
  typeOfMessage: string;
  recipient: string;
  deliveryStatus: string; // Nr = not received, Mr = message received
  messageDate: string;
  deliveryDate?: string;
  deleted: boolean;
}

export class OhipError extends Error {
  constructor(
    public status: number,
    public title: string,
    public errorCode = 'MOCK-' + status,
  ) {
    super(title);
  }
}

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

const FIRST = ['Olivia', 'Liam', 'Emma', 'Noah', 'Ava', 'Elijah', 'Sophia', 'James', 'Isabella', 'Lucas', 'Mia', 'Mateo', 'Amelia', 'Arjun', 'Priya', 'Hiro', 'Yuki', 'Wei', 'Fatima', 'Omar', 'Chloe', 'Leo', 'Zara', 'Ivan', 'Nina', 'Raj', 'Ananya', 'Kenji', 'Sofia', 'Diego'];
const LAST = ['Smith', 'Johnson', 'Williams', 'Brown', 'Garcia', 'Miller', 'Davis', 'Martinez', 'Lopez', 'Wilson', 'Anderson', 'Taylor', 'Thomas', 'Moore', 'Martin', 'Lee', 'Patel', 'Sharma', 'Tanaka', 'Chen', 'Khan', 'Nguyen', 'Kim', 'Rossi', 'Muller', 'Silva', 'Kowalski', 'Novak', 'Singh', 'Ali'];
const CITIES: Array<[string, string, string, string]> = [
  ['North Ryde', 'NSW', '2113', 'AU'],
  ['Austin', 'TX', '78701', 'US'],
  ['London', '', 'EC1A 1BB', 'GB'],
  ['Mumbai', 'MH', '400001', 'IN'],
  ['Berlin', '', '10115', 'DE'],
  ['Toronto', 'ON', 'M5H 2N2', 'CA'],
];
export const ROOM_TYPES: Record<string, { cls: string; rate: number; floors: number[] }> = {
  STA: { cls: 'STD', rate: 129, floors: [1, 2, 3] },
  DLX: { cls: 'DLX', rate: 189, floors: [4, 5, 6] },
  STE: { cls: 'STE', rate: 299, floors: [7, 8] },
  PRS: { cls: 'STE', rate: 599, floors: [9] },
};
export const ROOMS: Array<{ roomId: string; roomType: string }> = [];
for (const [rt, def] of Object.entries(ROOM_TYPES)) for (const f of def.floors) for (let n = 1; n <= 20; n++) ROOMS.push({ roomId: `${f}${String(n).padStart(2, '0')}`, roomType: rt });
const RATE_PLANS = ['BAR', 'DAILYBB', 'AAA', 'CORP'];
const MARKETS = ['LEISURE', 'CORPORATE', 'GROUP'];
const SOURCES = ['PHONE', 'WEB', 'GDS', 'WALKIN'];
const PAYMENTS = ['CA', 'MC', 'VA', 'AX'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let seed = 42;
function rnd(): number {
  // deterministic PRNG so seeds are reproducible
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)];
export const addDays = (d: string, n: number) => {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
export const now = () => ohipTimestamp(new Date(), 1);

/** Optional renames, e.g. EVENT_NAMES='{"CANCEL":"CANCEL RESERVATION"}'. */
const EVENT_NAME_OVERRIDES: Record<string, string> = (() => {
  try {
    return JSON.parse(process.env.EVENT_NAMES || '{}');
  } catch {
    return {};
  }
})();
const evName = (n: string) => EVENT_NAME_OVERRIDES[n] ?? n;

export const STATUS_EVENT_VALUE: Record<ResStatus, string> = {
  Reserved: 'RESERVED',
  InHouse: 'CHECKED IN',
  CheckedOut: 'CHECKED OUT',
  Cancelled: 'CANCELLED',
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface Job {
  id: string;
  label: string;
  total: number;
  done: number;
  failed: number;
  status: 'running' | 'done' | 'cancelled';
  errors: string[];
  createdIds: string[];
  startedAt: string;
}

export class Store extends EventEmitter {
  reservations = new Map<string, Reservation>();
  profiles = new Map<string, Profile>();
  messages = new Map<string, GuestMessage>();
  jobs = new Map<string, Job>();
  businessDate = config.businessDate;
  seq = { res: 100000, conf: 2700000, prof: 500000, msg: 60000, cxl: 900000, job: 0 };
  /** Entities changed since the last persistence flush. */
  dirty = { res: new Set<string>(), prof: new Set<string>(), msg: new Set<string>(), meta: false };
  touch(kind: 'res' | 'prof' | 'msg', id: string) {
    this.dirty[kind].add(id);
    this.dirty.meta = true;
    this.emit('dirty');
  }

  reset(count = config.seedCount) {
    for (const j of this.jobs.values()) if (j.status === 'running') j.status = 'cancelled';
    this.reservations.clear();
    this.profiles.clear();
    this.messages.clear();
    this.jobs.clear();
    this.seq = { res: 100000, conf: 2700000, prof: 500000, msg: 60000, cxl: 900000, job: 0 };
    seed = 42;
    this.emit('reset');
    this.seed(count);
    this.changed();
  }

  changed() {
    this.dirty.meta = true;
    this.emit('dirty');
    this.emit('changed');
  }

  // ---------------- seeding (silent: no events) ----------------
  seed(count: number) {
    const bd = this.businessDate;
    for (let i = 0; i < count; i++) {
      const p = this.createProfile(this.randomProfileInput(), { silent: true });
      const arrival = addDays(bd, Math.floor(rnd() * 10) - 4);
      const nights = 1 + Math.floor(rnd() * 5);
      const departure = addDays(arrival, nights);
      const r = this.createReservation({ profileId: p.id, arrivalDate: arrival, departureDate: departure }, { silent: true });
      const roll = rnd();
      if (roll < 0.08) {
        r.status = 'Cancelled';
        r.cancellationNo = String(++this.seq.cxl);
        r.cancellationReason = 'CHANGE';
      } else if (departure < bd || (departure === bd && roll < 0.3)) {
        this.assignRoom(r);
        r.status = 'CheckedOut';
      } else if (arrival < bd || (arrival === bd && roll < 0.6)) {
        this.assignRoom(r);
        r.status = 'InHouse';
        r.checkInTime = now();
        this.createMessage(r.id, { text: `Welcome ${p.givenName}! Your package has arrived at the front desk.` }, { silent: true });
      }
      this.touch('res', r.id);
    }
  }

  randomProfileInput(): Partial<Profile> {
    const [city, state, postalCode, country] = pick(CITIES);
    const givenName = pick(FIRST);
    const surname = pick(LAST);
    return {
      givenName,
      surname,
      email: `${givenName}.${surname}${Math.floor(rnd() * 1000)}@example.com`.toLowerCase(),
      phone: `+1555${String(Math.floor(rnd() * 1e7)).padStart(7, '0')}`,
      addressLine: `${1 + Math.floor(rnd() * 200)} Market Street`,
      city,
      state,
      postalCode,
      country,
      nationality: country,
      birthDate: `19${60 + Math.floor(rnd() * 40)}-0${1 + Math.floor(rnd() * 9)}-1${Math.floor(rnd() * 9)}`,
    };
  }

  // ---------------- lookups ----------------
  getReservation(id: string): Reservation {
    const r = this.reservations.get(String(id));
    if (!r) throw new OhipError(404, `Reservation ${id} not found`, 'RSV-404');
    return r;
  }
  getProfile(id: string, includeDeleted = false): Profile {
    const p = this.profiles.get(String(id));
    if (!p || (p.deleted && !includeDeleted)) throw new OhipError(404, `Profile ${id} not found`, 'CRM-404');
    return p;
  }
  getMessage(id: string): GuestMessage {
    const m = this.messages.get(String(id));
    if (!m || m.deleted) throw new OhipError(404, `Guest message ${id} not found`, 'RSV-GM-404');
    return m;
  }
  messagesFor(resId: string) {
    return [...this.messages.values()].filter((m) => m.reservationId === resId && !m.deleted);
  }
  computedStatus(r: Reservation): string {
    const bd = this.businessDate;
    if (r.status === 'Reserved' && r.arrivalDate === bd) return 'DueIn';
    if (r.status === 'InHouse' && r.departureDate <= bd) return 'DueOut';
    return r.status;
  }

  // ---------------- event element snapshots ----------------
  resElements(r: Reservation): Record<string, string> {
    const p = this.profiles.get(r.profileId);
    return {
      'CONFIRMATION NO': r.confirmationNo,
      'RESERVATION STATUS': STATUS_EVENT_VALUE[r.status],
      'ARRIVAL DATE': r.arrivalDate,
      'DEPARTURE DATE': r.departureDate,
      'LENGTH OF STAY': String(daysBetween(r.arrivalDate, r.departureDate)),
      ROOM: r.roomId,
      'ROOM TYPE': r.roomType,
      'RATE CODE': r.ratePlanCode,
      'RATE AMOUNT': String(r.rateAmount),
      'CURRENCY CODE': config.currency,
      ADULTS: String(r.adults),
      CHILDREN: String(r.children),
      'NUMBER OF ROOMS': '1',
      NAME: p?.surname ?? '',
      'FIRST NAME': p?.givenName ?? '',
      'GUEST NAME ID': r.profileId,
      'MARKET CODE': r.marketCode,
      'SOURCE CODE': r.sourceCode,
      'PAYMENT METHOD': r.paymentMethod,
      'SPECIAL REQUEST': r.specialRequest,
      'ADVANCE CHECKED IN YN': r.advanceCheckedIn ? 'Y' : 'N',
    };
  }
  profElements(p: Profile): Record<string, string> {
    return {
      NAME: p.surname,
      'FIRST NAME': p.givenName,
      EMAIL: p.email,
      'PHONE NUMBER': p.phone,
      ADDRESS1: p.addressLine,
      CITY: p.city,
      STATE: p.state,
      'POSTAL CODE': p.postalCode,
      COUNTRY: p.country,
      LANGUAGE: p.language,
      NATIONALITY: p.nationality,
      'BIRTH DATE': p.birthDate,
      'VIP STATUS': p.vip,
      'PROFILE TYPE': p.profileType.toUpperCase(),
    };
  }
  msgElements(m: GuestMessage): Record<string, string> {
    const r = this.reservations.get(m.reservationId);
    const p = r && this.profiles.get(r.profileId);
    return {
      'RESERVATION STATUS': r ? STATUS_EVENT_VALUE[r.status] : '',
      ROOM: r?.roomId ?? '',
      'DELIVERY STATUS': m.deliveryStatus.toUpperCase(),
      'GUEST NAME': p ? `${p.surname}, ${p.givenName}` : '',
      'MESSAGE DATE': m.messageDate.slice(0, 10),
      'MESSAGE ID': m.id,
      'MESSAGE TEXT': m.text,
      'MESSAGE TYPE': m.typeOfMessage.toUpperCase(),
      'USER NAME': config.userName,
    };
  }

  private emitEvent(module: string, eventName: string, pk: string, before: Record<string, string>, after: Record<string, string>, opts: { silent?: boolean; scope?: [string, string] } = {}) {
    if (opts.silent) return;
    const keys = [...new Set([...Object.keys(after), ...Object.keys(before)])];
    eventLog.publish({
      module,
      eventName: evName(eventName),
      primaryKey: pk,
      detail: keys.map((k) => ({
        elementName: k,
        oldValue: before[k] ?? '',
        newValue: after[k] ?? '',
        scopeFrom: opts.scope?.[0] ?? '',
        scopeTo: opts.scope?.[1] ?? '',
      })),
    });
  }

  // ---------------- profiles ----------------
  createProfile(input: Partial<Profile>, opts: { silent?: boolean } = {}): Profile {
    const ts = now();
    const base = this.randomProfileInput();
    const p: Profile = {
      id: String(++this.seq.prof),
      givenName: input.givenName || base.givenName!,
      surname: input.surname || base.surname!,
      email: input.email ?? base.email!,
      phone: input.phone ?? base.phone!,
      addressLine: input.addressLine ?? base.addressLine!,
      city: input.city ?? base.city!,
      state: input.state ?? base.state!,
      postalCode: input.postalCode ?? base.postalCode!,
      country: input.country ?? base.country!,
      language: input.language ?? 'E',
      nationality: input.nationality ?? base.nationality!,
      birthDate: input.birthDate ?? base.birthDate!,
      vip: input.vip ?? '',
      profileType: input.profileType ?? 'Guest',
      deleted: false,
      createDateTime: ts,
      lastModifyDateTime: ts,
    };
    this.profiles.set(p.id, p);
    this.touch('prof', p.id);
    this.emitEvent('Profile', 'NEW PROFILE', p.id, {}, this.profElements(p), opts);
    if (!opts.silent) this.changed();
    return p;
  }

  updateProfile(id: string, patch: Partial<Profile>): Profile {
    const p = this.getProfile(id);
    const before = this.profElements(p);
    const editable: (keyof Profile)[] = ['givenName', 'surname', 'email', 'phone', 'addressLine', 'city', 'state', 'postalCode', 'country', 'language', 'nationality', 'birthDate', 'vip', 'profileType'];
    for (const k of editable) if (patch[k] !== undefined && patch[k] !== null) (p as any)[k] = String(patch[k]);
    p.lastModifyDateTime = now();
    this.touch('prof', p.id);
    this.emitEvent('Profile', 'UPDATE PROFILE', p.id, before, this.profElements(p));
    this.changed();
    return p;
  }

  deleteProfile(id: string): Profile {
    const p = this.getProfile(id);
    const active = [...this.reservations.values()].find((r) => r.profileId === p.id && (r.status === 'Reserved' || r.status === 'InHouse'));
    if (active) throw new OhipError(409, `Profile ${id} has active reservation ${active.id}; cancel or check it out first`, 'CRM-409');
    p.deleted = true;
    p.lastModifyDateTime = now();
    this.touch('prof', p.id);
    this.emitEvent('Profile', 'DELETE PROFILE', p.id, this.profElements(p), {});
    this.changed();
    return p;
  }

  // ---------------- reservations ----------------
  createReservation(input: Partial<Reservation> & { profile?: Partial<Profile> }, opts: { silent?: boolean; createProfileEvent?: boolean } = {}): Reservation {
    let profileId = input.profileId;
    if (profileId) this.getProfile(profileId);
    else profileId = this.createProfile(input.profile ?? {}, { silent: opts.silent || opts.createProfileEvent === false }).id;
    const arrival = input.arrivalDate || this.businessDate;
    const departure = input.departureDate || addDays(arrival, 1);
    if (departure < arrival) throw new OhipError(400, 'Departure date must not be before arrival date', 'RSV-400');
    const roomType = input.roomType && ROOM_TYPES[input.roomType] ? input.roomType : pick(Object.keys(ROOM_TYPES).slice(0, 3));
    const ts = now();
    const r: Reservation = {
      id: String(++this.seq.res),
      confirmationNo: String(++this.seq.conf),
      hotelId: config.hotelId,
      profileId,
      status: 'Reserved',
      advanceCheckedIn: false,
      arrivalDate: arrival,
      departureDate: departure,
      roomId: input.roomId ?? '',
      roomType,
      ratePlanCode: input.ratePlanCode || pick(RATE_PLANS),
      rateAmount: input.rateAmount ?? ROOM_TYPES[roomType].rate,
      adults: input.adults ?? 1 + Math.floor(rnd() * 2),
      children: input.children ?? 0,
      marketCode: input.marketCode || pick(MARKETS),
      sourceCode: input.sourceCode || pick(SOURCES),
      paymentMethod: input.paymentMethod || pick(PAYMENTS),
      specialRequest: input.specialRequest ?? '',
      balance: 0,
      createDateTime: ts,
      lastModifyDateTime: ts,
    };
    this.reservations.set(r.id, r);
    this.touch('res', r.id);
    this.emitEvent('Reservation', 'NEW RESERVATION', r.id, {}, this.resElements(r), { ...opts, scope: [arrival, departure] });
    if (!opts.silent) this.changed();
    return r;
  }

  updateReservation(id: string, patch: Partial<Reservation>): Reservation {
    const r = this.getReservation(id);
    if (r.status === 'Cancelled' || r.status === 'CheckedOut') throw new OhipError(409, `Reservation ${id} is ${r.status} and cannot be updated`, 'RSV-409');
    const before = this.resElements(r);
    const editable: (keyof Reservation)[] = ['arrivalDate', 'departureDate', 'roomType', 'ratePlanCode', 'rateAmount', 'adults', 'children', 'marketCode', 'sourceCode', 'paymentMethod', 'specialRequest', 'roomId'];
    for (const k of editable) {
      const v = patch[k];
      if (v === undefined || v === null || v === '') continue;
      (r as any)[k] = typeof (r as any)[k] === 'number' ? Number(v) : String(v);
    }
    if (r.departureDate < r.arrivalDate) throw new OhipError(400, 'Departure date must not be before arrival date', 'RSV-400');
    if (r.status === 'InHouse' && patch.arrivalDate) r.arrivalDate = before['ARRIVAL DATE'];
    r.lastModifyDateTime = now();
    this.touch('res', r.id);
    this.emitEvent('Reservation', 'UPDATE RESERVATION', r.id, before, this.resElements(r), { scope: [r.arrivalDate, r.departureDate] });
    this.changed();
    return r;
  }

  private transition(id: string, eventName: string, allowed: ResStatus[], mutate: (r: Reservation) => void): Reservation {
    const r = this.getReservation(id);
    if (!allowed.includes(r.status)) throw new OhipError(409, `${eventName} not allowed: reservation ${id} is ${r.status} (needs ${allowed.join(' or ')})`, 'RSV-STATE');
    const before = this.resElements(r);
    mutate(r);
    r.lastModifyDateTime = now();
    this.touch('res', r.id);
    this.emitEvent('Reservation', eventName, r.id, before, this.resElements(r), { scope: [r.arrivalDate, r.departureDate] });
    this.changed();
    return r;
  }

  cancelReservation(id: string, reason = 'CHANGE'): Reservation {
    let cxl = '';
    const r = this.transition(id, 'CANCEL', ['Reserved'], (r) => {
      cxl = String(++this.seq.cxl);
      r.status = 'Cancelled';
      r.advanceCheckedIn = false;
      r.cancellationNo = cxl;
      r.cancellationReason = reason;
      r.roomId = '';
    });
    return r;
  }

  private freeRooms(roomType?: string) {
    const occupied = new Set([...this.reservations.values()].filter((r) => r.status === 'InHouse' && r.roomId).map((r) => r.roomId));
    return ROOMS.filter((x) => !occupied.has(x.roomId) && (!roomType || x.roomType === roomType));
  }

  assignRoom(r: Reservation, roomId?: string) {
    if (roomId) {
      const room = ROOMS.find((x) => x.roomId === roomId);
      if (!room) throw new OhipError(400, `Room ${roomId} does not exist`, 'FOF-ROOM');
      const occ = [...this.reservations.values()].find((o) => o.id !== r.id && o.status === 'InHouse' && o.roomId === roomId);
      if (occ) throw new OhipError(409, `Room ${roomId} is occupied by reservation ${occ.id}`, 'FOF-ROOM');
      r.roomId = roomId;
      r.roomType = room.roomType;
      return;
    }
    if (r.roomId) return;
    const free = this.freeRooms(r.roomType);
    const any = free.length ? free : this.freeRooms();
    if (!any.length) throw new OhipError(409, 'No vacant rooms available', 'FOF-ROOM');
    r.roomId = any[0].roomId;
  }

  advanceCheckIn(id: string): Reservation {
    const r = this.getReservation(id);
    if (r.advanceCheckedIn) throw new OhipError(409, `Reservation ${id} is already advance checked in`, 'FOF-STATE');
    return this.transition(id, 'ADVANCE CHECK IN', ['Reserved'], (r) => {
      r.advanceCheckedIn = true;
    });
  }

  reverseAdvanceCheckIn(id: string): Reservation {
    const r = this.getReservation(id);
    if (!r.advanceCheckedIn) throw new OhipError(409, `Reservation ${id} is not advance checked in`, 'FOF-STATE');
    return this.transition(id, 'REVERSE ADVANCE CHECK IN', ['Reserved'], (r) => {
      r.advanceCheckedIn = false;
    });
  }

  checkIn(id: string, roomId?: string): Reservation {
    return this.transition(id, 'CHECK IN', ['Reserved'], (r) => {
      this.assignRoom(r, roomId);
      r.status = 'InHouse';
      r.checkInTime = now();
    });
  }

  reverseCheckIn(id: string): Reservation {
    return this.transition(id, 'REVERSE CHECK IN', ['InHouse'], (r) => {
      r.status = 'Reserved';
      r.checkInTime = undefined;
    });
  }

  checkOut(id: string): Reservation {
    return this.transition(id, 'CHECK OUT', ['InHouse'], (r) => {
      r.status = 'CheckedOut';
      r.advanceCheckedIn = false;
      r.checkOutTime = now();
    });
  }

  reverseCheckOut(id: string): Reservation {
    const r = this.getReservation(id);
    const occ = [...this.reservations.values()].find((o) => o.id !== r.id && o.status === 'InHouse' && o.roomId === r.roomId);
    if (occ) throw new OhipError(409, `Room ${r.roomId} is now occupied by reservation ${occ.id}`, 'CSH-STATE');
    return this.transition(id, 'REVERSE CHECK OUT', ['CheckedOut'], (r) => {
      r.status = 'InHouse';
      r.checkOutTime = undefined;
    });
  }

  runAction(id: string, action: string, body: any = {}): Reservation {
    switch (action) {
      case 'cancel':
        return this.cancelReservation(id, body.reason);
      case 'advanceCheckIn':
        return this.advanceCheckIn(id);
      case 'reverseAdvanceCheckIn':
        return this.reverseAdvanceCheckIn(id);
      case 'checkIn':
        return this.checkIn(id, body.roomId || undefined);
      case 'reverseCheckIn':
        return this.reverseCheckIn(id);
      case 'checkOut':
        return this.checkOut(id);
      case 'reverseCheckOut':
        return this.reverseCheckOut(id);
      default:
        throw new OhipError(400, `Unknown action ${action}`);
    }
  }

  // ---------------- guest messages ----------------
  createMessage(resId: string, input: Partial<GuestMessage>, opts: { silent?: boolean } = {}): GuestMessage {
    const r = this.getReservation(resId);
    const p = this.profiles.get(r.profileId);
    const m: GuestMessage = {
      id: String(++this.seq.msg),
      reservationId: r.id,
      text: input.text || 'Please contact the front desk.',
      typeOfMessage: input.typeOfMessage || 'Tm',
      recipient: input.recipient || (p ? `${p.surname}, ${p.givenName}` : ''),
      deliveryStatus: input.deliveryStatus || 'Nr',
      messageDate: now(),
      deleted: false,
    };
    this.messages.set(m.id, m);
    this.touch('msg', m.id);
    this.emitEvent('Reservation', 'NEW GUEST MESSAGE', r.id, {}, this.msgElements(m), opts);
    if (!opts.silent) this.changed();
    return m;
  }

  updateMessage(id: string, patch: Partial<GuestMessage>): GuestMessage {
    const m = this.getMessage(id);
    const before = this.msgElements(m);
    if (patch.text) m.text = patch.text;
    if (patch.typeOfMessage) m.typeOfMessage = patch.typeOfMessage;
    if (patch.recipient) m.recipient = patch.recipient;
    if (patch.deliveryStatus && patch.deliveryStatus !== m.deliveryStatus) {
      m.deliveryStatus = patch.deliveryStatus;
      m.deliveryDate = now();
    }
    this.touch('msg', m.id);
    this.emitEvent('Reservation', 'UPDATE GUEST MESSAGE', m.reservationId, before, this.msgElements(m));
    this.changed();
    return m;
  }

  deleteMessage(id: string): GuestMessage {
    const m = this.getMessage(id);
    const before = this.msgElements(m);
    m.deleted = true;
    this.touch('msg', m.id);
    // Deleted message keeps its identifying elements so consumers can match it.
    const after = { ...before, 'MESSAGE TEXT': '', 'DELIVERY STATUS': '' };
    this.emitEvent('Reservation', 'DELETE GUEST MESSAGE', m.reservationId, before, after);
    this.changed();
    return m;
  }

  // ---------------- jobs (bulk with interval) ----------------
  startJob<T>(label: string, items: T[], intervalMs: number, fn: (item: T, i: number) => string | void): Job {
    const job: Job = { id: String(++this.seq.job), label, total: items.length, done: 0, failed: 0, status: 'running', errors: [], createdIds: [], startedAt: now() };
    this.jobs.set(job.id, job);
    let i = 0;
    const step = () => {
      if (job.status !== 'running') return this.changed();
      if (i >= items.length) {
        job.status = 'done';
        return this.changed();
      }
      try {
        const id = fn(items[i], i);
        if (id) job.createdIds.push(id);
        job.done++;
      } catch (e: any) {
        job.failed++;
        if (job.errors.length < 50) job.errors.push(e.message);
      }
      i++;
      this.changed();
      if (i >= items.length) {
        job.status = 'done';
        return this.changed();
      }
      setTimeout(step, Math.max(0, intervalMs));
    };
    setTimeout(step, 0);
    return job;
  }

  bulkCreate(o: {
    count: number;
    intervalMs: number;
    arrivalFrom: string;
    arrivalTo: string;
    departureFrom?: string;
    departureTo?: string;
    minNights?: number;
    maxNights?: number;
    roomType?: string;
    ratePlanCode?: string;
    adults?: number;
    profileMode?: 'new' | 'newSilent' | 'existing';
    profileId?: string;
    then?: '' | 'advanceCheckIn' | 'checkIn';
  }): Job {
    const count = Math.max(1, Math.min(10000, Number(o.count) || 1));
    const aFrom = o.arrivalFrom || this.businessDate;
    const aTo = o.arrivalTo && o.arrivalTo >= aFrom ? o.arrivalTo : aFrom;
    const span = daysBetween(aFrom, aTo);
    const items = Array.from({ length: count }, (_, i) => i);
    return this.startJob(`Create ${count} reservations`, items, Number(o.intervalMs) || 0, () => {
      const arrival = addDays(aFrom, Math.floor(Math.random() * (span + 1)));
      let departure: string;
      if (o.departureFrom) {
        const dFrom = o.departureFrom > arrival ? o.departureFrom : addDays(arrival, 1);
        const dTo = o.departureTo && o.departureTo >= dFrom ? o.departureTo : dFrom;
        departure = addDays(dFrom, Math.floor(Math.random() * (daysBetween(dFrom, dTo) + 1)));
      } else {
        const min = Math.max(0, Number(o.minNights ?? 1));
        const max = Math.max(min, Number(o.maxNights ?? 3));
        departure = addDays(arrival, min + Math.floor(Math.random() * (max - min + 1)));
      }
      const r = this.createReservation(
        {
          arrivalDate: arrival,
          departureDate: departure,
          roomType: o.roomType || undefined,
          ratePlanCode: o.ratePlanCode || undefined,
          adults: o.adults ? Number(o.adults) : undefined,
          profileId: o.profileMode === 'existing' ? o.profileId : undefined,
        },
        { createProfileEvent: o.profileMode !== 'newSilent' },
      );
      if (o.then === 'advanceCheckIn') this.advanceCheckIn(r.id);
      if (o.then === 'checkIn') this.checkIn(r.id);
      return r.id;
    });
  }

  bulkAction(ids: string[], action: string, intervalMs: number, body: any = {}): Job {
    return this.startJob(`${action} × ${ids.length}`, ids, intervalMs, (id) => {
      if (action === 'update') this.updateReservation(id, body);
      else if (action === 'newGuestMessage') this.createMessage(id, body);
      else this.runAction(id, action, body);
      return id;
    });
  }
}

export const store = new Store();
