import Foundation
import Testing
@testable import NastaTagCore

private func trips(now: (Trip) -> Date) throws -> (trips: [Trip], now: Date, first: Trip) {
    let url = Bundle.module.url(forResource: "trips", withExtension: "json")!
    let all = try JSONDecoder().decode(JourneysResponse.self, from: Data(contentsOf: url)).journeys ?? []
    let first = try #require(parseJourney(all[0]))
    let at = now(first)
    return (buildTrips(all, now: at), at, first)
}

/// En punkt så här många meter norr om hållplatsen.
private func north(of stop: Stop, _ meters: Double) -> Coordinate {
    Coordinate(lat: stop.lat + meters / 111_195, lon: stop.lon)
}

@Test func framIsGenerousAtBigStations() {
    let stop = Stop(name: "T-Centralen", lat: 59.331, lon: 18.059)
    #expect(isAtStop(north(of: stop, 40), stop), "på perrongen, 40 m från hållplatsens mitt")
    #expect(isAtStop(north(of: stop, 70), stop))
    #expect(!isAtStop(north(of: stop, 90), stop))
    #expect(isAtStop(north(of: stop, 90), stop, accuracy: 95), "osäker GPS under jord")
    #expect(!isAtStop(north(of: stop, 140), stop, accuracy: 400), "men aldrig mer än 100 m")
}

@Test func walkLeftShrinksAsYouWalk() {
    let stop = Stop(name: "T-Centralen", lat: 59.331, lon: 18.059)
    let from = north(of: stop, 400)
    // SL:s gångväg från där resan hämtades är längre än fågelvägen.
    #expect(abs(walkLeft(position: from, stop: stop, walkMeters: 520, fetchedFrom: from) - 520) < 1)
    #expect(abs(walkLeft(position: north(of: stop, 200), stop: stop, walkMeters: 520, fetchedFrom: from) - 260) < 1)
    #expect(abs(walkLeft(position: north(of: stop, 40), stop: stop, walkMeters: 520, fetchedFrom: from) - 52) < 1)
    // Utan gångväg från SL, eller med en orimlig, blir det fågelvägen eller högst dubbla den.
    #expect(abs(walkLeft(position: from, stop: stop, walkMeters: 0, fetchedFrom: from) - 400) < 1)
    #expect(abs(walkLeft(position: from, stop: stop, walkMeters: 5000, fetchedFrom: from) - 800) < 1)
}

@Test func atTheStopTheTrainIsLockedAndCalm() throws {
    // Du kommer fram när du egentligen skulle ha gått: resan är missad om man räknar gångvägen.
    let (all, now, first) = try trips { $0.leaveAt.addingTimeInterval(60) }
    #expect(all.first { $0.key == first.key }?.status == .missed)
    let trip = try #require(tripAtStop(all, position: north(of: first.stop, 30), now: now))
    #expect(trip.time > now)
    #expect(trip.status == .calm, "framme i tid är lugnt, även med en minut kvar")
    #expect(trip.walkMinutes == 0 && trip.leaveAt == trip.time)
    #expect(tripAtStop(all, position: north(of: first.stop, 500), now: now) == nil, "inte framme")
}

@Test func theTrainLeavesWithYou() throws {
    let (_, now, first) = try trips { $0.time.addingTimeInterval(-3 * 60) }
    let trip = arrivedTrip(first, now: now)
    let platform = north(of: trip.stop, 30)
    #expect(stopOutcome(trip, position: platform, now: now) == .waiting)
    #expect(stopOutcome(trip, position: platform, now: trip.time) == .boarded, "tåget gick medan du stod där")
    #expect(stopOutcome(trip, position: north(of: trip.stop, 600), now: now) == .left, "du gick därifrån")
    #expect(stopOutcome(trip, position: north(of: trip.stop, 600), now: trip.time.addingTimeInterval(-30)) == .boarded,
            "tåget gick lite tidigt, med dig")
    #expect(stopOutcome(trip, position: nil, now: now) == .waiting)
}

@Test func arrivedWordsRead() {
    let time = Date(timeIntervalSince1970: 1_800_000_000)
    let message = arrivedMessage(minutes: minutesToDeparture(3.2), trainTime: time)
    #expect(message.wait == "4 min", "räknar uppåt medan du väntar")
    #expect(Voice.arrivedHeadlines.contains(message.headline))
    #expect(!Voice.sharesWord(message.headline, message.caption))
    #expect(arrivedMessage(minutes: minutesToDeparture(0.4), trainTime: time).wait == "Strax")
    for line in Voice.arrivedHeadlines {
        #expect(line.count <= 16 && line.hasSuffix("."), "ryms bredvid minuterna på låsskärmen: \(line)")
    }
    for line in Voice.boardedHeadlines {
        #expect(line.count <= 29 && line.hasSuffix("."), "\(line)")
    }
    #expect(Voice.boardedHeadlines.contains(boardedHeadline(trainTime: time)))
}

