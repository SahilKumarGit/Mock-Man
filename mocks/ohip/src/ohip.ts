// Serializers that turn the in-memory model into OHIP-shaped payloads.
// Each one starts from the example response in the Postman collection
// (templates/*.json) and overwrites the fields the model owns, so any field
// we do not model keeps the shape Oracle actually returned.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { store, type Reservation, type Profile, type GuestMessage, ROOM_TYPES, addDays } from './store.js';

const TEMPLATE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../templates');
const load = (n: string) => JSON.parse(readFileSync(resolve(TEMPLATE_DIR, n + '.json'), 'utf8'));
const T = {
  reservation: load('reservation'),
  reservationInfo: load('reservationInfo'),
  profile: load('profile'),
  guestMessages: load('guestMessages'),
  folio: load('folio'),
  languages: load('languages'),
  folioCharges: load('folioCharges'),
};
const clone = <X>(x: X): X => structuredClone(x);
const money = (amount: number) => ({ amount, currencyCode: config.currency });
const nights = (r: Reservation) => Math.max(1, Math.round((Date.parse(r.departureDate) - Date.parse(r.arrivalDate)) / 86400000));

const GUARANTEE: Record<string, { guaranteeCode: string; shortDescription: string }> = {
  Reserved: { guaranteeCode: 'GTD', shortDescription: 'Guaranteed' },
  InHouse: { guaranteeCode: 'CHECKED IN', shortDescription: 'Checked In' },
  CheckedOut: { guaranteeCode: 'CHECKED OUT', shortDescription: 'Checked Out' },
  Cancelled: { guaranteeCode: 'CXL', shortDescription: 'Cancelled' },
};

function idList(r: Reservation) {
  const list: any[] = [
    { id: r.id, type: 'Reservation' },
    { id: r.confirmationNo, type: 'Confirmation', idExtension: 1 },
  ];
  if (r.cancellationNo) list.push({ id: r.cancellationNo, type: 'Cancellation' });
  return list;
}

function expectedTimes(r: Reservation) {
  return {
    reservationExpectedArrivalTime: `${r.arrivalDate} 15:00:00.0`,
    reservationExpectedDepartureTime: `${r.departureDate} 11:00:00.0`,
  };
}

const profileOf = (r: Reservation): Profile | undefined => store.profiles.get(r.profileId);

export function links(base: string, items: Array<[string, string, string]>) {
  return items.map(([path, method, operationId]) => ({ href: base + path, rel: 'self', templated: false, method, operationId }));
}

