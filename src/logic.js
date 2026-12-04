// Ren logik utan webbläsar-API:er, så att den går att testa med node --test.

export const RUSH_LIMIT_MIN = 2; // under så här mycket marginal: spring
export const HURRY_LIMIT_MIN = 5; // under så här mycket marginal: raska på

export const AT_PLACE_METERS = 400; // så här nära en destination räknas du som framme

export function distanceMeters(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// Riktning från a till b i grader medurs från norr.
export function bearingDegrees(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLon = rad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat))
    - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// Riktningen gångvägen tar härifrån, sedd en bit framåt så att små krökar inte vrider kartan.
export function routeBearing(position, coordinates, aheadMeters = 30) {
  const points = coordinates.map(([lon, lat]) => ({ lat, lon }));
  const distances = points.map((point) => distanceMeters(position, point));
  const nearest = distances.indexOf(Math.min(...distances));
  const ahead = points.slice(nearest).find((point) => distanceMeters(position, point) >= aheadMeters);
  return bearingDegrees(position, ahead ?? points.at(-1));
}

export function distanceText(meters) {
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
}

const TURNS = {
  left: 'Sväng vänster',
  right: 'Sväng höger',
  'slight left': 'Håll vänster',
  'slight right': 'Håll höger',
  'sharp left': 'Sväng skarpt vänster',
  'sharp right': 'Sväng skarpt höger',
  uturn: 'Vänd om',
  straight: 'Gå rakt fram',
};

function stepText({ maneuver, name }) {
  if (maneuver.type === 'depart') return name ? `Börja gå på ${name}` : 'Börja gå';
  const turn = TURNS[maneuver.modifier] ?? 'Fortsätt';
  return name ? `${turn} in på ${name}` : turn;
}

// Gör om gångvägens steg till korta rader. Rakt fram på samma gata är inget att berätta,
// så de stegen läggs ihop med raden före.
export function walkSteps(steps, stationName) {
  const rows = [];
  for (const step of steps) {
    if (step.maneuver.type === 'arrive') continue;
    const last = rows.at(-1);
    if (last && step.maneuver.modifier === 'straight') {
      last.meters += step.distance;
    } else {
      rows.push({ text: stepText(step), meters: step.distance });
    }
  }
  return [
    ...rows.filter((row) => row.meters >= 1).map(({ text, meters }) => ({ text, distance: distanceText(meters) })),
    { text: `Framme vid ${stationName}`, distance: '' },
  ];
}

export function nearestStations(stations, position, count = 1) {
  return [...stations]
    .sort((a, b) => distanceMeters(position, a) - distanceMeters(position, b))
    .slice(0, count);
}

// Trafikslag i SL:s reseplanerare: hur linjen skrivs och vad avgången kallas i löpande text.
const MODES = {
  0: { line: 'Pendeltåg', noun: 'pendeltåget' },
  2: { line: 'Linje', noun: 'tåget' },
  4: { line: 'Spårvagn', noun: 'spårvagnen' },
  5: { line: 'Buss', noun: 'bussen' },
  9: { line: 'Båt', noun: 'båten' },
};
const OTHER_MODE = { line: 'Linje', noun: 'avgången' };
const WALK_CLASSES = new Set([99, 100]);

const isWalk = (leg) => WALK_CLASSES.has(leg.transportation?.product?.class);
const legTime = (point, kind) => new Date(point[`${kind}TimeEstimated`] ?? point[`${kind}TimePlanned`]);
const stopName = (point) => point.parent?.disassembledName ?? point.disassembledName ?? point.name?.replace(/, Stockholm$/, '');
const cancelled = (leg) => (leg.realtimeStatus ?? []).some((status) => status.includes('CANCELLED'));

