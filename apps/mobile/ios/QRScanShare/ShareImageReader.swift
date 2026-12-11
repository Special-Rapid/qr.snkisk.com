import CoreImage
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

enum ShareImageReader {
  private static let maximumBytes = 12 * 1024 * 1024
  private static let maximumPixels = 32_000_000
  private static let maximumSourceDimension = 8192
  private static let maximumDecodeDimension = 1536
  private static let maximumCandidates = 12
  private static let maximumCandidateBytes = 2048

  static let readableImageTypes = Set(
    (CGImageSourceCopyTypeIdentifiers() as? [String] ?? []).filter {
      UTType($0)?.conforms(to: .image) == true
    }
  )

  static func read(_ url: URL, cancelled: () -> Bool) throws -> [String] {
    let image = try decode(url, cancelled: cancelled)
    guard !cancelled() else { throw CancellationError() }
    let handler = VNImageRequestHandler(cgImage: image)
    let barcodes = VNDetectBarcodesRequest()
    let text = VNRecognizeTextRequest()
    text.recognitionLevel = .fast

    let barcodesSucceeded = (try? handler.perform([barcodes])) != nil
    guard !cancelled() else { throw CancellationError() }
    let textSucceeded = (try? handler.perform([text])) != nil
    guard !cancelled() else { throw CancellationError() }

    var results: [String] = []
    var unique = Set<String>()
    func append(_ value: String) {
      let candidate = value.trimmingCharacters(in: .whitespacesAndNewlines)
      guard results.count < maximumCandidates, !candidate.isEmpty,
            candidate.utf8.count <= maximumCandidateBytes, unique.insert(candidate).inserted else { return }
      results.append(candidate)
    }

    if barcodesSucceeded {
      for barcode in barcodes.results ?? [] {
        if let value = barcode.payloadStringValue { append(value) }
        if results.count == maximumCandidates { return results }
      }
    } else {
      let context = CIContext(options: [.useSoftwareRenderer: true])
      let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: context, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
      for feature in detector?.features(in: CIImage(cgImage: image)).prefix(64) ?? [] {
        if let value = (feature as? CIQRCodeFeature)?.messageString { append(value) }
        if results.count == maximumCandidates { return results }
      }
    }
    guard barcodesSucceeded || textSucceeded || !results.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
    guard !cancelled() else { throw CancellationError() }

    let detector = try NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
    for observation in (text.results ?? []).prefix(64) {
      guard let line = observation.topCandidates(1).first?.string,
            line.utf8.count <= maximumCandidateBytes else { continue }
      let original = line as NSString
      detector.enumerateMatches(in: line, range: NSRange(location: 0, length: original.length)) { match, _, stop in
        guard let match, let scheme = match.url?.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else { return }
        append(original.substring(with: match.range))
        if results.count == maximumCandidates { stop.pointee = true }
      }
      if results.count == maximumCandidates { break }
    }
    return results
  }

  private static func decode(_ url: URL, cancelled: () -> Bool) throws -> CGImage {
    let bytes = try readBytes(url, cancelled: cancelled)
    let options = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithData(bytes as CFData, options),
          let type = CGImageSourceGetType(source) as String?,
          readableImageTypes.contains(type), CGImageSourceGetCount(source) > 0 else {
      throw CocoaError(.fileReadCorruptFile)
    }
    let index = CGImageSourceGetPrimaryImageIndex(source)
    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, index, options) as? [String: Any],
          let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
          let height = properties[kCGImagePropertyPixelHeight as String] as? Int,
          (1...maximumSourceDimension).contains(width), (1...maximumSourceDimension).contains(height),
          width <= maximumPixels / height else { throw CocoaError(.fileReadTooLarge) }
    guard !cancelled() else { throw CancellationError() }
    let thumbnailOptions = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: maximumDecodeDimension
    ] as CFDictionary
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, index, thumbnailOptions),
          image.width <= maximumDecodeDimension, image.height <= maximumDecodeDimension else {
      throw CocoaError(.fileReadCorruptFile)
    }
    return image
  }

  private static func readBytes(_ url: URL, cancelled: () -> Bool) throws -> Data {
    let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { throw CocoaError(.fileReadNoSuchFile) }
    let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? file.close() }
    var information = stat()
    guard fstat(descriptor, &information) == 0, information.st_mode & S_IFMT == S_IFREG else {
      throw CocoaError(.fileReadCorruptFile)
    }
    guard information.st_size > 0, information.st_size <= maximumBytes else {
      throw CocoaError(.fileReadTooLarge)
    }
    var bytes = Data()
    bytes.reserveCapacity(Int(information.st_size))
    while true {
      guard !cancelled() else { throw CancellationError() }
      guard let chunk = try file.read(upToCount: min(64 * 1024, maximumBytes - bytes.count + 1)),
            !chunk.isEmpty else { break }
      guard chunk.count <= maximumBytes - bytes.count else { throw CocoaError(.fileReadTooLarge) }
      bytes.append(chunk)
    }
    guard bytes.count == information.st_size else { throw CocoaError(.fileReadCorruptFile) }
    return bytes
  }
}