// ---------------------------------------------------------------------------
// GET /rsv/v1/hotels/{hotelId}/reservations/{reservationId}
// ---------------------------------------------------------------------------
export function reservationDetail(r: Reservation, base: string) {
  const t = clone(T.reservation);
  const x = t.reservations.reservation[0];
  const p = profileOf(r);
  const total = r.rateAmount * nights(r);
  x.reservationIdList = idList(r);
  x.externalReferences = [{ id: r.confirmationNo, idExtension: 1, idContext: 'OPERA' }];
  x.sourceOfSale = { sourceType: 'PMS', sourceCode: r.hotelId };
  const rs = x.roomStay;
  rs.currentRoomInfo = { roomType: r.roomType, roomId: r.roomId || undefined, roomOwnershipType: 'Regular' };
  const rr = rs.roomRates[0];
  rr.total = { amountBeforeTax: total };
  rr.rates.rate = [{ base: { amountBeforeTax: r.rateAmount, currencyCode: config.currency, baseAmount: r.rateAmount }, shareDistributionInstruction: 'Full', total: { amountBeforeTax: r.rateAmount }, start: r.arrivalDate, end: addDays(r.departureDate, -1) < r.arrivalDate ? r.arrivalDate : addDays(r.departureDate, -1) }];
  rr.guestCounts.adults = r.adults;
  rr.guestCounts.children = r.children;
  Object.assign(rr, { roomType: r.roomType, ratePlanCode: r.ratePlanCode, start: r.arrivalDate, end: r.departureDate, marketCode: r.marketCode, sourceCode: r.sourceCode, roomId: r.roomId || undefined, roomTypeCharged: r.roomType });
  rs.guestCounts.adults = r.adults;
  rs.guestCounts.children = r.children;
  rs.arrivalDate = r.arrivalDate;
  rs.departureDate = r.departureDate;
  rs.expectedTimes = expectedTimes(r);
  rs.originalTimeSpan = { startDate: r.arrivalDate, endDate: r.departureDate };
  rs.guarantee = GUARANTEE[r.status];
  rs.total = { amountBeforeTax: total };
  const g = x.reservationGuests[0];
  g.profileInfo = {
    profileIdList: [{ id: r.profileId, type: 'Profile' }],
    profile: {
      customer: { personName: [{ givenName: p?.givenName, surname: p?.surname, nameType: 'Primary' }, { nameType: 'External' }], language: p?.language },
      addresses: { addressInfo: p ? [{ address: { addressLine: [p.addressLine, '', '', ''], cityName: p.city, postalCode: p.postalCode, state: p.state, country: { code: p.country }, type: 'HOME', primaryInd: true }, type: 'HOME' }] : [{}] },
      profileType: p?.profileType ?? 'Guest',
    },
  };
  const rb = x.cashiering.revenuesAndBalances;
  rb.roomRevenue = money(r.status === 'Reserved' || r.status === 'Cancelled' ? 0 : total);
  rb.totalRevenue = money(r.status === 'Reserved' || r.status === 'Cancelled' ? 0 : total);
  rb.foodAndBevRevenue = money(0);
  rb.nonRevenue = money(0);
  rb.totalPayment = money(r.status === 'CheckedOut' ? total + r.balance : 0);
  rb.balance = money(r.status === 'CheckedOut' ? 0 : r.balance);
  x.cashiering.reverseCheckInAllowed = r.status === 'InHouse';
  x.cashiering.reverseAdvanceCheckInAllowed = r.advanceCheckedIn;
  x.cashiering.transactionsPosted = r.balance !== 0;
  if (r.specialRequest) x.comments = [{ comment: { text: { value: r.specialRequest }, commentTitle: 'Special Request', type: 'RESERVATION' } }];
  Object.assign(x, {
    hotelId: r.hotelId,
    reservationStatus: r.status,
    computedReservationStatus: store.computedStatus(r),
    createDateTime: r.createDateTime,
    lastModifyDateTime: r.lastModifyDateTime,
    purgeDate: addDays(r.departureDate, 365),
    createBusinessDate: r.createDateTime.slice(0, 10),
    hasOpenFolio: r.status === 'InHouse',
    paymentMethod: { paymentMethod: r.paymentMethod },
    advanceCheckIn: { advanceCheckedIn: r.advanceCheckedIn },
  });
  if (r.cancellationNo) x.cancellation = { cancellationNo: { id: r.cancellationNo, type: 'Cancellation' }, reason: { code: r.cancellationReason ?? 'CHANGE' } };
  const pre = `/rsv/v1/hotels/${r.hotelId}/reservations/${r.id}`;
  t.links = links(base, [
    [pre, 'PUT', 'putReservation'],
    [pre + '/cancellations', 'POST', 'postCancelReservation'],
    [`/fof/v1/hotels/${r.hotelId}/reservations/${r.id}/roomAssignments`, 'POST', 'postRoomAssignment'],
  ]);
  return t;
}