// En resa från SL:s reseplanerare, kortad till det appen behöver. Du ska gå när första
// delen börjar, och första fordonet är det som visas stort. Inställda resor och resor
// utan fordon räknas inte.
export function parseJourney(journey) {
  const { legs } = journey;
  const ride = legs.findIndex((leg) => !isWalk(leg));
  if (ride < 0 || legs.some(cancelled)) return null;
  const board = legs[ride];
  const { transportation, origin } = board;
  const [lat, lon] = origin.parent?.coord ?? origin.coord;
  const leaveAt = legTime(legs[0].origin, 'departure');
  const time = legTime(origin, 'departure');
  const mode = transportation.product.class;
  return {
    key: `${transportation.id}|${origin.departureTimePlanned}`,
    leaveAt,
    time,
    arrival: legTime(legs.at(-1).destination, 'arrival'),
    mode,
    line: transportation.disassembledName ?? transportation.number ?? '',
    towards: transportation.destination?.name ?? '',
    stop: { name: stopName(origin), lat, lon },
    walkMinutes: (time - leaveAt) / 60000,
    walkMeters: legs.slice(0, ride).reduce((sum, leg) => sum + (leg.distance ?? 0), 0),
    transfers: legs.slice(ride + 1).filter((leg) => !isWalk(leg)).map((leg) => stopName(leg.origin)),
  };
}

// Resorna med marginal och färg. Samma avgång kan komma flera gånger, den räknas en gång.
export function buildTrips(journeys, now) {
  const seen = new Set();
  return journeys
    .map(parseJourney)
    .filter((trip) => trip && !seen.has(trip.key) && seen.add(trip.key))
    .map((trip) => {
      const slackMinutes = (trip.leaveAt - now) / 60000;
      return { ...trip, slackMinutes, status: classify(slackMinutes) };
    })
    .sort((a, b) => a.leaveAt - b.leaveAt);
}

// Snabbast fram vinner bland resorna du hinner med. Kommer två fram samtidigt
// väljs den du kan gå senare till, och de andra visas som fler avgångar.
export function pickTrips(trips) {
  const open = trips.filter((trip) => trip.status !== 'missed');
  const next = open.reduce((best, trip) => (
    !best || trip.arrival < best.arrival || (+trip.arrival === +best.arrival && trip.leaveAt > best.leaveAt) ? trip : best
  ), null);
  return { next, later: open.filter((trip) => trip !== next) };
}

export function lineText({ mode, line, towards }) {
  return `${(MODES[mode] ?? OTHER_MODE).line} ${line} mot ${towards}`;
}

export function tripName(trip, label) {
  return `${stockholmClock.format(trip.time)}-${(MODES[trip.mode] ?? OTHER_MODE).noun} ${tripPhrase(label)}`;
}

export function routeText(trip, label) {
  const walk = trip.walkMinutes >= 0.5 && `${Math.round(trip.walkMinutes)} min gång`;
  const transfers = trip.transfers.map((stop) => `byte ${stop}`);
  return [walk, trip.stop.name, ...transfers, label].filter(Boolean).join(' → ');
}

// Destinationen du står vid, om du är nära någon.
export function placeAt(places, position, meters = AT_PLACE_METERS) {
  const near = places
    .filter((place) => Number.isFinite(place.lat))
    .map((place) => ({ place, distance: distanceMeters(position, place) }))
    .filter(({ distance }) => distance < meters)
    .sort((a, b) => a.distance - b.distance);
  return near[0]?.place.id ?? null;
}

export function classify(slackMinutes) {
  if (slackMinutes < 0) return 'missed';
  if (slackMinutes < RUSH_LIMIT_MIN) return 'rush';
  if (slackMinutes < HURRY_LIMIT_MIN) return 'hurry';
  return 'calm';
}

