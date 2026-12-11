import UniformTypeIdentifiers
import UIKit

final class ShareViewController: UIViewController {
  private let scanProgress = Progress(totalUnitCount: 1)
  private var providerProgress: Progress?
  private let results = UIStackView()
  private let statusLabel = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let doneButton = UIButton(type: .system)

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    statusLabel.text = localized("画像を読み取っています…", "Scanning the image…")
    statusLabel.numberOfLines = 0
    statusLabel.textAlignment = .center
    statusLabel.font = .preferredFont(forTextStyle: .body)
    statusLabel.adjustsFontForContentSizeCategory = true
    statusLabel.accessibilityIdentifier = "qr-share-status"
    doneButton.setTitle(localized("閉じる", "Close"), for: .normal)
    doneButton.titleLabel?.font = .preferredFont(forTextStyle: .body)
    doneButton.titleLabel?.adjustsFontForContentSizeCategory = true
    doneButton.accessibilityIdentifier = "qr-share-done"
    doneButton.addTarget(self, action: #selector(closeShare), for: .primaryActionTriggered)
    spinner.startAnimating()
    results.axis = .vertical
    results.spacing = 8
    let content = UIStackView(arrangedSubviews: [spinner, statusLabel, results, doneButton])
    content.axis = .vertical
    content.spacing = 12
    content.translatesAutoresizingMaskIntoConstraints = false
    let scroll = UIScrollView()
    scroll.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(scroll)
    scroll.addSubview(content)
    let targetHeight = doneButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
    targetHeight.priority = .defaultHigh
    NSLayoutConstraint.activate([
      scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
      scroll.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      scroll.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
      content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 24),
      content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
      content.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
      content.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
      content.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
      targetHeight
    ])
    receiveImage()
  }

  private func receiveImage() {
    guard let item = extensionContext?.inputItems.first as? NSExtensionItem,
          let provider = item.attachments?.first(where: { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }) else {
      finish(with: localized("画像を共有してから、もう一度試してください。", "Share an image and try again."))
      return
    }
    let imageType = provider.registeredTypeIdentifiers.first {
      ShareImageReader.readableImageTypes.contains($0)
    } ?? UTType.image.identifier
    let progress = scanProgress
    providerProgress = provider.loadFileRepresentation(forTypeIdentifier: imageType) { [weak self] url, error in
      guard !progress.isCancelled else { return }
      let candidates: [String]?
      if let url, error == nil {
        candidates = try? ShareImageReader.read(url, cancelled: { progress.isCancelled })
      } else {
        candidates = nil
      }
      DispatchQueue.main.async { [weak self] in
        guard let self, !progress.isCancelled else { return }
        self.showCandidates(candidates)
      }
    }
  }

  private func showCandidates(_ candidates: [String]?) {
    guard let candidates else {
      finish(with: localized(
        "読み取れませんでした。QR Scanの「画像読取」から元の画像を選ぶか、画像を縮小してお試しください。",
        "This image could not be scanned. Choose the original in Image Scan in QR Scan, or try a smaller image."
      ))
      return
    }
    guard !candidates.isEmpty else {
      finish(with: localized(
        "コードやURLが見つかりませんでした。対象の部分を大きくして再度共有してください。",
        "No code or URL was found. Crop to the relevant area and share it again."
      ))
      return
    }
    for candidate in candidates {
      let label = UILabel()
      label.text = candidate
      label.numberOfLines = 0
      label.font = .preferredFont(forTextStyle: .body)
      label.adjustsFontForContentSizeCategory = true

      let copy = UIButton(type: .system)
      copy.titleLabel?.font = .preferredFont(forTextStyle: .body)
      copy.titleLabel?.adjustsFontForContentSizeCategory = true
      copy.setTitle(localized("コピー", "Copy"), for: .normal)
      copy.accessibilityLabel = localized("結果をコピー", "Copy result")
      copy.accessibilityHint = candidate
      copy.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
      copy.addAction(UIAction { [weak self] _ in
        guard let self else { return }
        UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: candidate]], options: [
          .localOnly: true, .expirationDate: Date().addingTimeInterval(300)
        ])
        UIAccessibility.post(notification: .announcement, argument: self.localized("コピーしました", "Copied"))
      }, for: .primaryActionTriggered)
      let row = UIStackView(arrangedSubviews: [label, copy])
      row.axis = .vertical
      row.spacing = 4
      results.addArrangedSubview(row)
    }
    finish(with: localized("読み取り結果", "Scan results"))
  }

  private func finish(with message: String) {
    spinner.stopAnimating()
    spinner.isHidden = true
    statusLabel.text = message
    UIAccessibility.post(notification: .layoutChanged, argument: statusLabel)
  }

  @objc private func closeShare() {
    scanProgress.cancel()
    providerProgress?.cancel()
    extensionContext?.completeRequest(returningItems: nil)
  }

  private func localized(_ japanese: String, _ english: String) -> String {
    Locale.current.language.languageCode?.identifier == "ja" ? japanese : english
  }
}