// ---------------------------------------------------------------------------
// Item of GET /reservations and POST /reservations/searches
// ---------------------------------------------------------------------------
export function reservationInfo(r: Reservation) {
  const x = clone(T.reservationInfo);
  const p = profileOf(r);
  x.reservationIdList = idList(r);
  x.externalReferences = [{ id: r.confirmationNo, idExtension: 1, idContext: 'OPERA' }];
  Object.assign(x.roomStay, {
    arrivalDate: r.arrivalDate,
    departureDate: r.departureDate,
    originalTimeSpan: { startDate: r.arrivalDate, endDate: r.departureDate },
    expectedTimes: expectedTimes(r),
    adultCount: r.adults,
    childCount: r.children,
    roomClass: ROOM_TYPES[r.roomType]?.cls ?? 'STD',
    roomType: r.roomType,
    roomId: r.roomId || undefined,
    ratePlanCode: r.ratePlanCode,
    rateAmount: money(r.rateAmount),
    guarantee: GUARANTEE[r.status],
    marketCode: r.marketCode,
    sourceCode: r.sourceCode,
    balance: money(r.balance),
    roomTypeCharged: r.roomType,
  });
  x.reservationGuest = {
    givenName: p?.givenName,
    surname: p?.surname,
    phoneNumber: p?.phone,
    email: p?.email,
    birthDate: p?.birthDate,
    language: p?.language,
    vip: p?.vip ? { vipCode: p.vip } : {},
    address: { addressLine: p ? [p.addressLine] : [], cityName: p?.city, postalCode: p?.postalCode, state: p?.state, country: { code: p?.country } },
    anonymization: {},
    accompanyGuests: [],
    guestLastStayInformation: {},
    guestRestricted: false,
    nameType: 'Guest',
    id: r.profileId,
    type: 'Profile',
  };
  x.reservationPaymentMethod = { paymentMethod: r.paymentMethod };
  x.reservationFolioWindows = [{ payeeInfo: { payeeName: p ? `${p.surname}, ${p.givenName}` : '' }, balance: { amount: r.balance }, paymentMethod: r.paymentMethod, folioWindowNo: 1 }];
  const msgCount = store.messagesFor(r.id).length;
  x.reservationIndicators = [{ indicatorName: 'EXTERNALREFERENCES', count: 1 }, ...(msgCount ? [{ indicatorName: 'MESSAGE', count: msgCount }] : []), { indicatorName: 'DAILYDETAILS', count: 0 }];
  x.roomStatus = r.status === 'CheckedOut' ? 'Dirty' : 'Inspected';
  x.advanceCheckIn = { advanceCheckedIn: r.advanceCheckedIn };
  x.sourceOfSale = { sourceType: 'PMS', sourceCode: r.hotelId };
  Object.assign(x, {
    hotelId: r.hotelId,
    hotelName: config.hotelName,
    createDateTime: r.createDateTime,
    lastModifyDateTime: r.lastModifyDateTime,
    reservationStatus: r.status,
    computedReservationStatus: store.computedStatus(r),
    paymentMethod: r.paymentMethod,
    openFolio: r.status === 'InHouse',
  });
  return x;
}

// ---------------------------------------------------------------------------
// GET /crm/v1/profiles/{profileId}
// ---------------------------------------------------------------------------
export function profileDetail(p: Profile, base: string) {
  const t = clone(T.profile);
  t.profileIdList = [{ id: p.id, type: 'Profile' }];
  const d = t.profileDetails;
  d.customer.personName = [{ givenName: p.givenName, surname: p.surname, nameSuffix: '', nameType: 'Primary', language: p.language }];
  d.customer.citizenCountry = { code: p.nationality };
  d.customer.birthDate = p.birthDate;
  d.customer.language = p.language;
  if (p.vip) d.customer.vip = { vipCode: p.vip };
  const a = d.addresses.addressInfo[0];
  Object.assign(a.address, { addressLine: [p.addressLine, '', '', ''], cityName: p.city, postalCode: p.postalCode, state: p.state, country: { value: p.country, code: p.country }, createDateTime: p.createDateTime, lastModifyDateTime: p.lastModifyDateTime });
  delete a.address.typeDescription;
  a.id = String(Number(p.id) * 10 + 1);
  d.telephones = p.phone ? { telephoneInfo: [{ telephone: { phoneTechType: 'Voice', phoneUseType: 'HOME', phoneNumber: p.phone, orderSequence: 1, primaryInd: true }, id: String(Number(p.id) * 10 + 2), type: 'Telephone' }], totalResults: 1 } : {};
  d.emails = p.email ? { emailInfo: [{ email: { emailAddress: p.email, type: 'EMAIL', orderSequence: 1, primaryInd: true }, id: String(Number(p.id) * 10 + 3), type: 'Email' }], totalResults: 1 } : {};
  const last = [...store.reservations.values()].filter((r) => r.profileId === p.id && r.status === 'CheckedOut').sort((a, b) => b.departureDate.localeCompare(a.departureDate))[0];
  d.lastStayInfo = last ? { lastVisit: last.departureDate, lastRoom: last.roomId, lastRate: money(last.rateAmount) } : {};
  d.profileAccessType.hotelId = config.hotelId;
  Object.assign(d, { profileType: p.profileType, statusCode: p.deleted ? 'Inactive' : 'Active', registeredProperty: config.hotelId, createDateTime: p.createDateTime, lastModifyDateTime: p.lastModifyDateTime });
  t.links = links(base, [
    [`/crm/v1/profiles/${p.id}`, 'PUT', 'putProfile'],
    ['/crm/v1/profiles', 'POST', 'postProfile'],
  ]);
  return t;
}

