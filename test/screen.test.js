// Skärmens regler, samma som appens tester (SkipTests, ArrivalTests, MustStayTests, TellTests).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARRIVED_CAPTIONS, ARRIVED_HEADLINES, arrivalPhrase, arrivedMessage, arrivedTrip, earlierAtStop, pickTrips, screenMood, boardedHeadline, isAtStop, minutesToDeparture, ringFraction, skipKey,
  skipWords, snoozeButton, snoozeTarget, stockholmDay, stopOutcome, tellWalkWords, tellWords, tripAtStop, tripLine,
  walkLeft, words,
} from '../src/logic.js';

const sharesWord = (a, b) => [...words(a)].some((w) => words(b).has(w));
const minute = 60000;
const now = new Date('2026-11-04T09:00:00Z');
const stop = { name: 'T-Centralen', lat: 59.331, lon: 18.059 };
const north = (point, meters) => ({ lat: point.lat + meters / 111195, lon: point.lon });

// En resa som går om `leave` minuter, med `walk` minuters promenad och framme `ride` minuter efter avgången.
function trip(key, leave, { walk = 5, ride = 20, at = stop, transfers = [], mode = 2 } = {}) {
  const leaveAt = new Date(now.getTime() + leave * minute);
  const time = new Date(leaveAt.getTime() + walk * minute);
  const slackMinutes = leave;
  return {
    key, leaveAt, time, arrival: new Date(time.getTime() + ride * minute), mode, line: '17', towards: 'Åkeshov',
    stop: at, walkMinutes: walk, walkMeters: walk * 75, transfers, slackMinutes,
    status: slackMinutes < 0 ? 'missed' : slackMinutes < 2 ? 'rush' : slackMinutes < 5 ? 'hurry' : 'calm',
  };
}

const times = Array.from({ length: 480 }, (_, i) => new Date(1_800_000_000_000 + i * 180_000));

test('Snooze finns när det finns en senare avgång, med hur mycket senare du kan gå', () => {
  const trips = [trip('a', 6), trip('b', 13), trip('c', 21)];
  assert.equal(snoozeTarget(trips[0], trips).key, 'b');
  assert.deepEqual(snoozeButton({ next: trips[0], trips, atStop: false, snoozed: null, now }), { kind: 'snooze', minutes: 7 });
});

test('efter ett tryck blir Snooze Ångra snooze, som går tills avgången du hoppade över har gått', () => {
  const trips = [trip('a', 6), trip('b', 13)];
  const [skipped, after] = trips;
  assert.deepEqual(snoozeButton({ next: after, trips, atStop: false, snoozed: skipped, now }), { kind: 'undo', enabled: true });
  const later = new Date(skipped.leaveAt.getTime() + 1000);
  assert.deepEqual(snoozeButton({ next: after, trips, atStop: false, snoozed: skipped, now: later }), { kind: 'undo', enabled: false });
});

test('Snooze försvinner bara av ett skäl', () => {
  const trips = [trip('a', 6), trip('b', 13)];
  assert.deepEqual(snoozeButton({ next: trips[0], trips, atStop: true, snoozed: null, now }), { kind: 'none' }, 'vid hållplatsen');
  assert.deepEqual(snoozeButton({ next: trips[0], trips: [trips[0]], atStop: false, snoozed: null, now }), { kind: 'none' });
});

test('strunta i resan: orden ryms och säger inte samma sak två gånger', () => {
  for (const time of times) {
    for (const label of ['Jobbet', 'Hem', 'Gymmet']) {
      for (const mode of [0, 2, 5]) {
        const w = skipWords(label, time, mode);
        assert.ok(w.button.length <= 18 && w.button.endsWith('.'), w.button);
        assert.ok(w.ask.endsWith('?'), w.ask);
        assert.ok(!sharesWord(w.button, w.ask), `${w.button} / ${w.ask}`);
        assert.ok(w.done.endsWith('.') && !w.done.includes('{'), w.done);
        assert.ok(!sharesWord(w.button, w.done), `${w.button} / ${w.done}`);
        const all = `${w.button} ${w.ask} ${w.detail} ${w.done}`.toLowerCase();
        assert.ok(!all.includes('i dag') && !all.includes('i morgon'), all);
        if (label !== 'Jobbet') assert.notEqual(w.done, 'Ibland vinner soffan.');
        assert.ok(w.detail.startsWith('Vi slutar påminna dig om '));
      }
    }
  }
});

