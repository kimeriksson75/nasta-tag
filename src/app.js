import {
  addressSuggestions, arrivedMessage, arrivedTrip, earlierAtStop, screenMood, bearingDegrees, boardedHeadline, buildTrips, departureMessage,
  distanceMeters, distanceText, lastBit, lastBitMessage, minutesToDeparture, minutesToLeave, nextDestination, pickTrips,
  placeAt, ringFraction, routeBearing, skipKey, skipWords, snoozeButton, stopOutcome, tellWalkWords, tellWords,
  tripAtStop, tripLine, tripName, tripPhrase, walkLeft, walkSteps, isAtStop,
} from './logic.js';
import { drawRoute, followMe, openMap, themeMap } from './map.js';
import { abortAfter, fetchUpcomingTrips, fetchWalkRoute } from './trip.js';

const ADDRESS_URL = 'https://journeyplanner.integration.sl.se/v2/stop-finder';
const OLD_HOME_KEY = 'nasta-tag.home';
const PLACES_KEY = 'nasta-tag.places';
const REMINDER_KEY = 'nasta-tag.reminder';
const SKIP_KEY = 'nasta-tag.skippedDay';
const API_URL = location.hostname === 'medgesej.se' ? 'https://nasta-tag-production.up.railway.app' : '';
const PUSH_KEY = 'BNkk_La9F8B2DPFc6wgGUCp_8uRT3ZvUzQQiuVHnyHsfEHQKBbKOiC2AqtGWFMJQ9cw1xRIHLbFpldAwRmri0dQ';
const CAN_NOTIFY = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const SUGGESTED_LABELS = ['Hem', 'Jobbet'];
const REFRESH_MS = 30000;
const MOVED_METERS = 40;
const SEARCH_DELAY_MS = 250;
// Samma tider som i appen (AppModel.swift).
const MISSED_MS = 15000; // så länge Missad står kvar innan nästa avgång visas
const BOARDED_SLACK_MS = 30 * 60000; // så länge efter ankomsten Trevlig resa står kvar
const RING_LENGTH = 2 * Math.PI * 123;

const $ = (id) => document.getElementById(id);
const clock = new Intl.DateTimeFormat('sv-SE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm' });

function loadPlaces() {
  const saved = JSON.parse(localStorage.getItem(PLACES_KEY) ?? 'null');
  if (saved) return saved;
  const home = JSON.parse(localStorage.getItem(OLD_HOME_KEY) ?? 'null');
  if (!home) return { places: [], activeId: null };
  const id = crypto.randomUUID();
  return { places: [{ ...home, id, label: 'Hem' }], activeId: id };
}

const state = {
  metro: null, // tunnelbanans stationer, för äldre sparade destinationer och för att välja start utan plats
  ...loadPlaces(), // places: [{ id, label, address, lat, lon, weekdaysOnly }], activeId
  chosenId: null, // destinationen du själv valt, gäller tills du är framme
  hereId: null, // destinationen du står vid, om någon
  reminder: JSON.parse(localStorage.getItem(REMINDER_KEY)), // { id, until, stop, destination, key }
  reminderProblem: null,
  movingReminder: false,
  walkStop: null, // hållplatsen gångvyn visar vägen till
  walkRoute: null, // gångvägens punkter medan gångvyn är öppen
  heading: null, // kompassriktning, null tills telefonen har svarat
  compassOffered: typeof window.DeviceOrientationEvent?.requestPermission === 'function',
  arrowAngle: 0,
  draft: null, // destinationen som redigeras i inställningarna
  position: null,
  accuracy: 0, // hur osäker positionen är, i meter
  walkedFrom: null, // där resorna hämtades
  journeys: null, // resorna från SL till destinationen i journeysFor
  journeysFor: null,
  fetchedAt: null,
  problem: null, // { text, retry }
  // Resan, som i appen: snooze, missad, framme vid hållplatsen, ombord och strunta i det idag.
  snoozed: null, // avgången du hoppade över
  snoozedTo: null, // avgången du snoozade till
  missed: null, // { trip, until }
  shown: null, // avgången som visades förra sekunden, så att det märks när den blir missad
  atStop: null, // avgången du står och väntar på, låst
  boarded: null, // { trip, until }
  skippedDay: localStorage.getItem(SKIP_KEY), // "platsens id|2026-11-15"
  skipDone: null,
  now: new Date(),
  trips: [],
};

const activePlace = () => state.places.find((p) => p.id === state.activeId) ?? null;

function savePlaces() {
  const { places, activeId } = state;
  localStorage.setItem(PLACES_KEY, JSON.stringify({ places, activeId }));
}

function stationByName(name) {
  return state.metro.stations.find((s) => s.name === name);
}

