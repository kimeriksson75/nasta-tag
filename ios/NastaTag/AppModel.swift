import ActivityKit
import CoreLocation
import MapKit
import NastaTagCore
import Observation
import SwiftUI
import WidgetKit

/// Appens tillstånd: var du är, vart du ska och resorna dit med alla trafikslag från SL:s reseplanerare.
@MainActor
@Observable
final class AppModel: NSObject, CLLocationManagerDelegate {
    let metro = Metro.stockholm

    var places: [Place] { didSet { save() } }
    var activeId: String? { didSet { save() } }
    private var chosenId: String?

    var position: Coordinate?
    /// Hur osäker positionen är, i meter.
    private var accuracy: Double = 0
    var heading: Double?
    /// Platsen du står vid, om du är nära någon.
    private(set) var hereId: String?
    private var journeys: [Journey]? { didSet { journeysVersion += 1 } }
    @ObservationIgnored private var journeysVersion = 0
    /// Resor som börjar vid den följda avgången, ifall den har fallit ur de vanliga resultaten.
    private var followedJourneys: [Journey] = []
    var problem: String?
    var locationDenied = false
    var now = Date()
    var fetchedAt: Date?
    private(set) var following: Activity<TripAttributes>?
    private var followedStatus: Status?
    /// Den följda resans notiser.
    private let notifier = FollowNotifier()

    private let manager = CLLocationManager()
    private var backgroundSession: CLBackgroundActivitySession?
    private var ticker: Timer?
    private var fetching = false
    /// Varifrån och vart de senaste resorna hämtades.
    private var fetchedFrom: Coordinate?
    private var fetchedFor: String?

    private static let placesKey = "places"
    private static let activeKey = "activeId"
    private static let refreshSeconds: TimeInterval = 30
    private static let retrySeconds: TimeInterval = 10
    private static let movedMeters = 40.0 // gå så här långt innan resorna räknas om

    override init() {
        let saved = UserDefaults.standard.data(forKey: Self.placesKey)
        let decoded = saved.flatMap { try? JSONDecoder().decode([Place].self, from: $0) } ?? []
        places = migratePlaces(decoded, metro: Metro.stockholm)
        activeId = UserDefaults.standard.string(forKey: Self.activeKey)
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = 10
        manager.headingFilter = 2
        TripActions.snooze = { [weak self] in self?.toggleSnoozeFollowed() }
        TripActions.stopFollowing = { [weak self] in self?.unfollow() }
        TripActions.askSkip = { [weak self] in self?.askSkipFollowed() }
        TripActions.answerSkip = { [weak self] skip in self?.answerSkipFollowed(skip) }
    }

    /// Det widgeten senast fick. Appens egna platser ligger kvar där de alltid har legat; widgeten får en kopia.
    @ObservationIgnored private var shared: SharedState?

    private func shareWithWidget() {
        let state = SharedState(places: places, activeId: activeId, chosenId: chosenId,
                                skippedDay: skippedDay, snoozedLeaveAt: snoozed?.leaveAt)
        guard state != shared else { return }
        shared = state
        state.save()
        WidgetCenter.shared.reloadAllTimelines()
    }

    /// När appen läggs undan har den just haft färska tider, så widgeten hämtar också.
    func refreshWidget() {
        shared = nil
        shareWithWidget()
    }

    private func save() {
        UserDefaults.standard.set(try? JSONEncoder().encode(places), forKey: Self.placesKey)
        UserDefaults.standard.set(activeId, forKey: Self.activeKey)
    }

    func begin() {
        manager.requestWhenInUseAuthorization()
        manager.startUpdatingLocation()
        if CLLocationManager.headingAvailable() { manager.startUpdatingHeading() }
        following = Activity<TripAttributes>.activities.first { $0.activityState == .active }
        if let following {
            followedStatus = following.content.state.status
            resumeBackground()
        } else {
            notifier.clear()
        }
        Task { await notifier.checkPermission() }
        ticker?.invalidate()
        ticker = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        tick()
    }

    /// Efter en ändring i inställningarna eller när appen kommer fram igen.
    func refreshSoon() {
        fetchedAt = nil
        Task { await notifier.checkPermission() }
        tick()
    }

    /// Ticket går var femte sekund. När tiden att gå tar slut, eller den missade skärmen ska gå vidare,
    /// kommer ett extra tick på sekunden, så att skärmen byts när ringen är tom och inte upp till fem sekunder senare.
    private var edge: Timer?

