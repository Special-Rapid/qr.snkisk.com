import UniformTypeIdentifiers
import UIKit

final class ShareViewController: UIViewController {
  private enum ValidationError: Error {
    case unsupportedImage
  }

  private let sharedImages = SharedImageStorage.appGroupStorage()
  private let statusLabel = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let doneButton = UIButton(type: .system)

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    statusLabel.text = localized("画像を読み取り用に準備しています…", "Preparing the image for scanning…")
    statusLabel.numberOfLines = 0
    statusLabel.textAlignment = .center
    statusLabel.font = .preferredFont(forTextStyle: .body)
    statusLabel.adjustsFontForContentSizeCategory = true
    statusLabel.accessibilityIdentifier = "qr-share-status"
    doneButton.setTitle(localized("閉じる", "Close"), for: .normal)
    doneButton.titleLabel?.font = .preferredFont(forTextStyle: .body)
    doneButton.titleLabel?.adjustsFontForContentSizeCategory = true
    doneButton.accessibilityIdentifier = "qr-share-done"
    doneButton.isHidden = true
    doneButton.addTarget(self, action: #selector(closeShare), for: .primaryActionTriggered)
    spinner.startAnimating()
    let content = UIStackView(arrangedSubviews: [spinner, statusLabel, doneButton])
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
      SharedImageStorage.readableImageTypes.contains($0)
    } ?? UTType.image.identifier
    provider.loadFileRepresentation(forTypeIdentifier: imageType) { [weak self] url, error in
      guard let self else { return }
      guard let url, error == nil else {
        self.finishWithOriginalImageGuidance()
        return
      }
      do {
        // NSItemProvider may unlink the temporary path when this callback
        // returns. Keep a descriptor open for the background copy.
        let source = try SharedImageStorage.openProviderImage(url)
        DispatchQueue.global(qos: .userInitiated).async {
          defer { try? source.close() }
          do {
            guard let storage = self.sharedImages else { throw CocoaError(.fileNoSuchFile) }
            _ = try storage.store(source, validate: Self.validateImage)
            self.finish(with: self.localized(
              "画像を一時保存しました。QR Scanを開いて「画像読取」から共有した画像を選んでください。",
              "Image saved temporarily. Open QR Scan and choose the shared image in Image Scan."
            ))
          } catch ValidationError.unsupportedImage {
            self.finishWithUnsupportedImageGuidance()
          } catch {
            self.finishWithOriginalImageGuidance()
          }
        }
      } catch let error as CocoaError where error.code == .fileReadTooLarge {
        self.finishWithUnsupportedImageGuidance()
      } catch {
        self.finishWithOriginalImageGuidance()
      }
    }
  }

  private static func validateImage(_ url: URL) throws {
    guard SharedImageStorage.imageSourceForDecoding(at: url) != nil else {
      throw ValidationError.unsupportedImage
    }
  }

  private func finishWithUnsupportedImageGuidance() {
    finish(with: localized(
      "この形式や大きさの画像は読み取れません。JPEGやPNGに変換するか縮小し、QR Scanの「画像読取」で選んでください。",
      "This image format or size cannot be scanned. Convert it to JPEG or PNG, or reduce its size, then choose it in Image Scan in QR Scan."
    ))
  }

  private func finishWithOriginalImageGuidance() {
    finish(with: localized(
      "画像を一時保存できませんでした。QR Scanを開いて「画像読取」から元の画像を選んでください。",
      "The image could not be saved temporarily. Open QR Scan and choose the original from Image Scan."
    ))
  }

  private func finish(with message: String) {
    DispatchQueue.main.async {
      self.spinner.stopAnimating()
      self.statusLabel.text = message
      self.doneButton.isHidden = false
      UIAccessibility.post(notification: .layoutChanged, argument: self.statusLabel)
    }
  }

  @objc private func closeShare() {
    extensionContext?.completeRequest(returningItems: nil)
  }

  private func localized(_ japanese: String, _ english: String) -> String {
    Locale.current.language.languageCode?.identifier == "ja" ? japanese : english
  }
}