// Rösten, samma som i iOS-appen (Board.swift): som en kompis som kan tidtabellen.
// Rubriken är en egen mening. Siffran, raden under och avgångens namn läses ihop till en mening.
const HEADLINES = {
  calm: ['Gott om tid.', 'Ingen brådska.', 'Du hinner.', 'Luta dig tillbaka.', 'Häng kvar en stund.'],
  hurry: ['På med skorna.', 'Börja avrunda.', 'Samla ihop grejerna.', 'Dags att röra på sig.', 'Snart dags.'],
  rush: ['Spring!', 'Nu gäller det!', 'Raska steg!', 'Full fart!', 'Iväg med dig!'],
  missed: ['Den hinner du inte.', 'Släpp den.', 'Den får gå utan dig.', 'Det kommer fler.', 'Missad. Ingen fara.'],
};
// Bara på morgonen, när avgången går före tio.
const MORNING_HEADLINES = ['Kaffet hinner du.'];
// Raden under siffran: liten bokstav, ingen punkt, och den slutar där avgångens namn tar vid.
const CAPTIONS = {
  calm: ['tills du behöver gå mot', 'tills du ska gå mot', 'innan du behöver dra mot', 'kvar innan du ska gå mot'],
  hurry: ['tills du behöver gå mot', 'sen drar du mot', 'sen är det dags för', 'kvar innan du ska gå mot'],
  rush: ['så hinner du med', 'om du ska hinna med', 'för att hinna med'],
  missed: ['ta nästa efter'],
};
// Det stora ordet när det är bråttom. Aldrig "gå".
const RUSH_WORDS = ['Nu', 'Iväg', 'Kör'];
// Påminnelsen när det blir gult eller rött. {m} är minuter, {n} avgångens namn.
const HURRY_ALERTS = ['Gå om {m} min, så hinner du med {n}.', 'Om {m} min behöver du gå mot {n}.',
  'Skorna på. Om {m} min går du mot {n}.', 'Snart dags: {n} vill ha dig om {m} min.'];
const RUSH_ALERTS = ['Spring nu, så hinner du med {n}.', 'Iväg nu om du ska hinna med {n}.',
  'Nu kör vi. {n} väntar inte.', 'Full fart, så hinner du med {n}.'];

// Småord som får finnas i både rubriken och raden under.
const SMALL_WORDS = new Set(['du', 'att', 'så', 'med', 'om', 'på', 'i', 'en', 'det', 'är',
  'för', 'mot', 'till', 'efter', 'sen', 'vi', 'dig']);
export const words = (text) => new Set(text.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w && !SMALL_WORDS.has(w)));
const sharesWord = (a, b) => [...words(a)].some((w) => words(b).has(w));

// Samma avgång ger alltid samma ord, olika avgångar blandar. Samma räkning som i appen,
// så att webben och telefonen säger samma sak om samma avgång.
const MASK = (1n << 64n) - 1n;
function pick(list, time, salt, avoiding = null) {
  const fitting = avoiding ? list.filter((item) => !sharesWord(item, avoiding)) : list;
  const options = fitting.length ? fitting : list;
  let x = (BigInt.asUintN(64, BigInt(Math.trunc(time.getTime() / 60000))) + BigInt(salt) * 0x9E3779B97F4A7C15n) & MASK;
  x = ((x ^ (x >> 30n)) * 0xBF58476D1CE4E5B9n) & MASK;
  x = ((x ^ (x >> 27n)) * 0x94D049BB133111EBn) & MASK;
  x ^= x >> 31n;
  return options[Number(x % BigInt(options.length))];
}

const stockholmHour = (date) => Number(new Intl.DateTimeFormat('sv-SE', {
  hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/Stockholm',
}).format(date));

// Veckodag i Stockholm, 1 är söndag och 7 lördag, som i appen.
const WEEKDAYS = { Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7 };
const stockholmWeekday = (date) => WEEKDAYS[new Intl.DateTimeFormat('en-US', {
  weekday: 'short', timeZone: 'Europe/Stockholm',
}).format(date)];

// Orden för stunden: vart du ska och när avgången går. Samma som i appen (Moments.swift).
function momentHeadlines(label, time) {
  const hour = stockholmHour(time);
  const day = stockholmWeekday(time);
  if (day === 7 || day === 1) return ['Helg, ingen stress.'];
  if (label === 'Jobbet') {
    if (day === 2) return ['Ny vecka, nya tåg.'];
    if (day === 6) return ['Fredagsfeeling.'];
    return hour < 10 ? ['Morgonen är din.'] : [];
  }
  if (label === 'Hem') {
    if (hour >= 21 || hour < 4) return ['Sängen kallar.', 'Kvällen är ung.'];
    if (day === 6 && hour >= 14) return ['Helgen väntar.', 'Snart helg.'];
    if (hour >= 16) return ['Soffan väntar.', 'Middagen hägrar.'];
  }
  return [];
}

// Ord för stunden får två platser i listan, så att de syns ungefär hälften av gångerna.
const withMoment = (list, moment) => [...list, ...moment, ...moment];

