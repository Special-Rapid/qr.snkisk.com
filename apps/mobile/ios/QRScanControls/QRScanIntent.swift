import AppIntents
import Foundation

@available(iOS 18.0, *)
enum QRScanControlDestination: String, AppEnum {
  case imageScan

  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "open_scanner")
  static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
    .imageScan: DisplayRepresentation(title: "open_scanner")
  ]
}

@available(iOS 18.0, *)
struct OpenQRScanControlIntent: OpenIntent {
  static var title: LocalizedStringResource = "open_scanner"
  static var description = IntentDescription("open_scanner_description")
  static var isDiscoverable = false

  @Parameter(title: "open_scanner")
  var target: QRScanControlDestination

  init() { target = .imageScan }

  @MainActor
  func perform() async throws -> some IntentResult {
    requestImageScan()
    return .result()
  }
}

@available(iOS 18.0, *)
struct OpenQRScanIntent: AppIntent {
  static var title: LocalizedStringResource = "open_scanner"
  static var description = IntentDescription("open_scanner_description")
  static var openAppWhenRun = true

  @MainActor
  func perform() async throws -> some IntentResult {
    requestImageScan()
    return .result()
  }
}

@MainActor
private func requestImageScan() {
  // The system brings the app forward. Queue only the screen request in case
  // its navigator has not mounted yet.
  UserDefaults.standard.set(Date(), forKey: "qr-scan.control.image-scan-request")
  NotificationCenter.default.post(name: Notification.Name("QRScanControlImageScanRequested"), object: nil)
}

@available(iOS 18.0, *)
struct QRScanAppShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: OpenQRScanIntent(),
      phrases: [
        "\(.applicationName)でスキャンを開く",
        "Open scan in \(.applicationName)"
      ],
      shortTitle: "open_scanner",
      systemImageName: "qrcode.viewfinder"
    )
  }
}