test('strunta i resan: orden följer vart du ska', () => {
  const buttons = (label) => new Set(times.map((t) => skipWords(label, t, 2).button));
  const work = buttons('Jobbet');
  const home = buttons('Hem');
  assert.ok(work.has('Sängen vinner.') && !home.has('Sängen vinner.') && !buttons('Gymmet').has('Sängen vinner.'));
  assert.ok(home.has('En öl till.') && !work.has('En öl till.'));
  assert.ok(buttons('Gymmet').has('Inte idag.'));
  assert.ok(work.has('Fuck it.') && home.has('Skit i det.'));
  assert.ok(!new Set(times.map((t) => skipWords('Hem', t, 2).ask)).has('Ledig idag?'));
  assert.equal(skipWords('Hem', times[0], 5).detail, 'Vi slutar påminna dig om bussen idag.');
});

test('strunta i det gäller till midnatt i Stockholm', () => {
  const late = new Date('2026-11-15T22:30:00Z');
  assert.equal(stockholmDay(late), '2026-11-15');
  assert.equal(stockholmDay(new Date(late.getTime() + 3600000)), '2026-11-16');
  assert.equal(skipKey('hem', late), 'hem|2026-11-15');
});

test('framme räknas generöst vid stora stationer', () => {
  assert.ok(isAtStop(north(stop, 40), stop));
  assert.ok(isAtStop(north(stop, 70), stop));
  assert.ok(!isAtStop(north(stop, 90), stop));
  assert.ok(isAtStop(north(stop, 90), stop, 95), 'osäker GPS under jord');
  assert.ok(!isAtStop(north(stop, 140), stop, 400), 'men aldrig mer än 100 m');
});

test('gångvägen krymper medan du går', () => {
  const from = north(stop, 400);
  assert.ok(Math.abs(walkLeft(from, stop, 520, from) - 520) < 1);
  assert.ok(Math.abs(walkLeft(north(stop, 200), stop, 520, from) - 260) < 1);
  assert.ok(Math.abs(walkLeft(from, stop, 0, from) - 400) < 1);
  assert.ok(Math.abs(walkLeft(from, stop, 5000, from) - 800) < 1);
});

test('vid hållplatsen låses avgången och läget är lugnt', () => {
  // Du kommer fram när du egentligen skulle ha gått: med gångvägen är resan missad.
  const late = trip('a', -1, { walk: 4 });
  const locked = tripAtStop([late, trip('b', 10)], north(stop, 30), now);
  assert.equal(locked.key, 'a');
  assert.equal(locked.status, 'calm', 'framme i tid är lugnt, även med en minut kvar');
  assert.equal(locked.walkMinutes, 0);
  assert.equal(+locked.leaveAt, +locked.time);
  assert.equal(tripAtStop([late], north(stop, 500), now), null, 'inte framme');
});

test('bor du granne med hållplatsen är du hemma, inte framme vid bussen', () => {
  const home = north(stop, 40);
  const bus = trip('a', 3, { walk: 1 });
  assert.equal(tripAtStop([bus], home, now, { place: home }), null, 'kvar inne');
  assert.equal(tripAtStop([bus], north(stop, -20), now, { place: home })?.key, 'a', 'ute vid hållplatsen');
});

test('tåget går med dig', () => {
  const locked = arrivedTrip(trip('a', 0, { walk: 3 }), now);
  const platform = north(stop, 30);
  assert.equal(stopOutcome(locked, platform, now), 'waiting');
  assert.equal(stopOutcome(locked, platform, locked.time), 'boarded', 'tåget gick medan du stod där');
  assert.equal(stopOutcome(locked, north(stop, 600), now), 'left', 'du gick därifrån');
  assert.equal(stopOutcome(locked, north(stop, 600), new Date(locked.time - 30000)), 'boarded', 'tåget gick lite tidigt');
  assert.equal(stopOutcome(locked, null, now), 'waiting');
});

test('orden vid hållplatsen och ombord', () => {
  const time = new Date(1_800_000_000_000);
  const message = arrivedMessage(minutesToDeparture(3.2), time);
  assert.equal(message.wait, '4 min', 'räknar uppåt medan du väntar');
  assert.ok(!sharesWord(message.headline, message.caption));
  assert.equal(arrivedMessage(minutesToDeparture(0.4), time).wait, 'Strax');
  for (const t of times) assert.ok(boardedHeadline(t, 'Hem').endsWith('.'));
  assert.ok(['Trevlig resa.', 'Luta dig tillbaka.', 'Bra jobbat. Trevlig resa.'].includes(boardedHeadline(time)));
});

