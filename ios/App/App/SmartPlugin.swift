import Foundation
import UIKit
import Capacitor
import CoreLocation
import MapKit
import UserNotifications

/// スマート通知（いつか帳プラス）を端末の中で受け持つ。
/// - 公開日・配信日の通知：ローカル通知を予約する（サーバー不要）
/// - 近くに来たら通知：CoreLocation のリージョン監視（最大20件・半径500m）。位置は端末の外に出さない
/// - 値下がりの通知：プッシュ通知の受け口（デバイストークンを Web 側に渡す）
/// - 通知をタップしたら、そのメモを開けるように Web 側へ知らせる
///
/// アプリが閉じていてもリージョンに入ったときに iOS がアプリを起こすので、AppDelegate の起動時に start() する。
final class SmartCenter: NSObject, CLLocationManagerDelegate, UNUserNotificationCenterDelegate {
    static let shared = SmartCenter()

    struct Spot: Codable {
        let id: String
        let nb: String
        let title: String
        let category: String
        let lat: Double
        let lng: Double
        /// リージョンの名前。座標が変わったら別のリージョンとして張り直す
        var key: String { String(format: "spot|%@|%@|%.4f,%.4f", nb, id, lat, lng) }
    }

    static let radius: CLLocationDistance = 500
    static let maxSpots = 20
    private static let kSpots = "smart.spots"
    private static let kLast = "smart.lastNotified"
    private static let kDay = "smart.day"
    private static let repeatGap: TimeInterval = 14 * 24 * 3600   // 同じメモは14日に1回まで
    private static let perDay = 2                                   // 1日2件まで
    private static let hours = 10..<20                              // 10:00〜20:00 だけ

    let manager = CLLocationManager()
    private let defaults = UserDefaults.standard
    private var authWaiters: [(CLAuthorizationStatus) -> Void] = []
    private var entered: [Spot] = []                 // 入ったが、まだ速さを確かめていないもの
    var tokenWaiter: ((String?, String?) -> Void)?
    var pendingOpen: [String: String]?               // タップされた通知（Web 側が読むまで持つ）
    var onOpen: (([String: String]) -> Void)?

    func start() {
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        UNUserNotificationCenter.current().delegate = self
    }

    // MARK: - 近くに来たら通知

    var spots: [Spot] {
        guard let d = defaults.data(forKey: Self.kSpots) else { return [] }
        return (try? JSONDecoder().decode([Spot].self, from: d)) ?? []
    }

    func setSpots(_ list: [Spot]) {
        let keep = Array(list.prefix(Self.maxSpots))
        if let d = try? JSONEncoder().encode(keep) { defaults.set(d, forKey: Self.kSpots) }
        syncRegions()
    }