// MARK: Rätt tåg på perrongen

private func platformTrip(_ key: String, departs: Double, arrives: Double, now: Date, stop: String = "Slussen") -> Trip {
    Trip(key: key, leaveAt: now.addingTimeInterval(departs * 60), time: now.addingTimeInterval(departs * 60),
         arrival: now.addingTimeInterval(arrives * 60), mode: 2, line: "18", towards: "Farsta strand",
         stop: Stop(name: stop, lat: 59.3195, lon: 18.0719), walkMinutes: 0, walkMeters: 0, transfers: ["Hökarängen"])
}

/// Två tåg hinner samma buss efter bytet. Hemifrån väntar appen in det senare, men på perrongen
/// är det första tåget ditt, och minuterna räknas till det. (Kim på Slussen 2026-12-04: 6 min, tåget gick om 3.)
@Test func onThePlatformTheFirstTrainCounts() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let first = platformTrip("16:02", departs: 3, arrives: 33, now: now)
    let second = platformTrip("16:04", departs: 5, arrives: 33, now: now)
    let platform = Coordinate(lat: first.stop.lat, lon: first.stop.lon)
    #expect(tripAtStop([second, first], position: platform, now: now)?.key == "16:02")
    #expect(pickTrips([second, first]).next?.key == "16:04", "hemifrån gäller fortfarande den du kan gå senare till")
    // Är det senare tåget framme tidigare är det det som gäller, även på perrongen.
    let faster = platformTrip("snabb", departs: 5, arrives: 25, now: now)
    #expect(tripAtStop([first, faster], position: platform, now: now)?.key == "snabb")
}

@Test func theLockMovesToAnEarlierTrainThatIsAsFast() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let locked = arrivedTrip(platformTrip("16:04", departs: 5, arrives: 33, now: now), now: now)
    let earlier = platformTrip("16:02", departs: 3, arrives: 33, now: now)
    #expect(earlierAtStop(locked, in: [locked, earlier], now: now)?.key == "16:02")
    #expect(earlierAtStop(locked, in: [locked, platformTrip("sen", departs: 3, arrives: 40, now: now)], now: now) == nil,
            "inte ett tåg som är framme senare")
    #expect(earlierAtStop(locked, in: [locked, platformTrip("annan", departs: 3, arrives: 33, now: now, stop: "Medborgarplatsen")], now: now) == nil,
            "inte från en annan hållplats")
    #expect(earlierAtStop(locked, in: [locked, platformTrip("gått", departs: -0.5, arrives: 33, now: now)], now: now) == nil)
}

// MARK: Yes, du hann

@Test func atTheStopTheRingClosesAndRests() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    #expect(screenMood(.calm, atStop: true) == .rest)
    #expect(screenMood(.calm, atStop: false) == .calm)
    #expect(screenMood(.missed, atStop: true) == .idle)
    #expect(screenMood(nil, atStop: true) == .idle)
    // Ringen är hel medan du väntar, oavsett hur många minuter det är kvar.
    #expect(ringTarget(leaveAt: now.addingTimeInterval(6 * 60), mood: .rest, now: now) == RingTarget(fraction: 1, mood: .rest))
    #expect(ringTarget(leaveAt: now.addingTimeInterval(40 * 60), mood: .rest, now: now).fraction == 1)
    #expect(ringTarget(leaveAt: now.addingTimeInterval(-1), mood: .rest, now: now).fraction == 0)
    // Färgen är sin egen, inte grönt, gult eller rött.
    #expect(Set([Mood.idle, .calm, .hurry, .rush].map(\.accentHex)).contains(Mood.rest.accentHex) == false)
    // Andetaget går mellan 0 och 1.
    for s in stride(from: 0.0, to: 11, by: 0.5) {
        let b = breath(at: now.addingTimeInterval(s))
        #expect(b >= 0 && b <= 1)
    }
}

/// Raden under minuterna är en hel tanke. "6 min kvar till" hängde i luften ovanför tåget.
@Test func arrivedCaptionsDoNotDangle() {
    for caption in Voice.arrivedCaptions {
        let last = String(caption.split(separator: " ").last!)
        #expect(!["till", "på", "för", "med", "mot"].contains(last), "\(caption)")
        #expect(caption.count <= 16, "ryms i ringen: \(caption)")
        for headline in Voice.arrivedHeadlines {
            #expect(!Voice.sharesWord(headline, caption), "\(headline) / \(caption)")
        }
    }
}
