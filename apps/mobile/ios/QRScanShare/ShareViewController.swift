import UniformTypeIdentifiers
import UIKit

final class ShareViewController: UIViewController {
  private let sharedImages = SharedImageStorage.appGroupStorage()
  private let statusLabel = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    statusLabel.text = localized("画像を読み取り用に準備しています…", "Preparing the image for scanning…")
    statusLabel.numberOfLines = 0
    statusLabel.textAlignment = .center
    statusLabel.translatesAutoresizingMaskIntoConstraints = false
    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.startAnimating()
    view.addSubview(statusLabel)
    view.addSubview(spinner)
    NSLayoutConstraint.activate([
      spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -18),
      statusLabel.topAnchor.constraint(equalTo: spinner.bottomAnchor, constant: 14),
      statusLabel.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      statusLabel.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor)
    ])
    receiveImage()
  }

  private func receiveImage() {
    guard let item = extensionContext?.inputItems.first as? NSExtensionItem,
          let provider = item.attachments?.first(where: { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }) else {
      finish(with: localized("画像を共有してから、もう一度試してください。", "Share an image and try again."))
      return
    }
    provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] url, error in
      guard let self else { return }
      guard let url, error == nil else {
        self.finish(with: self.localized("画像を受け取れませんでした。もう一度試してください。", "The image could not be received. Try again."))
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
            let token = try storage.store(source)
            self.openStoredImage(token, storage: storage)
          } catch {
            self.finish(with: self.localized("画像を準備できませんでした。もう一度試してください。", "The image could not be prepared. Try again."))
          }
        }
      } catch {
        self.finish(with: self.localized("画像を準備できませんでした。もう一度試してください。", "The image could not be prepared. Try again."))
      }
    }
  }

  private func openStoredImage(_ token: String, storage: SharedImageStorage) {
    DispatchQueue.main.async {
      guard let context = self.extensionContext else {
        DispatchQueue.global(qos: .utility).async { _ = storage.remove(token) }
        return
      }
      let route = URL(string: "qrscan://share-image?token=\(token)")!
      context.open(route) { accepted in
        if accepted {
          DispatchQueue.main.async { context.completeRequest(returningItems: nil) }
        } else {
          DispatchQueue.global(qos: .utility).async {
            _ = storage.remove(token)
            DispatchQueue.main.async { context.completeRequest(returningItems: nil) }
          }
        }
      }
    }
  }

  private func finish(with message: String) {
    DispatchQueue.main.async {
      self.spinner.stopAnimating()
      self.statusLabel.text = message
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
        self.extensionContext?.cancelRequest(withError: NSError(domain: "QRScanShare", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
      }
    }
  }

  private func localized(_ japanese: String, _ english: String) -> String {
    Locale.current.language.languageCode?.identifier == "ja" ? japanese : english
  }
}
