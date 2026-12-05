import UIKit
import Capacitor
import UserNotifications

class MainViewController: CAPBridgeViewController {
    /// index.html の --bg と同じ色。起動直後やスクロールの端で白が見えないようにする
    private static let pageBackground = UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0x17 / 255, green: 0x1B / 255, blue: 0x24 / 255, alpha: 1)
            : UIColor(red: 0xE9 / 255, green: 0xEC / 255, blue: 0xF1 / 255, alpha: 1)
    }

    override func capacitorDidLoad() {
        // アプリ内に置いた独自プラグイン（共有シートの受け取り口・Sign in with Apple・課金・スマート通知）
        bridge?.registerPluginInstance(ShareInboxPlugin())
        bridge?.registerPluginInstance(AppleSignInPlugin())
        bridge?.registerPluginInstance(StorePlugin())
        bridge?.registerPluginInstance(SmartPlugin())
        // 通知の受け手はスマート通知にそろえる（Capacitor が自分の受け手に差し替えることがあるため、あとから付け直す）
        UNUserNotificationCenter.current().delegate = SmartCenter.shared

        view.backgroundColor = Self.pageBackground
        webView?.isOpaque = false
        webView?.backgroundColor = Self.pageBackground
        webView?.scrollView.backgroundColor = Self.pageBackground
        // 長押しのリンクプレビューは Web ページらしさが出るので切る
        webView?.allowsLinkPreview = false
    }
}
