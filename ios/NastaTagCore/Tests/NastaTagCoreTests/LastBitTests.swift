import Foundation
import Testing
@testable import NastaTagCore

// Sista biten: ingen resa föreslås när du kommer fram lika snabbt till fots. Se ios/MUST_STAY.md.

private let now = Date(timeIntervalSince1970: 1_794_931_200)
private let home = Coordinate(lat: 59.3086, lon: 18.0758)
private func north(_ meters: Double) -> Coordinate { Coordinate(lat: home.lat + meters / 111_195, lon: home.lon) }

private func bus(arrivingIn minutes: Double) -> Trip {
    Trip(key: "b", leaveAt: now, time: now.addingTimeInterval(60), arrival: now.addingTimeInterval(minutes * 60), mode: 5,
         line: "3", towards: "Södersjukhuset", stop: Stop(name: "Skanstull", lat: 59.31, lon: 18.07),
         walkMinutes: 1, walkMeters: 60, transfers: [])
}

/// Vid din station, tio minuter hem: bussen en hållplats vinner inget.
@Test func atYourStationYouWalk() throws {
    let bit = try #require(lastBit(from: north(580), to: home, best: bus(arrivingIn: 9), now: now))
    #expect(bit.minutes == 10)
    #expect(lastBitMessage(bit, label: "Hem").line == "10 min promenad, hemma \(stockholmClock(bit.arrival)).")
}

@Test func aRideThatWinsIsStillShown() {
    #expect(lastBit(from: north(1500), to: home, best: bus(arrivingIn: 10), now: now) == nil, "26 min till fots mot 10 med bussen")
    #expect(lastBit(from: north(900), to: home, best: bus(arrivingIn: 11), now: now) == nil, "16 min mot 11")
}

@Test func farAwayIsNeverAWalk() {
    #expect(lastBit(from: north(5000), to: home, best: nil, now: now) == nil)
    #expect(lastBit(from: north(5000), to: home, best: bus(arrivingIn: 90), now: now) == nil)
}

@Test func withNoTripsAShortWalkStillWins() {
    #expect(lastBit(from: north(300), to: home, best: nil, now: now) != nil)
}

@Test func lastBitWordsAreWhole() {
    for minutes in 0..<120 {
        let bit = LastBit(minutes: 7, arrival: now.addingTimeInterval(Double(minutes) * 60))
        for label in ["Hem", "Jobbet", "Gymmet"] {
            let message = lastBitMessage(bit, label: label)
            #expect(Voice.lastBitHeadlines.contains(message.headline))
            let tell = tellWords(bit, label: label)
            #expect(tell.message.contains(stockholmClock(bit.arrival)) && !tell.message.contains("{"))
        }
    }
}