    private func scheduleEdge() {
        edge?.invalidate()
        let at = [next?.leaveAt, missed?.until, boarded?.until].compactMap { $0 }.filter { $0 > now }.min()
        guard let at, at.timeIntervalSince(now) < 6 else { return }
        edge = Timer.scheduledTimer(withTimeInterval: at.timeIntervalSince(Date()) + 0.05, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    private func tick() {
        now = Date()
        chooseDestination()
        forgetOldSnoozes()
        noticeArrival()
        noticeMissed()
        noteWalk()
        // Går du sista biten finns ingen resa att följa, och då inga notiser heller.
        if following != nil, lastBit != nil { unfollow() }
        shareWithWidget()
        if needsWeather { Task { await refreshWeather() } }
        if needsRefresh { Task { await refreshTrips() } } else { updateFollowing() }
        scheduleEdge()
    }

    private var needsRefresh: Bool {
        guard let position, let destination else { return false }
        guard let fetchedAt, let fetchedFrom, fetchedFor == destination.id else { return true }
        if distanceMeters(fetchedFrom, position) >= Self.movedMeters { return true }
        // Har alla resor gått behövs nya direkt, inte om en halv minut.
        let wait = next == nil && journeys != nil ? Self.retrySeconds : Self.refreshSeconds
        return now.timeIntervalSince(fetchedAt) >= wait
    }

    // MARK: Plats

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last, location.horizontalAccuracy >= 0, location.horizontalAccuracy < 100 else { return }
        let coordinate = Coordinate(lat: location.coordinate.latitude, lon: location.coordinate.longitude)
        let accuracy = location.horizontalAccuracy
        Task { @MainActor in self.onPosition(coordinate, accuracy: accuracy) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        guard newHeading.headingAccuracy >= 0 else { return }
        let heading = newHeading.trueHeading >= 0 ? newHeading.trueHeading : newHeading.magneticHeading
        Task { @MainActor in self.heading = heading }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in self.locationDenied = status == .denied || status == .restricted }
    }

    private func onPosition(_ coordinate: Coordinate, accuracy: Double) {
        let first = position == nil
        position = coordinate
        self.accuracy = accuracy
        if first { tick() }
    }

    // MARK: Destination

    var destination: Place? { places.first { $0.id == activeId } ?? places.first }

    /// Hem ger Jobbet och tvärtom när du är framme. Ett eget val gäller tills du är framme.
    private func chooseDestination() {
        hereId = position.flatMap { placeAt(places, position: $0) }
        guard let next = nextDestination(places, activeId: activeId, hereId: hereId, now: now, chosenId: chosenId) else { return }
        if next.id != activeId { activeId = next.id; snoozed = nil; missed = nil; shown = nil; atStop = nil; boarded = nil }
        if let chosenId, chosenId == hereId { self.chosenId = nil }
    }

    func choose(_ place: Place) {
        snoozed = nil
        missed = nil
        shown = nil
        atStop = nil
        boarded = nil
        chosenId = place.id
        activeId = place.id
        refreshSoon()
    }

    /// Platser du kan välja: alla utom den du står vid.
    var destinations: [Place] { places.filter { $0.id != hereId } }

    // MARK: Resor

    /// Resorna byggs en gång per hämtning och tick, inte varje gång skärmen frågar efter dem.
    @ObservationIgnored private var tripsCache: (version: Int, now: Date, factor: Double, trips: [Trip])?
    private var trips: [Trip] {
        let journeys = journeys, now = now, factor = walkFactor
        if let cache = tripsCache, cache.version == journeysVersion, cache.now == now, cache.factor == factor { return cache.trips }
        let trips = buildTrips(journeys ?? [], now: now, walkFactor: factor)
        tripsCache = (journeysVersion, now, factor, trips)
        return trips
    }
    private var picked: (next: Trip?, later: [Trip]) {
        pickTrips(trips.filter { trip in snoozed.map { trip.leaveAt > $0.leaveAt } ?? true })
    }

    // MARK: Snooze

    /// Avgången du har snoozat. Bara en åt gången: Snooze-knappen slår av och på.
    private(set) var snoozed: Trip?
    /// Avgången du snoozade till. Snoozen står kvar så länge den är din, även när den du hoppade över har gått.
    private var snoozedTo: String?

    /// Ångra går bara så länge du hinner med avgången du hoppade över.
    var canUndoSnooze: Bool { snoozed.map { $0.leaveAt > now } ?? false }

    /// Resan du får om du snoozar: den bästa av dem som går senare än den du har nu.
    var snoozeTarget: Trip? { atStop == nil ? next.flatMap(target(after:)) : nil }

    private func target(after trip: Trip) -> Trip? { NastaTagCore.snoozeTarget(after: trip, in: trips) }

    /// Knappen under resan, bestämd i NastaTagCore så att testerna vaktar när den syns.
    var snoozeButton: SnoozeButton {
        guard let next else { return .none }
        return NastaTagCore.snoozeButton(next: next, trips: trips, atStop: atStop != nil, snoozed: snoozed, now: now)
    }

    private func snoozeMinutes(for trip: Trip) -> Int? {
        guard case .snooze(let minutes) = NastaTagCore.snoozeButton(next: trip, trips: trips, atStop: atStop != nil, snoozed: nil, now: now)
        else { return nil }
        return minutes
    }

    /// Snoozar avgången du har nu, eller ångrar snoozen om du redan har en.
    func toggleSnooze() {
        if snoozed != nil {
            guard canUndoSnooze else { return }
            snoozed = nil
        } else {
            guard let next, snoozeTarget != nil else { return }
            snoozed = next
            snoozedTo = self.next?.key
        }
        retargetFollowing()
    }

    /// Från låsskärmen gäller knappen resan som syns där, även om appen hunnit välja en annan.
    func toggleSnoozeFollowed() {
        if snoozed != nil { return toggleSnooze() }
        let followed = following?.content.state.key
        guard atStop == nil, let trip = trips.first(where: { $0.key == followed }) ?? next, target(after: trip) != nil else { return }
        snoozed = trip
        snoozedTo = next?.key
        retargetFollowing()
    }

    // MARK: Missad

    /// Hur länge appen visar att du missade innan den går vidare till nästa avgång.
    static let missedSeconds: TimeInterval = 15
    /// Avgången du nyss missade, och när appen går vidare av sig själv.
    private(set) var missed: (trip: Trip, until: Date)?
    /// Avgången som visades vid förra ticket, så att appen märker när den blir missad.
    /// Hela resan sparas, ifall SL redan har tagit bort den ur svaren.
    private var shown: Trip?

    /// När tiden att gå tar slut visas avgången som missad en stund, med frågan om du bryr dig,
    /// i stället för att appen hoppar direkt till nästa.
    private func noticeMissed() {
        if let missed, now >= missed.until || missed.trip.time < now.addingTimeInterval(-60) { self.missed = nil }
        if missed == nil, atStop == nil, boarded == nil, let shown, next?.key != shown.key, shown.leaveAt <= now, !isSkipped {
            var trip = trips.first { $0.key == shown.key } ?? shown
            trip.slackMinutes = trip.leaveAt.timeIntervalSince(now) / 60
            trip.status = .missed
            missed = (trip, now.addingTimeInterval(Self.missedSeconds))
        }
        shown = missed == nil ? next : nil
    }

    // MARK: Framme

    /// Avgången du står och väntar på vid hållplatsen. Låst, så att appen inte räknar om resan
    /// från perrongen och byter till ett annat tåg.
    private(set) var atStop: Trip?
    /// Avgången som gick med dig, och till när appen önskar trevlig resa.
    private(set) var boarded: (trip: Trip, until: Date)?

    private func noticeArrival() {
        // Trevlig resa står kvar tills du har klivit av och har promenaden kvar, även om tåget är sent.
        // Tiden räknas från när du beräknas kliva av, så att ett tåg som passerar nära inte räknas.
        if let boarded, now >= boarded.until
            || walkWins.map({ now >= boarded.trip.arrival.addingTimeInterval(-Double($0.minutes + 3) * 60) }) == true {
            self.boarded = nil
        }
        if let locked = atStop {
            // Samma avgång med SL:s senaste tid, om den finns kvar i svaren.
            var current = trips.first { $0.key == locked.key } ?? locked
            // Kommer ett tåg före det låsta som är framme lika tidigt byter låset till det.
            if let earlier = earlierAtStop(current, in: trips, now: now) {
                current = trips.first { $0.key == earlier.key } ?? current
            }
            atStop = current
            switch stopOutcome(current, position: position, now: now) {
            case .waiting: return
            case .left: atStop = nil
            case .boarded: return board(current)
            }
        }
        guard boarded == nil, !isSkipped, let position else { return }
        let candidates = trips.filter { trip in snoozed.map { trip.time > $0.time } ?? true }
        let here = places.first { $0.id == hereId }?.coordinate
        guard let trip = tripAtStop(candidates, position: position, accuracy: accuracy, now: now, place: here) else { return }
        atStop = trips.first { $0.key == trip.key } ?? trip
        missed = nil
        shown = nil
    }

    /// Tåget gick medan du stod vid hållplatsen: du åkte med. Ingen Missad, utan trevlig resa.
    private func board(_ trip: Trip) {
        atStop = nil
        missed = nil
        snoozed = nil
        shown = nil
        boarded = (trip, max(trip.arrival, now).addingTimeInterval(Self.boardedSlackSeconds))
        guard let activity = following else { return }
        var last = state(for: arrivedTrip(trip, now: now))
        last.arrived = false
        last.boarded = true
        last.stage = .onboard
        last.arrival = trip.arrival
        last.status = .calm
        // Kortet ligger kvar hela resan och försvinner när du är framme. iOS fyller förloppet själv,
        // så appen behöver inte vara vaken under tiden.
        stopFollowing()
        let gone = max(trip.arrival, Date().addingTimeInterval(5 * 60)).addingTimeInterval(60)
        Task { await activity.end(.init(state: last, staleDate: nil), dismissalPolicy: .after(gone)) }
    }

    /// Så länge efter beräknad ankomst Trevlig resa står kvar om appen inte märker att du klev av.
    static let boardedSlackSeconds: TimeInterval = 30 * 60

    /// Tillbaka till avgångarna direkt.
    func dismissBoarded() {
        boarded = nil
        shown = nil
    }

    /// Gå vidare till nästa avgång direkt.
    func dismissMissed() {
        missed = nil
        shown = next
    }

    // MARK: Strunta i resan

    private static let skipKey = "skippedDay"
    /// Destinationen och dagen du har struntat i, "jobb|2026-11-15". Gäller till midnatt.
    private var skippedDay = UserDefaults.standard.string(forKey: "skippedDay")
    /// Orden efteråt, valda när du tryckte så att de står still.
    private(set) var skipDone: String?

    private var dayKey: String? { destination.map { NastaTagCore.skipKey(placeId: $0.id, now: now) } }

    /// Du har struntat i resan dit idag.
    var isSkipped: Bool { dayKey != nil && skippedDay == dayKey }

    var skipWords: SkipWords? {
        guard let trip = missed?.trip ?? next, let destination else { return nil }
        return NastaTagCore.skipWords(label: destination.label, trainTime: trip.time, mode: trip.mode)
    }

    /// Slutar påminna om resan dit idag: notiserna slutar, och låsskärmen säger det en stund innan den försvinner.
    func skipToday() {
        // Samma ord som låsskärmen visar, som gäller den följda avgången.
        if let followed = following?.content.state, let destination {
            skipDone = NastaTagCore.skipWords(label: destination.label, trainTime: followed.trainTime, mode: followed.mode).done
        } else {
            skipDone = skipWords?.done ?? "Okej. Vi hörs imorgon."
        }
        skippedDay = dayKey
        UserDefaults.standard.set(skippedDay, forKey: Self.skipKey)
        snoozed = nil
        missed = nil
        askingSkip = false
        notifier.clear()
        guard let activity = following else { return }
        var last = activity.content.state
        last.skipped = true
        last.askingSkip = false
        stopFollowing()
        Task { await activity.end(.init(state: last, staleDate: nil), dismissalPolicy: .after(.now.addingTimeInterval(30))) }
    }

    /// Låsskärmen frågar innan den struntar i resan.
    private(set) var askingSkip = false

    func askSkipFollowed() {
        askingSkip = true
        pushFollowed()
    }

    func answerSkipFollowed(_ skip: Bool) {
        if skip { return skipToday() }
        askingSkip = false
        pushFollowed()
    }

    /// Visar ändringen på låsskärmen direkt, utan att vänta på nästa tick.
    private func pushFollowed() {
        guard let activity = following else { return }
        let followed = activity.content.state
        guard let trip = trips.first(where: { $0.key == followed.key }) ?? next else { return }
        Task { await activity.update(.init(state: state(for: trip), staleDate: trip.time)) }
    }

    /// Ångrar: avgångarna visas igen och Snooze börjar om.
    func unskip() {
        skippedDay = nil
        UserDefaults.standard.removeObject(forKey: Self.skipKey)
    }

    /// En snooze glöms först när avgången du snoozade till inte är din längre. Glömdes den när
    /// avgången du hoppade över gick, bytte knappen av sig själv från Ångra snooze till Snooze.
    private func forgetOldSnoozes() {
        if let snoozed, snoozed.time < now, next?.key != snoozedTo { self.snoozed = nil }
    }

    /// Följer du en resa på låsskärmen följer låsskärmen med till den nya.
    private func retargetFollowing() {
        guard let activity = following, let next else { return }
        followedStatus = next.status
        followedJourneys = []
        planAlerts(next)
        Task { await activity.update(.init(state: state(for: next), staleDate: next.time)) }
    }

    // MARK: Notiser

    private var followSpot: FollowSpot {
        if atStop != nil { return .atStop }
        if let walkStage, walkStage != .there { return .walking }
        return .stillHere(atPlace: hereId != nil)
    }

    private func planAlerts(_ trip: Trip) {
        guard let label = following?.attributes.label else { return }
        let weather = weather(for: trip)
        notifier.plan(trip, spot: followSpot, now: now) {
            followAlertWords($0, trainTime: trip.time, mode: trip.mode, label: label, weather: weather)
        }
    }

    /// Notisen när avgången har ändrats så att du inte hinner, eller nil. Utan tillåtna notiser larmar kortet.
    private func changeAlert(_ trip: Trip?, followed: TripAttributes.ContentState, label: String) -> AlertConfiguration? {
        let lost = trip == nil ? followChange((journeys ?? []) + followedJourneys, key: followed.key) : nil
        guard let change = notifier.change(key: followed.key, trip: trip, lost: lost, spot: followSpot, now: now) else { return nil }
        let words = followChangeWords(change, trainTime: trip?.time ?? followed.trainTime, mode: followed.mode, label: label,
                                      next: next?.key == followed.key ? nil : next)
        if notifier.allowed {
            notifier.tellChange(words)
            return nil
        }
        return AlertConfiguration(title: "\(words.title)", body: "\(words.body)", sound: .default)
    }

    /// Vid hållplatsen den låsta avgången, räknad till när den går. Annars den bästa resan.
    var next: Trip? {
        if let atStop { return arrivedTrip(atStop, now: now) }
        return picked.next
    }
    var later: [Trip] { Array(picked.later.prefix(3)).sorted { $0.time < $1.time } }

    /// Sista biten: du kommer fram lika snabbt till fots, så appen föreslår inga resor. Inte vid
    /// hållplatsen, på tåget eller vid platsen du ska till, där gäller de egna skärmarna.
    var lastBit: LastBit? { boarded == nil ? walkWins : nil }

    private var walkWins: LastBit? {
        guard atStop == nil, !isSkipped, let position, let destination, let place = destination.coordinate,
              destination.id != hereId else { return nil }
        return NastaTagCore.lastBit(from: position, to: place, best: pickTrips(trips).next, now: now)
    }

    /// Det som står i stället för resan när något saknas.
    var blocker: String? {
        if places.isEmpty { return "Lägg till ditt hem för att komma igång." }
        if locationDenied { return "Appen behöver din plats för att hitta vägen." }
        guard position != nil else { return "Letar efter var du är …" }
        guard let destination else { return nil }
        if destination.id == hereId { return "Du är redan vid \(destination.label)." }
        if let problem { return problem }
        guard journeys != nil, fetchedFor == destination.id else { return "Hämtar avgångar …" }
        return next == nil ? "Inga avgångar du hinner med just nu." : nil
    }

    private func refreshTrips() async {
        guard let position, let destination, let target = destination.coordinate, !fetching else { return }
        fetching = true
        defer { fetching = false }
        do {
            let fresh = try await fetchUpcomingJourneys(from: position, to: target, now: Date())
            guard self.destination?.id == destination.id else { return }
            if fetchedFor != destination.id { walkRoute = nil }
            journeys = fresh
            fetchedFrom = position
            fetchedFor = destination.id
            fetchedAt = Date()
            problem = nil
            await refreshFollowed(from: position, to: target, fresh: fresh)
        } catch {
            problem = "Får inget svar från SL just nu."
            fetchedAt = Date().addingTimeInterval(-Self.refreshSeconds + Self.retrySeconds) // försök igen om en stund
            fetchedFrom = position
            fetchedFor = destination.id
        }
        // Samma ordning som ticket: en avgång som just gick ut blir missad innan nästa visas.
        now = Date()
        noticeArrival()
        noticeMissed()
        updateFollowing()
    }

    /// Den följda avgången kan falla ur reseplanerarens tre bästa. Då frågar vi från strax före den.
    private func refreshFollowed(from position: Coordinate, to target: Coordinate, fresh: [Journey]) async {
        guard let followed = following?.content.state else { return followedJourneys = [] }
        if buildTrips(fresh, now: now).contains(where: { $0.key == followed.key }) { return followedJourneys = [] }
        followedJourneys = (try? await fetchJourneys(from: position, to: target,
                                                     departAt: followed.trainTime.addingTimeInterval(-2 * 60))) ?? []
    }

    // MARK: Vädret

    /// SMHI:s prognos för där du är. Hämtas var trettionde minut, eller när du har rest en bit.
    private var weatherHours: [WeatherHour] = []
    private var weatherFetchedAt: Date?
    private var weatherFrom: Coordinate?
    private var fetchingWeather = false
    private static let weatherSeconds: TimeInterval = 30 * 60
    private static let weatherMovedMeters = 3000.0

    private var needsWeather: Bool {
        guard let position, !fetchingWeather else { return false }
        guard let weatherFetchedAt, let weatherFrom else { return true }
        return now.timeIntervalSince(weatherFetchedAt) >= Self.weatherSeconds
            || distanceMeters(weatherFrom, position) >= Self.weatherMovedMeters
    }

    private func refreshWeather() async {
        guard let position, !fetchingWeather else { return }
        fetchingWeather = true
        defer { fetchingWeather = false }
        // Svarar inte SMHI blir det inget väder, och ett nytt försök om en halvtimme. Resorna bryr sig inte.
        weatherFetchedAt = Date()
        weatherFrom = position
        guard let (data, _) = try? await URLSession.shared.data(from: smhiURL(position)),
              let hours = try? parseSMHI(data) else { return }
        weatherHours = hours
    }

    /// Vädret när du ska gå till avgången, om det är värt att nämna.
    func weather(for trip: Trip) -> Weather? {
        #if DEBUG
        // För att prova: starta med -fakeWeather rain (eller ice, snow …).
        if let fake = UserDefaults.standard.string(forKey: "fakeWeather") { return Weather(rawValue: fake) }
        #endif
        guard let position else { return nil }
        return NastaTagCore.weather(at: trip.leaveAt, hours: weatherHours, at: position)
    }

    /// Är det halt nu räknas gångtiden lite längre.
    private var walkFactor: Double {
        guard let position else { return 1 }
        return NastaTagCore.weather(at: now, hours: weatherHours, at: position) == .ice ? iceWalkFactor : 1
    }

    /// Orden för en avgång, med vädret.
    func message(for trip: Trip) -> DepartureMessage {
        if trip.key == atStop?.key { return arrivedMessage(minutes: minutesToDeparture(trip.slackMinutes), trainTime: trip.time) }
        return departureMessage(trip, weather: weather(for: trip), label: destination?.label)
    }

    // MARK: Gången till hållplatsen

    /// Hållplatsen där nästa resa börjar.
    var stop: Stop? { next?.stop }

    /// Gångvägen som är kvar, räknad om för varje ny position. Nil när du är framme.
    var stopDistance: Double? {
        guard let next, let position, atStop == nil, !isAtStop(position, next.stop, accuracy: accuracy) else { return nil }
        return walkLeft(position: position, stop: next.stop, walkMeters: next.walkMeters, fetchedFrom: fetchedFrom)
    }

    /// Hur långt det var till hållplatsen när du började gå mot den, så att kartan kan heja efter
    /// hur långt du har kommit. Går du åt andra hållet börjar det om därifrån.
    private var walkStart: (stop: Stop, meters: Double)?

    private func noteWalk() {
        guard let stop, let left = stopDistance else { return }
        if walkStart?.stop != stop || left > walkStart!.meters { walkStart = (stop, left) }
    }

    /// Var på vägen du är, eller nil innan du har kommit i gång.
    var walkStage: WalkStage? {
        guard let stop, position != nil, let walkStart, walkStart.stop == stop else { return nil }
        return NastaTagCore.walkStage(startMeters: walkStart.meters, leftMeters: stopDistance)
    }

    /// Hur pilen ska vridas för att peka mot hållplatsen, eller nil utan kompass.
    var arrowAngle: Double? {
        guard let stop, let position, let heading else { return nil }
        return bearingDegrees(position, stop.coordinate) - heading
    }

    /// Gångvägen till hållplatsen för kartan i appen. Hämtas om när du har gått en bit.
    var walkRoute: MKRoute?
    private var walkRouteFrom: Coordinate?
    private var walkRouteTo: Stop?

    func loadWalkRoute() async {
        guard let stop, let position else { return }
        if walkRouteTo == stop, let walkRouteFrom, distanceMeters(walkRouteFrom, position) < Self.movedMeters { return }
        if walkRouteTo != stop { walkRoute = nil }
        walkRouteFrom = position
        walkRouteTo = stop
        let request = MKDirections.Request()
        request.source = MKMapItem(placemark: MKPlacemark(coordinate: .init(latitude: position.lat, longitude: position.lon)))
        request.destination = MKMapItem(placemark: MKPlacemark(coordinate: .init(latitude: stop.lat, longitude: stop.lon)))
        request.transportType = .walking
        guard let route = try? await MKDirections(request: request).calculate().routes.first,
              self.stop == walkRouteTo else { return }
        walkRoute = route
    }

    // MARK: Live Activity

    var canFollow: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    private func state(for trip: Trip) -> TripAttributes.ContentState {
        var state = TripAttributes.ContentState(status: trip.status, leaveBy: trip.leaveAt, trainTime: trip.time,
                                    line: trip.lineText, towards: trip.towards, station: trip.stop.name,
                                    key: trip.key, mode: trip.mode,
                                    minutes: trip.key == atStop?.key ? minutesToDeparture(trip.slackMinutes) : minutesToLeave(trip.slackMinutes),
                                    snoozeMinutes: snoozed == nil ? snoozeMinutes(for: trip) : nil, snoozed: canUndoSnooze,
                                    offerSkip: trip.status == .missed, askingSkip: askingSkip,
                                    weather: trip.key == atStop?.key ? nil : weather(for: trip),
                                    arrived: trip.key == atStop?.key, arrival: trip.arrival)
        if trip.key != atStop?.key, let after = target(after: trip) {
            state.nextLeaveBy = after.leaveAt
            state.nextTrainTime = after.time
        }
        // På väg: förloppet fylls efter sträckan, i steg som inte fladdrar.
        if trip.key != atStop?.key, let walking = walking(to: trip.stop) {
            state.stage = .walking
            state.walked = (walking.fraction * 50).rounded() / 50
            state.metersLeft = (walking.left / 10).rounded() * 10
        }
        return state
    }

    /// Hur långt du har kommit mot hållplatsen, om du har börjat gå.
    private func walking(to stop: Stop) -> (fraction: Double, left: Double)? {
        guard let walkStage, walkStage != .there, let walkStart, walkStart.stop == stop, let left = stopDistance else { return nil }
        return (walkedFraction(startMeters: walkStart.meters, leftMeters: left), left)
    }

    /// Visar resan på låsskärmen och i Dynamic Island tills den har gått.
    func follow() {
        guard let next, let destination else { return }
        do {
            following = try Activity.request(attributes: TripAttributes(label: destination.label),
                                             content: .init(state: state(for: next), staleDate: next.time))
            followedStatus = next.status
            followedJourneys = []
            resumeBackground()
            Task {
                await notifier.askPermission()
                updateFollowing()
            }
        } catch {
            problem = "Kunde inte visa resan på låsskärmen."
        }
    }

    func unfollow() {
        stopFollowing()
        // Även ett kort som ligger kvar under resan, efter att appen slutat följa.
        Task { for activity in Activity<TripAttributes>.activities { await activity.end(nil, dismissalPolicy: .immediate) } }
    }

    /// Medan du följer en resa håller platsen appen vaken i bakgrunden, så att färgen och minuterna kan bytas.
    private func resumeBackground() {
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        backgroundSession = CLBackgroundActivitySession()
    }

    private func stopFollowing() {
        following = nil
        notifier.clear()
        askingSkip = false
        followedMissedUntil = nil
        followedStatus = nil
        followedJourneys = []
        backgroundSession?.invalidate()
        backgroundSession = nil
        manager.allowsBackgroundLocationUpdates = false
    }

    private func updateFollowing() {
        guard let activity = following else { return }
        guard activity.activityState == .active else { return stopFollowing() }
        let followed = activity.content.state
        // Vid hållplatsen följer låsskärmen avgången du väntar på och räknar ner till den.
        if let trip = next, trip.key == atStop?.key {
            followedMissedUntil = nil
            followedStatus = trip.status
            planAlerts(trip)
            let state = state(for: trip)
            guard state != followed else { return }
            Task { await activity.update(.init(state: state, staleDate: trip.time.addingTimeInterval(120))) }
            return
        }
        let known = buildTrips((journeys ?? []) + followedJourneys, now: now, walkFactor: walkFactor)
        let current = known.first { $0.key == followed.key }
        // Missad, eller redan borta ur SL:s svar: låsskärmen visar det en stund och följer sedan nästa.
        // Den slutar aldrig bara för att avgången gick, då tappar du nästa.
        guard let trip = current, trip.status != .missed else {
            return showFollowedMissed(current, followed: followed, activity: activity)
        }
        followedMissedUntil = nil
        planAlerts(trip)
        let state = state(for: trip)
        guard state != followed else { return }
        let worse = followedStatus.map { urgency(trip.status) > urgency($0) } ?? false
        followedStatus = trip.status
        // Har du börjat gå uppdateras kortet tyst. Är notiser tillåtna kommer larmet från dem, inte en gång till härifrån.
        let alert = worse && !notifier.allowed && !notifier.alerts.left ? AlertConfiguration(
            title: "\(message(for: trip).title)",
            body: "\(alertBody(status: trip.status, minutes: state.minutes, trainTime: trip.time, mode: trip.mode, label: activity.attributes.label, weather: weather(for: trip)))",
            sound: .default) : nil
        Task { await activity.update(.init(state: state, staleDate: trip.time), alertConfiguration: alert) }
    }

    /// När den följda avgången blev missad. Efter så lång tid som appen visar det följer låsskärmen nästa.
    private var followedMissedUntil: Date?

    private func showFollowedMissed(_ trip: Trip?, followed: TripAttributes.ContentState, activity: Activity<TripAttributes>) {
        if followedMissedUntil == nil {
            followedMissedUntil = now.addingTimeInterval(Self.missedSeconds)
            followedStatus = .missed
            // Innan SL har svarat efter en omstart vet appen inget, och då får notiserna ligga kvar.
            if journeys != nil { notifier.cancel(now: now) }
        }
        let alert = changeAlert(trip, followed: followed, label: activity.attributes.label)
        if let until = followedMissedUntil, now >= until, !askingSkip, let next, next.key != followed.key {
            followedMissedUntil = nil
            return retargetFollowing()
        }
        // Finns ingen nästa än väntar kortet på nästa svar från SL, med nedräkningen om den finns.
        // Först långt efter att avgången gick, utan något att följa, tas kortet bort.
        if next == nil, now.timeIntervalSince(followed.trainTime) > Self.giveUpSeconds {
            var last = followed
            last.status = .missed
            stopFollowing()
            Task { await activity.end(.init(state: last, staleDate: nil), dismissalPolicy: .after(.now.addingTimeInterval(120))) }
            return
        }
        var missed = trip.map(state(for:)) ?? followed
        missed.status = .missed
        missed.offerSkip = true
        missed.askingSkip = askingSkip
        missed.snoozeMinutes = nil
        missed.weather = nil
        missed.stage = nil
        if let next, next.key != followed.key {
            missed.nextLeaveBy = next.leaveAt
            missed.nextTrainTime = next.time
        }
        guard missed != followed || alert != nil else { return }
        Task { await activity.update(.init(state: missed, staleDate: missed.nextLeaveBy), alertConfiguration: alert) }
    }

    /// Hur länge kortet väntar på en ny avgång efter att den följda gick, innan det ger upp.
    private static let giveUpSeconds: TimeInterval = 30 * 60

    private func urgency(_ status: Status) -> Int {
        switch status {
        case .calm: 0
        case .hurry: 1
        case .rush: 2
        case .missed: 3
        }
    }
}