// Byts destinationen börjar resan om: ingen snooze, inget låst tåg.
function forgetTrip() {
  Object.assign(state, { snoozed: null, snoozedTo: null, missed: null, shown: null, atStop: null, boarded: null });
}

// Hem ger Jobbet och tvärtom när du är framme. Ett eget val gäller tills du är framme.
function chooseDestination() {
  state.hereId = state.position ? placeAt(state.places, state.position) : null;
  const destination = nextDestination(state.places, state.activeId, state.hereId, new Date(), state.chosenId);
  if (destination.id !== state.chosenId) state.chosenId = null;
  if (destination.id !== state.activeId) {
    state.activeId = destination.id;
    forgetTrip();
    savePlaces();
  }
  return destination;
}

let tripsAsked = 0;
async function refreshTrips() {
  if (!state.position || !state.places.length) return;
  const destination = chooseDestination();
  if (state.hereId === destination.id) return render();
  const asked = ++tripsAsked;
  const from = state.position;
  try {
    const journeys = await fetchUpcomingTrips(from, destination);
    if (asked !== tripsAsked) return; // ett nyare svar är på väg
    state.journeys = journeys;
    state.journeysFor = destination.id;
    state.fetchedAt = new Date();
    state.walkedFrom = from;
    state.problem = null;
  } catch {
    if (asked === tripsAsked && state.journeysFor !== destination.id) {
      state.problem = { text: 'Kunde inte hämta resor från SL.', retry: true };
    }
  }
  render();
  followReminder();
}

let fetchedFrom = null;
async function onPosition({ coords }) {
  const position = { lat: coords.latitude, lon: coords.longitude };
  state.position = position;
  state.accuracy = coords.accuracy ?? 0;
  followOnMap();
  if (state.problem?.gps) state.problem = null;
  $('start-picker').hidden = true;
  render();
  if (fetchedFrom && distanceMeters(fetchedFrom, position) < MOVED_METERS) return;
  fetchedFrom = position;
  await refreshTrips();
}

function onPositionError() {
  if (state.position) return;
  state.problem = { text: 'Hittar inte din plats. Tillåt plats eller välj station här nedanför.', retry: true, gps: true };
  $('start-picker').hidden = false;
  render();
}

let watchId = null;
function startLocating() {
  if (watchId !== null) navigator.geolocation?.clearWatch(watchId);
  if (!navigator.geolocation) return onPositionError();
  watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
    enableHighAccuracy: true, maximumAge: 30000, timeout: 15000,
  });
}

// Läget syns i en enda färg på ringen, rubriken och knappen: grönt, gult, rött, grått.
function setMood(mood) {
  const root = document.documentElement;
  if (root.dataset.status === mood) return;
  root.dataset.status = mood;
  themeMap(mood);
}

// MARK: Resan, samma ordning som appen räknar varje sekund (AppModel.swift)

const isSkipped = () => Boolean(activePlace()) && state.skippedDay === skipKey(activePlace().id, state.now);

function picked() {
  const { trips, snoozed } = state;
  return pickTrips(trips.filter((trip) => !snoozed || trip.leaveAt > snoozed.leaveAt));
}

function nextTrip() {
  return state.atStop ? arrivedTrip(state.atStop, state.now) : picked().next;
}

// Du kommer fram lika snabbt till fots: inga resor, bara promenaden.
function walkWins() {
  const destination = activePlace();
  if (state.atStop || isSkipped() || !state.position || !destination || !Number.isFinite(destination.lat)
    || destination.id === state.hereId) return null;
  return lastBit(state.position, destination, pickTrips(state.trips).next, state.now);
}

const currentLastBit = () => (state.boarded ? null : walkWins());

// En snooze glöms först när avgången du snoozade till inte är din längre.
function forgetOldSnoozes() {
  const { snoozed, now } = state;
  if (snoozed && snoozed.time < now && nextTrip()?.key !== state.snoozedTo) state.snoozed = null;
}

function board(trip) {
  Object.assign(state, { atStop: null, missed: null, snoozed: null, shown: null });
  state.boarded = { trip, until: new Date(Math.max(trip.arrival, state.now) + BOARDED_SLACK_MS) };
  cancelReminder();
}