test('raden under resan: riktningen först vid perrongen, ankomsten med platsens ord', () => {
  const t = trip('a', 6, { transfers: ['Slussen'] });
  assert.equal(tripLine(t, 'Hem', false), `Linje 17 från T-Centralen · byte Slussen · ${arrivalPhrase('Hem', t.arrival)}`);
  assert.match(tripLine(t, 'Jobbet', true), /^Linje 17 mot Åkeshov från T-Centralen · byte Slussen · på jobbet \d\d:\d\d$/);
  assert.match(arrivalPhrase('Gymmet', t.arrival), /^framme \d\d:\d\d$/);
});

test('säg till: låter som du, och med byte är tiden ungefärlig', () => {
  for (const time of times.slice(0, 60)) {
    const t = { ...trip('a', 6), time, arrival: new Date(time.getTime() + 20 * minute) };
    for (const label of ['Hem', 'Jobbet', 'Gymmet']) {
      const w = tellWords(t, label);
      assert.ok(!w.message.includes('{') && !w.message.includes('http'), w.message);
      assert.ok(!w.message.includes('T-Centralen'));
    }
    assert.match(tellWords({ ...t, transfers: ['Slussen'] }, 'Hem').message, /runt \d\d:\d\d/);
  }
  assert.equal(tellWords(trip('a', 6), 'Hem').button, 'Säg till hemma');
  assert.equal(tellWords(trip('a', 6), 'Jobbet').button, 'Säg till jobbet');
  assert.equal(tellWords(trip('a', 6), 'Gymmet').button, 'Säg till');
  assert.match(tellWalkWords({ arrival: now }, 'Hem').message, /Hemma \d\d:\d\d/);
});

test('ringen är full vid en kvart och tom utan resa', () => {
  assert.equal(ringFraction(new Date(now.getTime() + 30 * minute), 'calm', now), 1);
  assert.equal(ringFraction(new Date(now.getTime() + 7.5 * minute), 'calm', now), 0.5);
  assert.equal(ringFraction(new Date(now.getTime() - minute), 'rush', now), 0);
  assert.equal(ringFraction(new Date(now.getTime() + 10 * minute), 'missed', now), 0);
  assert.equal(ringFraction(null, 'calm', now), 0);
});

// MARK: Rätt tåg på perrongen, och känslan av att du hann (ArrivalTests.swift)

const platform = (key, departs, arrives, stopName = stop.name) => ({
  ...trip(key, departs), key, leaveAt: new Date(+now + departs * minute), time: new Date(+now + departs * minute),
  arrival: new Date(+now + arrives * minute), stop: { ...stop, name: stopName }, walkMinutes: 0, walkMeters: 0,
});

test('på perrongen räknas minuterna till första tåget som är framme lika tidigt', () => {
  const first = platform('16:02', 3, 33);
  const second = platform('16:04', 5, 33);
  assert.equal(tripAtStop([second, first], north(stop, 10), now).key, '16:02');
  assert.equal(pickTrips([second, first].map((t) => ({ ...t, status: 'calm' }))).next.key, '16:04', 'hemifrån som förut');
  assert.equal(tripAtStop([first, platform('snabb', 5, 25)], north(stop, 10), now).key, 'snabb');
  const locked = arrivedTrip(second, now);
  assert.equal(earlierAtStop(locked, [locked, first], now).key, '16:02');
  assert.equal(earlierAtStop(locked, [locked, platform('sen', 3, 40)], now), null);
  assert.equal(earlierAtStop(locked, [locked, platform('annan', 3, 33, 'Medborgarplatsen')], now), null);
});

test('framme: ringen är hel och har en egen färg, och orden hänger inte i luften', () => {
  assert.equal(screenMood('calm', true), 'rest');
  assert.equal(screenMood('calm', false), 'calm');
  assert.equal(screenMood('missed', true), 'idle');
  assert.equal(ringFraction(new Date(+now + 6 * minute), 'rest', now), 1);
  assert.equal(ringFraction(new Date(+now - 1000), 'rest', now), 0);
  for (const caption of ARRIVED_CAPTIONS) {
    assert.ok(!['till', 'på', 'för', 'med', 'mot'].includes(caption.split(' ').at(-1)), caption);
    for (const headline of ARRIVED_HEADLINES) assert.ok(!sharesWord(headline, caption), `${headline} / ${caption}`);
  }
});