export function headlines(status, time, label = null) {
  const list = HEADLINES[status] ?? [];
  if (status !== 'calm') return list;
  const morning = stockholmHour(time) < 10 ? MORNING_HEADLINES : [];
  return withMoment([...list, ...morning], momentHeadlines(label, time));
}

// Orden följer avgången, så att de inte byts varje gång skärmen ritas om.
// Minuterna rundas nedåt: hellre en minut för tidigt än ett missat tåg.
export function departureMessage({ status, slackMinutes, time }, label = null) {
  const headline = pick(headlines(status, time, label), time, 1);
  const wait = status === 'rush' ? pick(RUSH_WORDS, time, 2, headline)
    : status === 'missed' ? '–' : `${Math.max(0, Math.floor(slackMinutes))} min`;
  const caption = pick(CAPTIONS[status] ?? [], time, 3, headline);
  return { headline, wait, caption };
}

// Sista biten. Kommer du fram lika snabbt till fots som med något fordon föreslås inga resor,
// bara promenaden. Samma regel och ord som i appen (LastBit.swift).
export const WALK_DETOUR = 1.3;
export const WALK_METERS_PER_MINUTE = 75;
export const WALK_WINS_MINUTES = 3;
export const WALK_MOST_MINUTES = 25;
const LAST_BIT_HEADLINES = ['Bara promenaden kvar.', 'Sista biten till fots.', 'Härifrån går du.', 'Benen tar det härifrån.'];
const ARRIVAL_WORDS = { Hem: 'hemma', Jobbet: 'på jobbet' };

// Promenaden kvar, om den är minst lika bra som den bästa resan, annars null.
export function lastBit(position, place, best, now) {
  const walk = distanceMeters(position, place) * WALK_DETOUR / WALK_METERS_PER_MINUTE;
  if (!(walk <= WALK_MOST_MINUTES)) return null;
  const arrival = new Date(now.getTime() + walk * 60000);
  if (best && best.arrival.getTime() + WALK_WINS_MINUTES * 60000 < arrival.getTime()) return null;
  return { minutes: Math.max(1, Math.round(walk)), arrival };
}

export function lastBitMessage({ minutes, arrival }, label = null) {
  const headline = pick(LAST_BIT_HEADLINES, new Date(arrival.getTime() - minutes * 60000), 40);
  return { headline, line: `${minutes} min promenad, ${arrivalPhrase(label, arrival)}.` };
}

const TRIP_PHRASES = { Hem: 'hem', Jobbet: 'till jobbet' };

export const tripPhrase = (label) => TRIP_PHRASES[label] ?? `till ${label}`;

// Knappar behövs bara när det finns ett val: inte för platsen du är på,
// och inte för den enda andra destinationen om appen redan valt den.
export function destinationChoices(places, activeId, hereId) {
  const choices = places.filter((place) => place.id !== hereId);
  return choices.length === 1 && choices[0].id === activeId ? [] : choices;
}

const CITY_CENTRE = { lat: 59.3303, lon: 18.0586 };
const MAX_SUGGESTIONS = 5;

// Best match first; among equally good ones, the address closest to the city.
export function addressSuggestions(locations) {
  return locations
    .filter((location) => location.coord)
    .map((location) => {
      const [lat, lon] = location.coord;
      return {
        address: `${location.disassembledName}, ${location.parent?.name}`,
        lat,
        lon,
        quality: location.matchQuality ?? 0,
      };
    })
    .sort((a, b) => b.quality - a.quality
      || distanceMeters(a, CITY_CENTRE) - distanceMeters(b, CITY_CENTRE))
    .slice(0, MAX_SUGGESTIONS)
    .map(({ address, lat, lon }) => ({ address, lat, lon }));
}

// Genvägen minns inget mellan körningarna, så under en resa får klockan avgöra:
// på förmiddagen är du på väg till jobbet, annars hem.
export function watchDestination({ home, work, position, now }) {
  const places = [{ id: 'home', label: 'Hem', ...home }];
  if (work) places.push({ id: 'work', label: 'Jobbet', weekdaysOnly: true, ...work });
  const hereId = placeAt(places, position);
  return { place: nextDestination(places, now.getHours() < 12 ? 'work' : 'home', hereId, now), hereId };
}

const stockholmClock = new Intl.DateTimeFormat('sv-SE', {
  hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm',
});