// Framme vid hållplatsen låses avgången. Går tåget medan du står där åkte du med.
function noticeArrival() {
  const { now, trips, position } = state;
  const { boarded } = state;
  const bit = walkWins();
  if (boarded && (now >= boarded.until || (bit && now >= boarded.trip.arrival - (bit.minutes + 3) * 60000))) {
    state.boarded = null;
  }
  if (state.atStop) {
    let current = trips.find((trip) => trip.key === state.atStop.key) ?? state.atStop;
    // Kommer ett tåg före det låsta som är framme lika tidigt byter låset till det.
    const earlier = earlierAtStop(current, trips, now);
    if (earlier) current = trips.find((trip) => trip.key === earlier.key) ?? current;
    state.atStop = current;
    const outcome = stopOutcome(current, position, now);
    if (outcome === 'waiting') return;
    if (outcome === 'boarded') return board(current);
    state.atStop = null;
  }
  if (state.boarded || isSkipped() || !position) return;
  const { snoozed } = state;
  const candidates = trips.filter((trip) => !snoozed || trip.time > snoozed.time);
  const here = state.places.find((p) => p.id === state.hereId && Number.isFinite(p.lat)) ?? null;
  const trip = tripAtStop(candidates, position, now, { accuracy: state.accuracy, place: here });
  if (!trip) return;
  state.atStop = trips.find((t) => t.key === trip.key) ?? trip;
  state.missed = null;
  state.shown = null;
}

// När tiden att gå tar slut visas avgången som missad en stund, sedan nästa.
function noticeMissed() {
  const { now, missed, shown } = state;
  if (missed && (now >= missed.until || missed.trip.time < now - 60000)) state.missed = null;
  const next = nextTrip();
  if (!state.missed && !state.atStop && !state.boarded && shown && next?.key !== shown.key && shown.leaveAt <= now && !isSkipped()) {
    const trip = state.trips.find((t) => t.key === shown.key) ?? shown;
    state.missed = { trip: { ...trip, slackMinutes: (trip.leaveAt - now) / 60000, status: 'missed' }, until: new Date(+now + MISSED_MS) };
  }
  state.shown = state.missed ? null : next;
}

function tick() {
  state.now = new Date();
  const destination = activePlace();
  state.trips = destination && state.journeys && state.journeysFor === destination.id ? buildTrips(state.journeys, state.now) : [];
  forgetOldSnoozes();
  noticeArrival();
  noticeMissed();
  if (currentLastBit() || state.boarded || isSkipped()) cancelReminder();
}

function toggleSnooze() {
  const { now } = state;
  if (state.snoozed) {
    if (state.snoozed.leaveAt <= now) return;
    state.snoozed = null;
  } else {
    const next = nextTrip();
    if (!next || snoozeButton({ next, trips: state.trips, atStop: Boolean(state.atStop), snoozed: null, now }).kind !== 'snooze') return;
    state.snoozed = next;
    state.snoozedTo = picked().next?.key;
  }
  state.shown = nextTrip();
  render();
  followReminder();
}

function currentSkipWords() {
  const trip = state.missed?.trip ?? nextTrip();
  const destination = activePlace();
  return trip && destination ? skipWords(destination.label, trip.time, trip.mode) : null;
}

function askSkip() {
  const words = currentSkipWords();
  if (!words) return;
  $('skip-ask').textContent = words.ask;
  $('skip-detail').textContent = words.detail;
  $('skip-dialog').showModal();
}

function skipToday() {
  state.skipDone = currentSkipWords()?.done ?? 'Okej. Vi hörs imorgon.';
  state.skippedDay = skipKey(activePlace().id, new Date());
  localStorage.setItem(SKIP_KEY, state.skippedDay);
  state.snoozed = null;
  state.missed = null;
  cancelReminder();
  render();
}

function unskip() {
  state.skippedDay = null;
  localStorage.removeItem(SKIP_KEY);
  render();
}

// Delningsrutan väljer mottagare: appen skickar inget själv och ser inga kontakter.
async function tell() {
  const button = $('tell');
  const text = button.dataset.message;
  try {
    if (navigator.share) return await navigator.share({ text });
    await navigator.clipboard.writeText(text);
    button.textContent = 'Kopierat';
    setTimeout(render, 2000);
  } catch {
    // Du stängde delningsrutan.
  }
}

// MARK: Påminnelsen, webbens motsvarighet till Följ

function saveReminder(reminder) {
  state.reminder = reminder;
  if (reminder) localStorage.setItem(REMINDER_KEY, JSON.stringify(reminder));
  else localStorage.removeItem(REMINDER_KEY);
}

function renderReminder(next, show) {
  if (state.reminder && Date.now() > state.reminder.until) saveReminder(null);
  const button = $('remind');
  const on = Boolean(state.reminder);
  button.hidden = !CAN_NOTIFY || !show || (!on && !['calm', 'hurry'].includes(next?.status));
  button.setAttribute('aria-pressed', String(on));
  button.className = on ? 'card wide' : 'filled';
  button.textContent = state.reminderProblem ?? (on ? 'Sluta påminna' : 'Påminn mig');
}