    func syncRegions() {
        guard CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
        let want = Dictionary(spots.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
        for r in manager.monitoredRegions where r.identifier.hasPrefix("spot|") && want[r.identifier] == nil {
            manager.stopMonitoring(for: r)
        }
        // 「常に許可」がないとアプリを閉じているときに起こしてもらえないので、張らない
        guard manager.authorizationStatus == .authorizedAlways else { return }
        let have = Set(manager.monitoredRegions.map(\.identifier))
        let radius = min(Self.radius, manager.maximumRegionMonitoringDistance)
        for (key, s) in want where !have.contains(key) {
            let r = CLCircularRegion(center: CLLocationCoordinate2D(latitude: s.lat, longitude: s.lng), radius: radius, identifier: key)
            r.notifyOnEntry = true
            r.notifyOnExit = false
            manager.startMonitoring(for: r)
        }
    }

    func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        guard let s = spots.first(where: { $0.key == region.identifier }), canNotify(s) else { return }
        // 車や電車で通り過ぎただけのときは知らせない。いまの速さを1回だけ確かめる
        entered.append(s)
        manager.requestLocation()
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        let list = entered
        entered = []
        // 速さが分からない（-1）か、時速約25km 未満なら、歩いている・降りたところとみなす
        let slow = loc.speed < 0 || loc.speed < 7
        for s in list where slow {
            let d = loc.distance(from: CLLocation(latitude: s.lat, longitude: s.lng))
            if d <= Self.radius + max(100, loc.horizontalAccuracy) { notifyNearby(s) }
        }
    }

    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // 速さが確かめられなかったときは、入ったことだけで知らせる
        let list = entered
        entered = []
        list.forEach(notifyNearby)
    }

    private func canNotify(_ s: Spot, now: Date = Date()) -> Bool {
        let hour = Calendar.current.component(.hour, from: now)
        guard Self.hours.contains(hour) else { return false }
        let last = (defaults.dictionary(forKey: Self.kLast) as? [String: Double]) ?? [:]
        if let t = last[s.id], now.timeIntervalSince1970 - t < Self.repeatGap { return false }
        return todayCount(now) < Self.perDay
    }

    private func dayString(_ d: Date) -> String {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "yyyy-MM-dd"
        return f.string(from: d)
    }

    private func todayCount(_ now: Date) -> Int {
        let v = defaults.dictionary(forKey: Self.kDay) ?? [:]
        return (v["day"] as? String) == dayString(now) ? (v["count"] as? Int ?? 0) : 0
    }

    private func notifyNearby(_ s: Spot) {
        let now = Date()
        guard canNotify(s, now: now) else { return }
        var last = (defaults.dictionary(forKey: Self.kLast) as? [String: Double]) ?? [:]
        last[s.id] = now.timeIntervalSince1970
        defaults.set(last, forKey: Self.kLast)
        defaults.set(["day": dayString(now), "count": todayCount(now) + 1], forKey: Self.kDay)

        let c = UNMutableNotificationContent()
        c.title = "近くに『\(s.category)』場所があります 📍"
        c.body = "メモしていた『\(s.title)』が500m以内にあります（\(s.category)）"
        c.sound = .default
        c.userInfo = ["itsuka_open": s.id, "itsuka_nb": s.nb]
        let req = UNNotificationRequest(identifier: "near|\(s.nb)|\(s.id)", content: c, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    // MARK: - 位置情報の許可

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let st = manager.authorizationStatus
        if st != .notDetermined {
            let w = authWaiters
            authWaiters = []
            w.forEach { $0(st) }
        }
        syncRegions()
    }

    /// 「使用中のみ」→「常に」の順に聞く。答えが出たら（または聞けないときはすぐ）返す
    func requestAlways(_ done: @escaping (CLAuthorizationStatus) -> Void) {
        switch manager.authorizationStatus {
        case .notDetermined:
            authWaiters.append { [weak self] st in
                guard let self, st == .authorizedWhenInUse else { return done(st) }
                self.askAlways(done)
            }
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse:
            askAlways(done)
        default:
            done(manager.authorizationStatus)
        }
    }

    private func askAlways(_ done: @escaping (CLAuthorizationStatus) -> Void) {
        var finished = false
        var observer: NSObjectProtocol?
        let finish: (CLAuthorizationStatus) -> Void = { st in
            if finished { return }
            finished = true
            if let observer { NotificationCenter.default.removeObserver(observer) }
            done(st)
        }
        authWaiters.append(finish)
        // 「使用中のみ許可のままにする」を選ぶと許可が変わらず知らせが来ない。画面に戻ったところで答えとする
        observer = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification,
                                                          object: nil, queue: .main) { [weak self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { finish(self?.manager.authorizationStatus ?? .denied) }
        }
        manager.requestAlwaysAuthorization()
        // すでに一度断られているなど、ダイアログが出ないとき（画面がアクティブのまま）
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self, UIApplication.shared.applicationState == .active else { return }
            finish(self.manager.authorizationStatus)
        }
    }

    // MARK: - 公開日・配信日の通知（ローカル通知）

    struct Release: Codable {
        let id: String
        let nb: String
        let title: String
        let date: String   // YYYY-MM-DD
    }

    func setReleases(_ list: [Release]) {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { reqs in
            center.removePendingNotificationRequests(withIdentifiers: reqs.map(\.identifier).filter { $0.hasPrefix("rel|") })
            var cal = Calendar(identifier: .gregorian)
            cal.timeZone = .current
            let now = Date()
            var count = 0
            // iOS が予約できるローカル通知は64件まで。近いものから使う
            for r in list.sorted(by: { $0.date < $1.date }) {
                let p = r.date.split(separator: "-").compactMap { Int($0) }
                guard p.count == 3,
                      let day = cal.date(from: DateComponents(year: p[0], month: p[1], day: p[2], hour: 9)) else { continue }
                for before in [3, 0] {
                    guard count < 60, let at = cal.date(byAdding: .day, value: -before, to: day), at > now else { continue }
                    let c = UNMutableNotificationContent()
                    c.title = before == 0 ? "今日公開！🎬" : "あと\(before)日で公開 🎬"
                    c.body = before == 0
                        ? "今日公開！観たいリストの『\(r.title)』が公開日を迎えました 🎬"
                        : "観たいリストの『\(r.title)』は\(p[1])月\(p[2])日に公開です"
                    c.sound = .default
                    c.userInfo = ["itsuka_open": r.id, "itsuka_nb": r.nb]
                    let comps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: at)
                    let trig = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
                    center.add(UNNotificationRequest(identifier: "rel|\(r.nb)|\(r.id)|\(before)", content: c, trigger: trig))
                    count += 1
                }
            }
        }
    }

    // MARK: - 通知の表示とタップ

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        if let id = info["itsuka_open"] as? String {
            let open = ["id": id, "nb": (info["itsuka_nb"] as? String) ?? "personal"]
            pendingOpen = open
            DispatchQueue.main.async { self.onOpen?(open) }
        }
        completionHandler()
    }
}