// Påminnelsen: en hel mening, som inte upprepar rubriken.
export function reminderText(trip, label) {
  const { headline } = departureMessage(trip, label);
  const minutes = Math.max(0, Math.floor(trip.slackMinutes));
  return pick(trip.status === 'rush' ? RUSH_ALERTS : HURRY_ALERTS, trip.time, 4, headline)
    .replace('{m}', minutes).replace('{n}', tripName(trip, label));
}

const URGENCY = { calm: 0, hurry: 1, rush: 2 };

// Ett steg i en påminnelse: notis varje gång läget blir allvarligare, klart när det är dags att gå.
// Blir tåget försenat går läget tillbaka, så att du får en ny notis när det skärps igen.
export function reminderStep({ key, status, label }, trips) {
  const train = trips.find((candidate) => candidate.key === key);
  if (!train) return { status, done: true, text: 'Hittar inte din avgång längre. Kolla läget i appen.' };
  if (train.status === 'missed') return { status, done: true };
  const text = URGENCY[train.status] > URGENCY[status] ? reminderText(train, label) : null;
  return { status: train.status, done: Boolean(text) && train.status === 'rush', text };
}

const WATCH_DOTS = { calm: '🟢', hurry: '🟡', rush: '🔴' };

// Kort svar för klockan: färg och besked först, sedan tid och rutt.
export function watchSummary({ place, atPlace, trips }) {
  if (atPlace) return `🏠 Du är redan vid ${place.label}`;
  const { next } = pickTrips(trips);
  if (!next) return `Hittar ingen resa du hinner med just nu\n${place.label}`;
  return [
    `${WATCH_DOTS[next.status]} ${departureMessage(next, place.label).headline}`,
    `${stockholmClock.format(next.time)} ${lineText(next)} från ${next.stop.name}`,
    `Gå senast ${stockholmClock.format(next.leaveAt)}, ${Math.max(1, Math.round(next.walkMinutes))} min gång`,
    routeText(next, place.label),
  ].join('\n');
}

// Bara vardagar: appen föreslår inte destinationen på helgen, men du kan fortfarande välja den själv.
export function isAvailable(place, now) {
  return !place.weekdaysOnly || ![0, 6].includes(now.getDay());
}

// När du är framme blir nästa destination aktiv, så Hem ger Jobbet och tvärtom.
// Annars ligger valet kvar, så att Jobbet inte hoppar tillbaka till Hem under resan.
// `hereId` är destinationen du står vid, `chosenId` det du själv valt, som gäller tills du är framme.
export function nextDestination(places, activeId, hereId, now, chosenId = null) {
  const active = places.find((place) => place.id === activeId) ?? places[0];
  const open = (place) => isAvailable(place, now);
  if (active.id !== hereId && (open(active) || active.id === chosenId)) return active;
  const index = places.indexOf(active);
  const others = [...places.slice(index + 1), ...places.slice(0, index)];
  return others.find((place) => place.id !== hereId && open(place))
    ?? [active, ...others].find((place) => place.id === hereId && open(place))
    ?? active;
}

// Resten av skärmen, samma regler och ord som i appen. Filen i appen står inom parentes.

const nounOf = (mode) => (MODES[mode] ?? OTHER_MODE).noun;
const WORK = 'Jobbet';
const HOME = 'Hem';
const MONDAY = 2;
const FRIDAY = 6;

// När du är framme, med platsens ord: "hemma 08:02", "på jobbet 08:02", annars "framme 08:02" (Board.swift).
export function arrivalPhrase(label, arrival) {
  return `${ARRIVAL_WORDS[label] ?? 'framme'} ${stockholmClock.format(arrival)}`;
}

// Raden under resan: linjen, hållplatsen, bytena och när du är framme. Riktningen behövs först
// vid perrongen, så hemma och på väg får ankomsten dess plats (Board.swift).
export function tripLine(trip, label, atStop) {
  const line = atStop ? lineText(trip) : `${(MODES[trip.mode] ?? OTHER_MODE).line} ${trip.line}`;
  return [`${line} från ${trip.stop.name}`, ...trip.transfers.map((stop) => `byte ${stop}`), arrivalPhrase(label, trip.arrival)].join(' · ');
}