async function pushSubscription() {
  const registration = await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  const key = Uint8Array.from(atob(PUSH_KEY.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return await registration.pushManager.getSubscription()
    ?? registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

async function post(path, body) {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Servern svarade ${res.status}`);
  return res.text();
}

async function armReminder(next) {
  const destination = activePlace();
  const id = await post('/api/remind', {
    subscription: await pushSubscription(),
    key: next.key,
    time: next.time.toISOString(),
    status: next.status,
    from: state.position,
    to: { lat: destination.lat, lon: destination.lon },
    label: destination.label,
  });
  return {
    id, until: next.time.getTime() + 60000, stop: next.stop.name, destination: destination.id, key: next.key,
  };
}

async function startReminder() {
  if (await Notification.requestPermission() !== 'granted') {
    throw new Error('Tillåt notiser för appen i Inställningar');
  }
  saveReminder(await armReminder(nextTrip()));
}

// Påminnelsen följer resan: snoozar du, byter hållplats eller mål flyttar den med.
// Är det redan dags att gå finns inget kvar att påminna om.
async function followReminder() {
  const { reminder } = state;
  const next = nextTrip();
  if (!reminder || !next || state.movingReminder || state.atStop) return;
  const same = reminder.key ? reminder.key === next.key : reminder.stop === next.stop.name;
  if (same && reminder.destination === activePlace()?.id) return;
  state.movingReminder = true;
  try {
    const moved = next.status === 'rush' ? null : await armReminder(next);
    await post('/api/remind/cancel', { id: reminder.id }).catch(() => {});
    saveReminder(moved);
    render();
  } catch {
    // Den gamla påminnelsen ligger kvar, och nästa uppdatering försöker igen.
  } finally {
    state.movingReminder = false;
  }
}

// På tåget, sista biten och när du struntar i resan finns inget att påminna om.
function cancelReminder() {
  const { reminder } = state;
  if (!reminder) return;
  saveReminder(null);
  post('/api/remind/cancel', { id: reminder.id }).catch(() => {});
}

async function toggleReminder() {
  state.reminderProblem = null;
  try {
    if (state.reminder) {
      await post('/api/remind/cancel', { id: state.reminder.id });
      saveReminder(null);
    } else {
      await startReminder();
    }
  } catch (error) {
    state.reminderProblem = error.message.startsWith('Tillåt') ? error.message : 'Det gick inte. Försök igen.';
  }
  render();
}

// MARK: Överst: vart du ska

function renderDestinations() {
  const destination = activePlace();
  const choices = state.places.filter((place) => place.id !== state.hereId);
  $('place-name').textContent = destination?.label ?? '';
  $('place').hidden = !destination;
  const menu = choices.length > 1;
  $('place').classList.toggle('menu', menu);
  const select = $('place-select');
  select.hidden = !menu;
  const key = JSON.stringify([choices.map((p) => [p.id, p.label]), state.activeId]);
  if (select.dataset.key === key) return;
  select.dataset.key = key;
  select.replaceChildren(...choices.map((place) => new Option(place.label, place.id, false, place.id === state.activeId)));
}

function chooseFromMenu() {
  const id = $('place-select').value;
  if (id === state.activeId) return;
  forgetTrip();
  state.activeId = id;
  state.chosenId = id;
  applyPlaces();
}

// MARK: Kompassen och gångkortet

function onOrientation(event) {
  const heading = event.webkitCompassHeading ?? (event.absolute ? 360 - event.alpha : null);
  if (heading === null || Number.isNaN(heading)) return;
  state.heading = heading;
  renderArrows();
  followOnMap();
}

function listenToCompass() {
  state.compassOffered = false;
  addEventListener('deviceorientation', onOrientation);
  addEventListener('deviceorientationabsolute', onOrientation);
}

// iPhone kräver ett tryck första gången. Har du redan sagt ja går det utan.
async function askForCompass(fromTap) {
  try {
    if (await DeviceOrientationEvent.requestPermission() === 'granted') listenToCompass();
    else if (fromTap) state.compassOffered = false;
  } catch {
    if (fromTap) state.compassOffered = false;
  }
  renderArrows();
}

// Gångvägen som är kvar, eller null när du står vid hållplatsen.
function stopDistance(next) {
  const { position, atStop, accuracy } = state;
  if (!next || !position || atStop || isAtStop(position, next.stop, accuracy)) return null;
  return walkLeft(position, next.stop, next.walkMeters, state.walkedFrom);
}

// Pilen pekar mot hållplatsen när telefonen har kompass, annars står en gubbe där.
function renderArrows() {
  const { position, heading, walkStop } = state;
  const stop = walkStop ?? nextTrip()?.stop;
  const on = heading !== null && position && stop;
  for (const arrow of document.querySelectorAll('.arrow')) arrow.hidden = !on;
  $('walker').hidden = Boolean(on);
  if (!on) return;
  // Kortaste vägen runt, så att pilen inte snurrar ett varv när den passerar norr.
  const target = bearingDegrees(position, stop) - heading;
  state.arrowAngle += ((target - state.arrowAngle + 540) % 360 + 360) % 360 - 180;
  document.documentElement.style.setProperty('--arrow', `${state.arrowAngle}deg`);
}

function renderWalkCard(next, show, invisible) {
  const card = $('compass');
  card.hidden = !show || !next;
  card.classList.toggle('ghost', invisible);
  card.inert = invisible;
  if (card.hidden) return;
  const left = stopDistance(next);
  const minutes = `${Math.max(1, Math.round(next.walkMinutes))} min`;
  $('compass-text').textContent = left === null ? 'Du är vid hållplatsen' : `${distanceText(left)} · ${minutes}`;
  $('compass-stop').textContent = `till ${next.stop.name} · visa vägen`;
  if (left !== null) $('walk-distance').textContent = `${distanceText(left)} · ${minutes} gång`;
  renderArrows();
}

function stepRow({ text, distance }) {
  const row = document.createElement('li');
  const what = document.createElement('span');
  what.textContent = text;
  const far = document.createElement('span');
  far.textContent = distance;
  row.append(what, far);
  return row;
}

let mapReady = null;

// Uppåt på kartan är dit du tittar. Utan kompass är det dit gångvägen leder.
function followOnMap() {
  const { position, walkStop, heading, walkRoute } = state;
  if (!$('walk').open || !walkStop) return;
  const along = walkRoute ? routeBearing(position, walkRoute) : bearingDegrees(position, walkStop);
  followMe(position, heading ?? along);
}

async function loadWalkRoute() {
  const { position, walkStop: stop } = state;
  try {
    const route = await fetchWalkRoute(position, stop);
    if (state.walkStop !== stop || !$('walk').open) return;
    $('walk-steps').replaceChildren(...walkSteps(route.steps, stop.name).map(stepRow));
    $('walk-status').textContent = '';
    state.walkRoute = route.coordinates;
    await mapReady;
    drawRoute(route.coordinates, stop);
    followOnMap();
  } catch {
    $('walk-status').textContent = 'Hittar ingen gångväg just nu. Prova Kartor.';
  }
}

// Byter resan hållplats medan gångvyn är öppen följer vyn med.
function showWalkStop(stop) {
  if (state.walkStop?.name === stop.name) return;
  state.walkStop = stop;
  state.walkRoute = null;
  $('walk-title').textContent = `Till ${stop.name}`;
  $('walk-maps').href = `https://maps.apple.com/?daddr=${stop.lat},${stop.lon}&dirflg=w`;
  $('walk-steps').replaceChildren();
  $('walk-status').textContent = '';
  loadWalkRoute();
}

function openWalkView() {
  const next = nextTrip();
  if (!next) return;
  if (state.compassOffered) askForCompass(true);
  state.walkStop = null;
  $('walk').showModal();
  // Vägbeskrivningen väntar inte på kartan, den ska synas även om kartan inte går att ladda.
  $('walk-map').hidden = false;
  mapReady = openMap($('walk-map'), document.documentElement.dataset.status)
    .then(followOnMap)
    .catch(() => { $('walk-map').hidden = true; });
  showWalkStop(next.stop);
}

// MARK: Mitten: ringen

// Ringen räknas om varje bildruta, färgen tar den från läget, så den ligger aldrig före rubriken.
const ring = { leaveAt: null, mood: 'idle' };
function drawRing() {
  const fraction = ringFraction(ring.leaveAt, ring.mood, new Date());
  const fill = $('ring-fill');
  fill.style.strokeDashoffset = String(RING_LENGTH * (1 - fraction));
  fill.style.opacity = fraction > 0 ? '1' : '0';
  requestAnimationFrame(drawRing);
}

function showRing(leaveAt, mood, wait, caption) {
  ring.leaveAt = leaveAt;
  ring.mood = mood;
  $('time').textContent = wait;
  $('advice').textContent = caption;
}

// Allt under ringen har fast plats, så att ringen står still när resan byts.
function showTrip({ headline, wait, caption, leaveAt, mood, name, line, missedSeconds = null }) {
  $('trip').hidden = false;
  $('note').hidden = true;
  $('verdict').textContent = headline;
  showRing(leaveAt, mood, wait, caption);
  $('train').textContent = name;
  $('line').hidden = missedSeconds !== null;
  $('line').textContent = line;
  $('next-in').hidden = missedSeconds === null;
  $('next-in').textContent = `Nästa avgång om ${missedSeconds} s`;
}

// Allt som inte är en resa: rubrik, en rad, och kanske en knapp eller två.
function showNote({ title, line = '', accent = false, share = null, action = null }) {
  $('trip').hidden = true;
  $('note').hidden = false;
  $('note-title').textContent = title;
  $('note-title').classList.toggle('accent', accent);
  $('note-line').textContent = line;
  const tellButton = $('tell');
  tellButton.hidden = !share;
  if (share && tellButton.textContent !== 'Kopierat') tellButton.textContent = share.button;
  if (share) tellButton.dataset.message = share.message;
  const button = $('note-action');
  button.hidden = !action;
  button.textContent = action?.text ?? '';
  noteAction = action?.run ?? null;
}
let noteAction = null;

function blocker(destination, next) {
  if (!destination) return { text: 'Börja med att lägga till en destination.', action: { text: 'Lägg till plats', run: openSettings } };
  if (state.problem) {
    return { text: state.problem.text, action: state.problem.retry ? { text: 'Försök igen', run: retry } : null };
  }
  if (!state.position) return { text: 'Letar efter din plats …' };
  if (state.hereId === destination.id) return { text: `Du är redan vid ${destination.label}.` };
  if (!state.journeys || state.journeysFor !== destination.id) return { text: 'Hämtar resor …' };
  if (!next) return { text: 'Hittar ingen resa du hinner med just nu.' };
  return null;
}

let lastAllMissed = 0;
function render() {
  tick();
  const destination = activePlace();
  const { now, missed, boarded } = state;
  const label = destination?.label;
  const next = nextTrip();
  const bit = currentLastBit();
  const skipped = isSkipped();
  const blocked = blocker(destination, next);
  renderDestinations();
  $('updated').textContent = `Uppdaterad ${clock.format(state.fetchedAt ?? now)}`;
  $('updated').classList.toggle('ghost', !state.fetchedAt);

  const mood = (boarded || bit) && !skipped ? 'calm'
    : screenMood(!blocked && !skipped && !missed ? next?.status : null, Boolean(state.atStop));
  setMood(mood);
  // Gångkortet och påminnelsen gäller bara en resa. När avgången är missad står de kvar men syns inte.
  const tripShown = !blocked && !skipped && !boarded && !bit;
  renderWalkCard(next, tripShown, Boolean(missed));
  renderReminder(next, tripShown && !missed && !state.atStop);
  $('hero').classList.toggle('waiting', !blocked && !skipped && !boarded && !bit);

  if (skipped && destination) {
    return showNote({
      title: state.skipDone ?? 'Okej. Vi hörs imorgon.',
      line: `Inga påminnelser om resan ${tripPhrase(label)} idag.`,
      action: { text: 'Visa avgångar igen', run: unskip },
    });
  }
  if (boarded && destination) {
    const { trip } = boarded;
    return showNote({
      title: boardedHeadline(trip.time, label),
      line: `Med ${tripName(trip, label)}. Framme cirka ${clock.format(trip.arrival)}.`,
      accent: true,
      share: tellWords(trip, label),
      action: { text: 'Visa avgångar', run: () => { state.boarded = null; state.shown = null; render(); } },
    });
  }
  if (bit && destination) {
    const { headline, line } = lastBitMessage(bit, label);
    return showNote({ title: headline, line, accent: true, share: tellWalkWords(bit, label) });
  }
  if (!blocked && missed) {
    const { trip, until } = missed;
    const message = departureMessage({ status: 'missed', slackMinutes: 0, time: trip.time }, label);
    // Nedräkningen till nästa avgång står kvar i ringen, så att du ser hur länge du har på dig.
    const after = next && next.key !== trip.key ? next : null;
    showTrip({
      headline: message.headline,
      wait: after ? `${minutesToLeave(after.slackMinutes)} min` : message.wait,
      caption: after ? `tills du går till ${clock.format(after.time)}` : message.caption,
      leaveAt: null,
      mood: 'idle',
      name: tripName(trip, label),
      missedSeconds: Math.max(0, Math.ceil((until - now) / 1000)),
    });
    const words = currentSkipWords();
    renderToggle(words ? { text: words.button, on: false, run: askSkip, label: 'Strunta i resan idag' } : null);
    $('skip-link').classList.add('ghost');
    return;
  }
  if (blocked) {
    if (!next && state.journeys && state.journeysFor === destination?.id && !state.problem && Date.now() - lastAllMissed > 10000) {
      // SL ger bara tre resor åt gången. Har alla gått frågar vi efter nya, högst var tionde sekund.
      lastAllMissed = Date.now();
      refreshTrips();
    }
    return showNote({ title: blocked.text, action: blocked.action });
  }

  const atStop = next.key === state.atStop?.key;
  const message = atStop ? arrivedMessage(minutesToDeparture(next.slackMinutes), next.time) : departureMessage(next, label);
  showTrip({
    headline: message.headline,
    wait: message.wait,
    caption: message.caption,
    leaveAt: next.leaveAt,
    mood,
    name: tripName(next, label),
    line: tripLine(next, label, atStop),
  });
  const button = snoozeButton({ next, trips: state.trips, atStop: Boolean(state.atStop), snoozed: state.snoozed, now });
  if (button.kind === 'snooze') renderToggle({ text: `Snooze ${button.minutes} min`, on: false, run: toggleSnooze, hint: 'Hoppa över den här avgången och ta nästa' });
  else if (button.kind === 'undo') renderToggle({ text: 'Ångra snooze', on: true, run: toggleSnooze, disabled: !button.enabled });
  else renderToggle(null);
  // Vid hållplatsen finns inget att strunta i, men länken har kvar sin plats.
  $('skip-link').classList.toggle('ghost', atStop);
  $('skip-link').inert = atStop;
  if ($('walk').open) showWalkStop(next.stop);
}

// Snooze, Ångra snooze och knappen som struntar i resan delar plats och form.
let toggleAction = null;
function renderToggle(toggle) {
  const button = $('snooze');
  button.hidden = !toggle;
  toggleAction = toggle?.run ?? null;
  if (!toggle) return;
  button.textContent = toggle.text;
  button.setAttribute('aria-pressed', String(toggle.on));
  button.disabled = Boolean(toggle.disabled);
  if (toggle.label) button.setAttribute('aria-label', toggle.label); else button.removeAttribute('aria-label');
  if (toggle.hint) button.title = toggle.hint; else button.removeAttribute('title');
}

function retry() {
  state.problem = null;
  render();
  if (state.position) refreshTrips(); else startLocating();
}

function fillStationSelect(select, selected) {
  const names = state.metro.stations.map((s) => s.name).sort((a, b) => a.localeCompare(b, 'sv'));
  select.replaceChildren(...names.map((name) => new Option(name, name, false, name === selected)));
}

function applyPlaces() {
  savePlaces();
  state.journeys = null;
  render();
  if (state.position) refreshTrips(); else startLocating();
}

function chooseLocation(location) {
  state.draft = { ...state.draft, ...location };
  $('address').value = '';
  $('results').replaceChildren();
  $('search-status').textContent = '';
  renderDraft();
}

function suggestionItem(place) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = place.address;
  button.addEventListener('click', () => chooseLocation(place));
  const item = document.createElement('li');
  item.append(button);
  return item;
}

let searchTimer = null;
let searchAbort = null;

async function searchAddress(query) {
  searchAbort?.abort();
  const search = new AbortController();
  searchAbort = search;
  const params = new URLSearchParams({ name_sf: query, type_sf: 'any', any_obj_filter_sf: '12' });
  try {
    const res = await fetch(`${ADDRESS_URL}?${params}`, { signal: abortAfter(8000, search) });
    if (!res.ok) throw new Error();
    const { locations } = await res.json();
    const places = addressSuggestions(locations ?? []);
    $('search-status').textContent = places.length ? '' : 'Hittar ingen sådan adress i Stockholmsområdet.';
    $('results').replaceChildren(...places.map(suggestionItem));
  } catch {
    if (searchAbort === search) $('search-status').textContent = 'Adressökningen svarar inte just nu. Försök igen.';
  }
}

function onAddressInput() {
  clearTimeout(searchTimer);
  searchAbort?.abort();
  searchAbort = null;
  const query = $('address').value.trim();
  if (query.length < 3) {
    $('results').replaceChildren();
    $('search-status').textContent = '';
    return;
  }
  searchTimer = setTimeout(() => searchAddress(query), SEARCH_DELAY_MS);
}

function useCurrentLocation() {
  const failed = () => { $('search-status').textContent = 'Hittar inte din plats. Skriv adressen i stället.'; };
  const save = (position) => chooseLocation({ address: 'Min plats', ...position });
  if (state.position) return save(state.position);
  if (!navigator.geolocation) return failed();
  $('search-status').textContent = 'Hämtar din plats …';
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => save({ lat: coords.latitude, lon: coords.longitude }),
    failed,
    { enableHighAccuracy: true, timeout: 15000 },
  );
}

function renderDraft() {
  const { draft } = state;
  $('saved-address').textContent = draft.address ?? '';
  $('saved-row').hidden = !draft.address;
  $('nav-action').disabled = !Number.isFinite(draft.lat) || !$('place-label').value.trim();
}

function placeRow(place) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = place.label;
  const details = document.createElement('small');
  details.textContent = [place.address, place.weekdaysOnly && 'Vardagar'].filter(Boolean).join(' · ');
  button.append(details);
  button.addEventListener('click', () => showPlaceForm(place));
  const item = document.createElement('li');
  item.append(button);
  return item;
}

