import SwiftUI

/// Ring A: mörk botten överallt, och läget syns i en enda färg på ringen, rubriken och knappen.
/// Grönt gott om tid, gult skorna på, rött spring, grått när inget tåg finns.
/// Framme vid hållplatsen är ringen hel och himmelsblå: du hann, och nu är det bara att andas.
public enum Mood: Hashable, Sendable {
    case idle, calm, hurry, rush, rest

    public init(_ status: Status?) {
        switch status {
        case .calm: self = .calm
        case .hurry: self = .hurry
        case .rush: self = .rush
        case .missed, nil: self = .idle
        }
    }

    /// Lägets färg som hex, för kartan.
    public var accentHex: String {
        switch self {
        case .idle: "#6B7079"
        case .calm: "#3DDC97"
        case .hurry: "#FFC24B"
        case .rush: "#FF5A5F"
        case .rest: "#8EC5FF"
        }
    }

    public var accent: Color { Color(hex: accentHex) }
    public var background: Color { Color(hex: "#0E0F12") }
    public var ink: Color { Color(hex: "#EDEEF0") }
    public var muted: Color { Color(hex: "#9AA0A8") }
    /// Ringens spår och tunna kanter.
    public var track: Color { Color(hex: "#23262D") }
    public var line: Color { Color(hex: "#3A3E46") }
    /// Kort som ligger på botten, som raden till kartan.
    public var card: Color { Color(hex: "#16181D") }
}

public extension Color {
    init(hex: String) {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0
        self.init(red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255,
                  blue: Double(value & 0xff) / 255)
    }
}

/// Ringen fylls efter hur lång tid som är kvar, en kvart är full ring.
public let ringFullMinutes = 15.0

/// Läget på huvudskärmen. Står du vid hållplatsen och tåget inte har gått är det `.rest`.
public func screenMood(_ status: Status?, atStop: Bool) -> Mood {
    atStop && status == .calm ? .rest : Mood(status)
}

/// Ringen andas när du väntar: ett lugnt andetag på drygt fem sekunder, 0 till 1.
public let breathSeconds = 5.5
public func breath(at date: Date) -> Double {
    (1 - cos(date.timeIntervalSinceReferenceDate / breathSeconds * 2 * .pi)) / 2
}

/// Det ringen ska visa i ett visst ögonblick. Hur full den är räknas om varje bildruta,
/// men färgen tar den från läget, samma läge som rubriken och knappen.
/// Ringen har ingen egen klocka för färgen, så den kan aldrig ligga före eller efter dem.
public struct RingTarget: Equatable, Sendable {
    public var fraction: Double
    public var mood: Mood
}

public func ringTarget(leaveAt: Date?, mood: Mood, now: Date) -> RingTarget {
    guard let leaveAt, mood != .idle else { return RingTarget(fraction: 0, mood: .idle) }
    // Framme: ringen sluter sig. Minuterna i mitten räknar ner, ringen säger att du klarade det.
    if mood == .rest { return RingTarget(fraction: leaveAt > now ? 1 : 0, mood: .rest) }
    let slack = leaveAt.timeIntervalSince(now) / 60
    return RingTarget(fraction: min(1, max(0, slack / ringFullMinutes)), mood: mood)
}