// Hela minuter tills du behöver gå, rundat nedåt. Vid hållplatsen räknas de uppåt, noll sista minuten.
export const minutesToLeave = (slackMinutes) => Math.max(0, Math.floor(slackMinutes));
export const minutesToDeparture = (slackMinutes) => (slackMinutes < 1 ? 0 : Math.ceil(slackMinutes));

// Ringen fylls efter hur lång tid som är kvar, en kvart är full ring (Palette.swift).
export const RING_FULL_MINUTES = 15;
export function ringFraction(leaveAt, status, now) {
  // Framme: ringen sluter sig. Minuterna i mitten räknar ner, ringen säger att du klarade det.
  if (leaveAt && status === 'rest') return leaveAt > now ? 1 : 0;
  if (!leaveAt || !['calm', 'hurry', 'rush'].includes(status)) return 0;
  return Math.min(1, Math.max(0, (leaveAt - now) / 60000 / RING_FULL_MINUTES));
}

// Snooze (Trips.swift). Resan du får om du snoozar: den bästa av dem du kan gå till senare.
export function snoozeTarget(trip, trips) {
  return pickTrips(trips.filter((t) => t.leaveAt > trip.leaveAt)).next;
}

// Knappen under resan. Den syns alltid när det finns en senare avgång att byta till, utom vid hållplatsen.
// { kind: 'snooze', minutes } | { kind: 'undo', enabled } | { kind: 'none' }
export function snoozeButton({ next, trips, atStop, snoozed, now }) {
  if (snoozed) return { kind: 'undo', enabled: snoozed.leaveAt > now };
  const later = atStop ? null : snoozeTarget(next, trips);
  if (!later) return { kind: 'none' };
  return { kind: 'snooze', minutes: Math.max(1, Math.round((later.leaveAt - next.leaveAt) / 60000)) };
}

// Strunta i resan (Board.swift, Moments.swift). Appen håller med, den ifrågasätter inte.
const SKIP_BUTTONS = ['Fuck it.', 'Skit i det.'];
const SKIP_BUTTONS_WORK = ['Sängen vinner.', 'Jobbet klarar sig.'];
const SKIP_BUTTONS_HOME = ['En öl till.', 'Vi tar en till.'];
const SKIP_BUTTONS_OTHER = ['Inte idag.'];
const SKIP_ASKS = ['Dra en rövare?', 'Strunta i det idag?', 'Ska vi skippa idag?'];
const SKIP_ASKS_WORK = ['Ledig idag?', 'Ta en spontan ledig dag?'];
const SKIP_DONES = ['Snyggt. Vi hörs imorgon.', 'Livet är mer än tidtabeller.',
  'Klokt? Oklart. Skönt? Absolut.', 'Bra val. {N} klarar sig.'];
const SKIP_DONES_WORK = ['Ibland vinner soffan.'];
export const SKIP_CONFIRM = 'Ja!';
export const SKIP_CANCEL = 'Nej 🙁';

function momentSkipDones(label, time) {
  const day = stockholmWeekday(time);
  if (label === WORK) return day === FRIDAY ? ['Långhelg. Snyggt.'] : day === MONDAY ? ['Måndagen kan vänta.'] : [];
  if (label === HOME) return day === FRIDAY ? ['Fredag. Du förtjänar det.'] : [];
  return [];
}

export function skipWords(label, time, mode) {
  const extra = label === WORK ? SKIP_BUTTONS_WORK : label === HOME ? SKIP_BUTTONS_HOME : SKIP_BUTTONS_OTHER;
  const button = pick([...SKIP_BUTTONS, ...extra], time, 5);
  const ask = pick([...SKIP_ASKS, ...(label === WORK ? SKIP_ASKS_WORK : [])], time, 6, button);
  const noun = nounOf(mode);
  const dones = withMoment([...SKIP_DONES, ...(label === WORK ? SKIP_DONES_WORK : [])], momentSkipDones(label, time));
  const done = pick(dones, time, 7, button).replace('{N}', noun[0].toUpperCase() + noun.slice(1));
  return { button, ask, detail: `Vi slutar påminna dig om ${noun} idag.`, done };
}