function showList() {
  $('push-note').hidden = CAN_NOTIFY;
  state.draft = null;
  $('settings-title').textContent = 'Inställningar';
  $('nav-back').hidden = true;
  $('nav-action').textContent = 'Klar';
  $('nav-action').disabled = false;
  $('place-form').hidden = true;
  $('view-list').hidden = false;
  $('place-list').replaceChildren(...state.places.map(placeRow));
  $('settings').scrollTop = 0;
}

function showPlaceForm(place) {
  const taken = new Set(state.places.map((p) => p.label));
  const label = place?.label ?? SUGGESTED_LABELS.find((name) => !taken.has(name)) ?? '';
  state.draft = { ...place };
  $('settings-title').textContent = place ? place.label : 'Ny destination';
  $('nav-back').hidden = false;
  $('nav-action').textContent = 'Spara';
  $('view-list').hidden = true;
  $('place-form').hidden = false;
  $('delete-group').hidden = !place;
  $('place-label').value = label;
  $('address').value = '';
  $('results').replaceChildren();
  $('search-status').textContent = '';
  $('place-weekdays').checked = place?.weekdaysOnly ?? label === 'Jobbet';
  renderDraft();
  $('settings').scrollTop = 0;
}

function saveDraft() {
  const place = {
    ...state.draft,
    label: $('place-label').value.trim(),
    weekdaysOnly: $('place-weekdays').checked,
  };
  if (place.id) {
    state.places = state.places.map((p) => (p.id === place.id ? place : p));
  } else {
    place.id = crypto.randomUUID();
    state.places = [...state.places, place];
  }
  state.activeId ??= place.id;
  applyPlaces();
  showList();
}