/// Web 側の窓口（jsName: Smart）
@objc(SmartPlugin)
public class SmartPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SmartPlugin"
    public let jsName = "Smart"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "permissions", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotify", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestLocation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSpots", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setReleases", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "geocode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pushToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takeOpened", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTheme", returnType: CAPPluginReturnPromise),
    ]

    private var center: SmartCenter { SmartCenter.shared }

    override public func load() {
        center.onOpen = { [weak self] open in self?.notifyListeners("opened", data: open) }
    }

    private static func locationName(_ st: CLAuthorizationStatus) -> String {
        switch st {
        case .authorizedAlways: return "always"
        case .authorizedWhenInUse: return "whenInUse"
        case .notDetermined: return "prompt"
        default: return "denied"
        }
    }

    @objc func permissions(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { s in
            let notify: String
            switch s.authorizationStatus {
            case .authorized, .provisional, .ephemeral: notify = "granted"
            case .notDetermined: notify = "prompt"
            default: notify = "denied"
            }
            DispatchQueue.main.async {
                call.resolve(["notify": notify, "location": Self.locationName(self.center.manager.authorizationStatus)])
            }
        }
    }

    @objc func requestNotify(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { ok, _ in
            call.resolve(["granted": ok])
        }
    }

    @objc func requestLocation(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.center.requestAlways { st in call.resolve(["location": Self.locationName(st)]) }
        }
    }

    /// spots: [{ id, nb, title, category, lat, lng }]（最大20件。それより多いと先頭から20件）
    @objc func setSpots(_ call: CAPPluginCall) {
        let list: [SmartCenter.Spot] = (call.getArray("spots", JSObject.self) ?? []).compactMap { o in
            guard let id = o["id"] as? String, let lat = o["lat"] as? Double, let lng = o["lng"] as? Double else { return nil }
            return SmartCenter.Spot(id: id, nb: o["nb"] as? String ?? "personal", title: o["title"] as? String ?? "",
                                    category: o["category"] as? String ?? "行きたい", lat: lat, lng: lng)
        }
        DispatchQueue.main.async {
            self.center.setSpots(list)
            call.resolve(["monitoring": self.center.manager.authorizationStatus == .authorizedAlways])
        }
    }

    /// releases: [{ id, nb, title, date: "YYYY-MM-DD" }]。前の予約は置き換える
    @objc func setReleases(_ call: CAPPluginCall) {
        let list: [SmartCenter.Release] = (call.getArray("releases", JSObject.self) ?? []).compactMap { o in
            guard let id = o["id"] as? String, let date = o["date"] as? String else { return nil }
            return SmartCenter.Release(id: id, nb: o["nb"] as? String ?? "personal", title: o["title"] as? String ?? "", date: date)
        }
        center.setReleases(list)
        call.resolve()
    }

    /// 店名・エリアから緯度経度を探す（Apple のマップ検索。端末から問い合わせる）
    @objc func geocode(_ call: CAPPluginCall) {
        guard let q = call.getString("query")?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty else {
            return call.resolve(["found": false])
        }
        let req = MKLocalSearch.Request()
        req.naturalLanguageQuery = q
        // 日本全体を目安にする（結果を国内に寄せる）
        req.region = MKCoordinateRegion(center: CLLocationCoordinate2D(latitude: 36.2, longitude: 138.25),
                                        span: MKCoordinateSpan(latitudeDelta: 22, longitudeDelta: 22))
        MKLocalSearch(request: req).start { res, _ in
            guard let item = res?.mapItems.first else { return call.resolve(["found": false]) }
            let c = item.placemark.coordinate
            call.resolve([
                "found": true,
                "lat": c.latitude,
                "lng": c.longitude,
                "name": item.name ?? "",
                "address": item.placemark.title ?? "",
            ])
        }
    }

    /// 値下がりの通知を受けるためのデバイストークン（通知の許可が必要）
    @objc func pushToken(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            var done = false
            self.center.tokenWaiter = { token, err in
                if done { return }
                done = true
                if let token { call.resolve(["token": token]) } else { call.reject(err ?? "no token") }
            }
            UIApplication.shared.registerForRemoteNotifications()
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
                if !done { done = true; call.reject("timeout") }
            }
        }
    }

    /// iPhone の「設定」アプリの、いつか帳のページを開く（通知・位置情報の許可を変えるため）
    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString) else { return call.resolve() }
            UIApplication.shared.open(url) { _ in call.resolve() }
        }
    }

    /// 表示（theme: auto / light / dark）。アプリ全体（ステータスバー・画面の端・共有シートなど）の見た目をそろえる
    @objc func setTheme(_ call: CAPPluginCall) {
        let style: UIUserInterfaceStyle
        switch call.getString("theme") {
        case "light": style = .light
        case "dark": style = .dark
        default: style = .unspecified
        }
        DispatchQueue.main.async {
            for scene in UIApplication.shared.connectedScenes {
                (scene as? UIWindowScene)?.windows.forEach { $0.overrideUserInterfaceStyle = style }
            }
            call.resolve()
        }
    }

    /// タップされた通知（アプリが閉じていたときの分）を1回だけ返す
    @objc func takeOpened(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let o = self.center.pendingOpen {
                self.center.pendingOpen = nil
                call.resolve(["found": true, "id": o["id"] ?? "", "nb": o["nb"] ?? "personal"])
            } else {
                call.resolve(["found": false])
            }
        }
    }
}