// Dagen i Stockholm, så att ett "strunta i det" gäller till midnatt (Glance.swift).
const stockholmDayFormat = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Stockholm',
});
export const stockholmDay = (date) => stockholmDayFormat.format(date);
export const skipKey = (placeId, now) => `${placeId}|${stockholmDay(now)}`;

// Framme vid hållplatsen (Arrival.swift). En station är stor och GPS:en osäker, så framme räknas generöst.
export const AT_STOP_METERS = 75;
export const LEFT_STOP_METERS = 250;
export const LEFT_PLACE_MARGIN_METERS = 30;

export function isAtStop(position, stop, accuracy = 0) {
  return distanceMeters(position, stop) <= Math.max(AT_STOP_METERS, Math.min(accuracy, 100));
}

// Du är kvar vid platsen och inte vid hållplatsen intill, till exempel bussen utanför porten.
export function isStillAt(place, position, stop) {
  if (!place) return false;
  return distanceMeters(position, stop) + LEFT_PLACE_MARGIN_METERS >= distanceMeters(position, place);
}

// Resan när du står vid hållplatsen: ingen gångväg kvar, och lugnt ända tills tåget går.
export function arrivedTrip(trip, now) {
  const slackMinutes = (trip.time - now) / 60000;
  return { ...trip, leaveAt: trip.time, walkMinutes: 0, walkMeters: 0, slackMinutes, status: slackMinutes < 0 ? 'missed' : 'calm' };
}

// Avgången att vänta på när du kommer fram: bland dem som går härifrån, den som är framme först.
// Kommer två fram samtidigt är det den som går först: du står ju redan på perrongen.
export function tripAtStop(trips, position, now, { accuracy = 0, place = null } = {}) {
  return pickAtStop(trips
    .filter((trip) => trip.time > now && isAtStop(position, trip.stop, accuracy) && !isStillAt(place, position, trip.stop))
    .map((trip) => arrivedTrip(trip, now)));
}

// Snabbast fram, och vid lika det tåg som går först. Hemifrån är det tvärtom (pickTrips).
export function pickAtStop(trips) {
  return trips.filter((trip) => trip.status !== 'missed').reduce((best, trip) => (
    !best || trip.arrival < best.arrival || (+trip.arrival === +best.arrival && trip.time < best.time) ? trip : best
  ), null);
}

// Ett tåg från samma hållplats som går före det låsta och är framme minst lika tidigt, eller null.
export function earlierAtStop(locked, trips, now) {
  return pickAtStop(trips
    .filter((trip) => trip.key !== locked.key && trip.stop.name === locked.stop.name && trip.time > now
      && trip.time < locked.time && trip.arrival <= locked.arrival)
    .map((trip) => arrivedTrip(trip, now)));
}

// Läget på skärmen. Står du vid hållplatsen och tåget inte har gått är det 'rest': du hann.
export function screenMood(status, atStop) {
  if (atStop && status === 'calm') return 'rest';
  return ['calm', 'hurry', 'rush'].includes(status) ? status : 'idle';
}

// Vad som händer med en låst avgång: 'waiting', 'boarded' (du åkte med) eller 'left' (du gick därifrån).
export function stopOutcome(trip, position, now) {
  const away = position ? distanceMeters(position, trip.stop) > LEFT_STOP_METERS : false;
  if (now >= trip.time) return 'boarded';
  if (away) return trip.time - now < 60000 ? 'boarded' : 'left';
  return 'waiting';
}

export const ARRIVED_HEADLINES = ['Yes, du hann.', 'Du klarade det.', 'Där satt den.', 'Snyggt, du hann.'];
export const ARRIVED_CAPTIONS = ['att pusta ut', 'i lugn och ro', 'att bara vara'];
const BOARDED_HEADLINES = ['Trevlig resa.', 'Luta dig tillbaka.', 'Bra jobbat. Trevlig resa.'];

// Orden medan du väntar vid hållplatsen. Sista minuten står det "Strax går", aldrig 0 min.
export function arrivedMessage(minutes, time) {
  const headline = pick(ARRIVED_HEADLINES, time, 20);
  if (minutes < 1) return { headline, wait: 'Strax', caption: 'går' };
  return { headline, wait: `${minutes} min`, caption: pick(ARRIVED_CAPTIONS, time, 21, headline) };
}