function deleteDraft() {
  state.places = state.places.filter((p) => p.id !== state.draft.id);
  if (state.activeId === state.draft.id) state.activeId = state.places[0]?.id ?? null;
  applyPlaces();
  showList();
}

function openSettings() {
  showList();
  if (!state.places.length) showPlaceForm();
  $('settings').showModal();
  if (!state.places.length) $('address').focus();
}

// Utan plats från telefonen räknar appen resan från stationen du väljer.
function pickStartManually() {
  const station = stationByName($('start-station').value);
  if (!station) return;
  state.position = { lat: station.lat, lon: station.lon };
  state.walkedFrom = state.position;
  state.problem = null;
  render();
  refreshTrips();
}

// Äldre destinationer sparades som tunnelbanestation. Resorna behöver en plats, så stationen får vara den.
function migratePlaces() {
  let changed = false;
  state.places = state.places.map((place) => {
    if (Number.isFinite(place.lat)) return place;
    const station = stationByName(place.station);
    if (!station) return place;
    changed = true;
    return { ...place, address: place.address ?? station.name, lat: station.lat, lon: station.lon };
  });
  if (changed) savePlaces();
}

$('open-settings').addEventListener('click', openSettings);
$('nav-back').addEventListener('click', showList);
$('nav-action').addEventListener('click', () => {
  if (state.draft) saveDraft(); else $('settings').close();
});
$('add-place').addEventListener('click', () => showPlaceForm());
$('place-select').addEventListener('change', chooseFromMenu);
$('remind').addEventListener('click', toggleReminder);
$('compass').addEventListener('click', openWalkView);
$('walk-back').addEventListener('click', () => $('walk').close());
$('walk').addEventListener('close', () => { state.walkStop = null; renderArrows(); });
$('snooze').addEventListener('click', () => toggleAction?.());
$('skip-link').addEventListener('click', askSkip);
$('skip-yes').addEventListener('click', () => { $('skip-dialog').close(); skipToday(); });
$('skip-no').addEventListener('click', () => $('skip-dialog').close());
$('skip-dialog').addEventListener('click', (event) => { if (event.target === $('skip-dialog')) $('skip-dialog').close(); });
$('next-in').addEventListener('click', () => { state.missed = null; state.shown = nextTrip(); render(); });
$('tell').addEventListener('click', tell);
$('note-action').addEventListener('click', () => noteAction?.());
$('delete-place').addEventListener('click', deleteDraft);
$('place-form').addEventListener('submit', (event) => {
  event.preventDefault();
  $('results').querySelector('button')?.click();
});
$('place-label').addEventListener('input', renderDraft);
$('address').addEventListener('input', onAddressInput);
$('use-location').addEventListener('click', useCurrentLocation);
$('start-station').addEventListener('change', pickStartManually);

if (state.compassOffered) askForCompass(false); else listenToCompass();
state.metro = await (await fetch('data/metro.json')).json();
migratePlaces();
fillStationSelect($('start-station'), '');
$('start-station').prepend(new Option('Välj station', '', true, true));
render();
requestAnimationFrame(drawRing);
if (state.places.length) startLocating(); else openSettings();
setInterval(render, 1000);
setInterval(() => { if (!document.hidden) refreshTrips(); }, REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTrips(); });
