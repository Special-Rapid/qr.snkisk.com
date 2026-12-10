import ExpoModulesCore
import Foundation
import Vision

private let controlScanRequestKey = "qr-scan.control.image-scan-request"
private let controlScanNotification = Notification.Name("QRScanControlImageScanRequested")
private let controlScanRequestMaximumAge: TimeInterval = 60

public class QrScanOcrModule: Module {
  private let sharedImages = SharedImageStorage.appGroupStorage()
  private let sharedImageCleanupQueue = DispatchQueue(label: "com.snkisk.qrscan.shared-image-cleanup", qos: .utility)

  private func pruneExpiredSharedImages() {
    guard let sharedImages else { return }
    sharedImageCleanupQueue.async {
      sharedImages.pruneExpired()
    }
  }

  @objc private func handleControlScanRequest(_ notification: Notification) {
    sendEvent("onControlScanRequested")
  }

  public func definition() -> ModuleDefinition {
    Name("QrScanOcr")

    Events("onControlScanRequested")

    OnCreate { pruneExpiredSharedImages() }
    OnAppBecomesActive { pruneExpiredSharedImages() }

    OnStartObserving("onControlScanRequested") {
      NotificationCenter.default.addObserver(
        self, selector: #selector(handleControlScanRequest(_:)), name: controlScanNotification, object: nil
      )
    }

    OnStopObserving("onControlScanRequested") {
      NotificationCenter.default.removeObserver(self, name: controlScanNotification, object: nil)
    }

    AsyncFunction("takeControlScanRequest") { () -> Double? in
      let defaults = UserDefaults.standard
      guard let requestedAt = defaults.object(forKey: controlScanRequestKey) as? Date else { return nil }
      defaults.removeObject(forKey: controlScanRequestKey)
      let age = Date().timeIntervalSince(requestedAt)
      guard age >= 0 && age < controlScanRequestMaximumAge else { return nil }
      return requestedAt.addingTimeInterval(controlScanRequestMaximumAge).timeIntervalSince1970 * 1_000
    }.runOnQueue(.main)

    AsyncFunction("recognizeUrlText") { (uri: String) -> [String: Any] in
      guard let url = URL(string: uri), let cgImage = QrScanImageDecoder.decode(from: url) else {
        throw Exception(name: "OCR_IMAGE_UNAVAILABLE", description: "The captured image could not be read on this device.")
      }

      let request = VNRecognizeTextRequest()
      request.recognitionLevel = .accurate
      request.usesLanguageCorrection = false
      request.recognitionLanguages = ["en_US"]

      let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
      try handler.perform([request])

      let width = CGFloat(cgImage.width)
      let height = CGFloat(cgImage.height)
      let blocks: [[String: Any]] = (request.results ?? []).compactMap { observation -> [String: Any]? in
        guard let recognized = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        return [
          "text": recognized.string,
          "x": box.origin.x * width,
          "y": (1 - box.origin.y - box.height) * height,
          "width": box.width * width,
          "height": box.height * height
        ]
      }
      return [
        "blocks": blocks,
        "width": width,
        "height": height
      ]
    }

    AsyncFunction("recognizeSharedImage") { (uri: String) -> [String: Any] in
      guard let url = URL(string: uri), let cgImage = QrScanImageDecoder.decode(from: url) else {
        throw Exception(name: "SHARED_IMAGE_UNAVAILABLE", description: "The shared image could not be read on this device.")
      }

      let textRequest = VNRecognizeTextRequest()
      textRequest.recognitionLevel = .accurate
      textRequest.usesLanguageCorrection = false
      textRequest.recognitionLanguages = ["en_US"]
      let barcodeRequest = VNDetectBarcodesRequest()
      let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
      // Keep detections from either Vision request if the other request fails.
      let barcodeRecognition = Result { try handler.perform([barcodeRequest]) }
      let textRecognition = Result { try handler.perform([textRequest]) }

      let width = CGFloat(cgImage.width)
      let height = CGFloat(cgImage.height)
      let blocks: [[String: Any]] = (textRequest.results ?? []).compactMap { observation -> [String: Any]? in
        guard let recognized = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        return [
          "text": recognized.string,
          "x": box.origin.x * width,
          "y": (1 - box.origin.y - box.height) * height,
          "width": box.width * width,
          "height": box.height * height
        ]
      }
      let barcodes: [[String: Any]] = (barcodeRequest.results ?? []).compactMap { observation -> [String: Any]? in
        guard let value = observation.payloadStringValue else { return nil }
        let box = observation.boundingBox
        return [
          "data": value,
          "type": observation.symbology.rawValue,
          "bounds": [
            "origin": ["x": box.origin.x * width, "y": (1 - box.origin.y - box.height) * height],
            "size": ["width": box.width * width, "height": box.height * height]
          ]
        ]
      }
      var result: [String: Any] = ["blocks": blocks, "barcodes": barcodes, "width": width, "height": height]
      if blocks.isEmpty && barcodes.isEmpty {
        try barcodeRecognition.get()
        try textRecognition.get()
      } else {
        result["previewUri"] = QrScanImageDecoder.previewDataURI(for: cgImage)
      }
      return result
    }

    AsyncFunction("listPendingSharedImages") { () -> [[String: Any]] in
      guard let storage = self.sharedImages else {
        throw Exception(name: "SHARED_IMAGE_UNAVAILABLE", description: "Shared image storage is unavailable.")
      }
      return try storage.pendingImages().map {
        ["token": $0.token, "sharedAt": $0.sharedAt.timeIntervalSince1970 * 1_000]
      }
    }

    AsyncFunction("consumeSharedImage") { (token: String) -> String in
      guard let storage = self.sharedImages, let url = try? storage.openForPreview(token) else {
        throw Exception(name: "SHARED_IMAGE_EXPIRED", description: "The shared image is unavailable or has expired.")
      }
      return url.absoluteString
    }

    AsyncFunction("deleteSharedImage") { (token: String) -> Bool in
      self.sharedImages?.remove(token) ?? false
    }

  }
}