function momentBoarded(label, time) {
  const hour = stockholmHour(time);
  const day = stockholmWeekday(time);
  if (label === WORK) return day === FRIDAY ? ['Sista dagen. Kör hårt.'] : hour < 11 ? ['Ha en bra dag.'] : [];
  if (label === HOME) {
    if (day === FRIDAY && hour >= 14) return ['Trevlig helg.'];
    return hour >= 16 || hour < 4 ? ['Trevlig kväll.'] : [];
  }
  return [];
}

export function boardedHeadline(time, label = null) {
  return pick(withMoment(BOARDED_HEADLINES, momentBoarded(label, time)), time, 22);
}

// Säg till (Tell.swift, LastBit.swift). Det ska låta som du: ingen länk, ingen adress, ingen hållplats.
const TELL_HOME = ['Sitter på {n}. Hemma {t}, sätt på något gott.', 'På {n} nu. Hemma {t}, gör plats i soffan.',
  'Hann med {n}. Hemma {t}, applåder mottages.', 'På {n}. Hemma {t}. Längtar redan.'];
const TELL_HOME_LATE = ['På {n}. Hemma {t}. Väck mig inte om jag somnar på soffan.', 'Sitter på {n}. Hemma {t}, jag tassar in.',
  'På {n} nu. Hemma {t}. Lämna en lampa tänd.'];
const TELL_HOME_DAY = ['Sitter på {n}. Hemma {t}.', 'På {n} nu. Hemma {t}, sätt på kaffet.', 'Hann med {n}. Hemma {t}, applåder mottages.'];
const TELL_WORK = ['På {n}. Inne {t}. Börja utan mig, men inte kaffet.', 'Sitter på {n}. Inne {t}, håll en stol varm.',
  'Hann med {n}. Inne {t}. Se upptagna ut.'];
const TELL_OTHER = ['På väg {p}. Framme {t}. Ingen återvändo nu.', 'Sitter på {n} {p}. Framme {t}.', 'Hann med {n}. Framme {t}, applåder mottages.'];
const TELL_WALK_HOME = ['Promenerar hem nu. Hemma {t}.', 'Sista biten nu. Hemma {t}, sätt på något gott.', 'Snart där. Hemma {t}.'];
const TELL_WALK_WORK = ['Går sista biten. Inne {t}.', 'Snart där. Inne {t}, håll en stol varm.'];
const TELL_WALK_OTHER = ['Sista biten till fots. Framme {t}.', 'Snart där. Framme {t}.'];

const tellButton = (label) => (label === HOME ? 'Säg till hemma' : label === WORK ? 'Säg till jobbet' : 'Säg till');

// Med ett byte kvar är tiden ett löfte, så då står det "runt".
export function tellWords(trip, label) {
  const hour = stockholmHour(trip.arrival);
  const list = label === HOME ? (hour >= 22 || hour < 5 ? TELL_HOME_LATE : hour >= 16 ? TELL_HOME : TELL_HOME_DAY)
    : label === WORK ? TELL_WORK : TELL_OTHER;
  const clock = stockholmClock.format(trip.arrival);
  const message = pick(list, trip.time, 30)
    .replace('{n}', nounOf(trip.mode))
    .replace('{t}', trip.transfers.length ? `runt ${clock}` : clock)
    .replace('{p}', tripPhrase(label));
  return { button: tellButton(label), message };
}

export function tellWalkWords({ arrival }, label) {
  const list = label === HOME ? TELL_WALK_HOME : label === WORK ? TELL_WALK_WORK : TELL_WALK_OTHER;
  return { button: tellButton(label), message: pick(list, arrival, 41).replace('{t}', stockholmClock.format(arrival)) };
}

// Gångvägen som är kvar. SL:s gångväg räknades från där resan hämtades, så den skalas med
// fågelvägen nu och krymper medan du går (Arrival.swift).
export function walkLeft(position, stop, walkMeters, fetchedFrom) {
  const straight = distanceMeters(position, stop);
  if (!(walkMeters > 0) || !fetchedFrom) return straight;
  const then = distanceMeters(fetchedFrom, stop);
  if (then <= 1) return straight;
  return straight * Math.min(2, Math.max(1, walkMeters / then));
}
