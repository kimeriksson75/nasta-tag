import Foundation

// Sista biten. Kommer du fram lika snabbt till fots som med något fordon slutar appen föreslå resor
// och säger åt dig att gå. Det är skärmen när du har klivit av vid din station, och den när du redan
// är nära: en buss en hållplats som vinner en minut är ingen hjälp. Webben har samma regel i logic.js.

/// Gång räknas så här mycket längre än fågelvägen, och i den här takten.
public let walkDetour = 1.3
public let walkMetersPerMinute = 75.0
/// Sparar fordonet mindre än så här går du hellre.
public let walkWinsMinutes = 3.0
/// Längre promenader än så föreslås aldrig i stället för en resa.
public let walkMostMinutes = 25.0

public struct LastBit: Equatable, Sendable {
    public var minutes: Int
    public var arrival: Date
}

/// Promenaden kvar, om den är minst lika bra som den bästa resan. Nil när en resa vinner.
/// Utan resor att jämföra med räcker det att promenaden är kort.
public func lastBit(from position: Coordinate, to place: Coordinate, best: Trip?, now: Date) -> LastBit? {
    let walk = distanceMeters(position, place) * walkDetour / walkMetersPerMinute
    guard walk <= walkMostMinutes else { return nil }
    let arrival = now.addingTimeInterval(walk * 60)
    if let best, best.arrival.addingTimeInterval(walkWinsMinutes * 60) < arrival { return nil }
    return LastBit(minutes: max(1, Int(walk.rounded())), arrival: arrival)
}

extension Voice {
    public static let lastBitHeadlines = ["Bara promenaden kvar.", "Sista biten till fots.", "Härifrån går du.", "Benen tar det härifrån."]
}

/// Orden på skärmen: rubriken, och raden under med hur långt och när du är framme.
public func lastBitMessage(_ bit: LastBit, label: String?) -> (headline: String, line: String) {
    let headline = Voice.pick(Voice.lastBitHeadlines, seed: bit.arrival.addingTimeInterval(-Double(bit.minutes) * 60), salt: 40)
    return (headline, "\(bit.minutes) min promenad, \(arrivalPhrase(label, arrival: bit.arrival)).")
}

extension Voice {
    public static let tellWalkHome = ["Promenerar hem nu. Hemma {t}.", "Sista biten nu. Hemma {t}, sätt på något gott.",
                                      "Snart där. Hemma {t}."]
    public static let tellWalkWork = ["Går sista biten. Inne {t}.", "Snart där. Inne {t}, håll en stol varm."]
    public static let tellWalkOther = ["Sista biten till fots. Framme {t}.", "Snart där. Framme {t}."]
}

/// Säg till från sista biten.
public func tellWords(_ bit: LastBit, label: String) -> TellWords {
    let (button, list) = switch label {
    case "Hem": ("Säg till hemma", Voice.tellWalkHome)
    case "Jobbet": ("Säg till jobbet", Voice.tellWalkWork)
    default: ("Säg till", Voice.tellWalkOther)
    }
    let message = Voice.pick(list, seed: bit.arrival, salt: 41).replacingOccurrences(of: "{t}", with: stockholmClock(bit.arrival))
    return TellWords(button: button, message: message)
}