// ---------------------------------------------------------------------------
// GET /rsv/v1/hotels/{hotelId}/guestMessages
// ---------------------------------------------------------------------------
export function guestMessage(m: GuestMessage) {
  const r = store.reservations.get(m.reservationId)!;
  const g = GUARANTEE[r.status];
  return {
    message: {
      messageText: m.text,
      messageDate: m.messageDate,
      typeOfMessage: m.typeOfMessage,
      recipient: m.recipient,
      reservationId: { id: r.id },
      roomId: r.roomId || undefined,
      reservationStatus: g.guaranteeCode === 'GTD' ? 'RESERVED' : g.guaranteeCode,
      noOfNights: nights(r),
      guestNameId: Number(r.profileId),
      departureDate: `${r.departureDate} 11:00:00.0`,
      arrivalDate: `${r.arrivalDate} 15:00:00.0`,
      confirmationNo: r.confirmationNo,
      guaranteeCode: g.guaranteeCode,
      roomStatus: r.status === 'CheckedOut' ? 'DI' : 'CL',
      language: profileOf(r)?.language ?? 'E',
    },
    delivery: { deliveryStatus: m.deliveryStatus, ...(m.deliveryDate ? { deliveryDate: m.deliveryDate } : {}) },
    id: m.id,
  };
}

// ---------------------------------------------------------------------------
// Folio, charges, languages, oauth
// ---------------------------------------------------------------------------
export function folio(r: Reservation) {
  const p = profileOf(r);
  const name = p ? `${p.surname}, ${p.givenName}` : 'Guest';
  const s = JSON.stringify(T.folio).replaceAll('"-100"', JSON.stringify(r.profileId)).replaceAll('Purged-Individual', name).replaceAll('OHIPSB02', r.hotelId);
  const t = JSON.parse(s);
  t.reservationFolioInformation.reservationInfo = reservationInfo(r);
  return t;
}

export function folioCharges(body: any, r: Reservation) {
  const t = clone(T.folioCharges);
  const c = body?.criteria?.charges ?? {};
  const price = Number(c.price?.amount ?? 0);
  const qty = Number(c.postingQuantity ?? 1);
  const amount = price * qty;
  const pst = t.postings[0];
  const today = store.businessDate;
  Object.assign(pst, {
    reference: `  Post It No.${Math.floor(400000 + Math.random() * 99999)}`,
    postedAmount: money(amount),
    price: money(price),
    quantity: qty,
    debitAmount: money(amount),
    exchange: { debitAmount: money(amount) },
    transactionNo: Math.floor(5_000_000 + Math.random() * 999_999),
    transactionDate: today,
    transactionCode: String(c.transactionCode ?? pst.transactionCode),
    transactionAmount: amount,
    postingDate: today,
    postingTime: { time: new Date().toISOString().replace('T', ' ').slice(0, 19) + '.0', timezone: 'UTC' },
    revenueDate: today,
  });
  if (body?.criteria?.cashierId) pst.cashierInfo.cashierId = body.criteria.cashierId;
  t.trxCodesInfo[0].transactionCode = String(c.transactionCode ?? t.trxCodesInfo[0].transactionCode);
  t.trxCodesInfo[0].hotelId = r.hotelId;
  r.balance += amount;
  store.touch('res', r.id);
  return t;
}

export const languages = () => T.languages;
