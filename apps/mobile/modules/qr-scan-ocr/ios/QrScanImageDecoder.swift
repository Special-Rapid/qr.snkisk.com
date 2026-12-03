import Foundation
import ImageIO
import UniformTypeIdentifiers

enum QrScanImageDecoder {
  private static let maximumFileBytes = 24 * 1024 * 1024
  private static let maximumSourcePixels = 32_000_000
  private static let maximumDecodedEdge = 4_096
  private static let maximumRasterBytes = 64 * 1024 * 1024
  private static let maximumPreviewEdge = 1_280
  private static let maximumPreviewBytes = 7 * 1024 * 1024

  static func decode(from url: URL) -> CGImage? {
    guard url.isFileURL,
          let file = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
          file.isRegularFile == true,
          let size = file.fileSize, size > 0, size <= maximumFileBytes,
          let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else {
      return nil
    }

    let index = CGImageSourceGetPrimaryImageIndex(source)
    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [String: Any],
          let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
          let height = properties[kCGImagePropertyPixelHeight as String] as? Int,
          width > 0, height > 0, width <= maximumSourcePixels / height else {
      return nil
    }

    // ImageIO applies the encoded orientation before Vision receives the image.
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maximumDecodedEdge,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceShouldAllowFloat: false,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary),
          image.width > 0, image.width <= maximumDecodedEdge,
          image.height > 0, image.height <= maximumDecodedEdge,
          image.bytesPerRow <= maximumRasterBytes / image.height else {
      return nil
    }
    return image
  }

  static func previewDataURI(for image: CGImage) -> String? {
    let scale = min(1, Double(maximumPreviewEdge) / Double(max(image.width, image.height)))
    let width = max(1, Int((Double(image.width) * scale).rounded()))
    let height = max(1, Int((Double(image.height) * scale).rounded()))
    guard let canvas = CGContext(
      data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    canvas.interpolationQuality = .high
    canvas.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let preview = canvas.makeImage() else { return nil }

    let data = NSMutableData()
    guard let encoder = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
      return nil
    }
    CGImageDestinationAddImage(encoder, preview, nil)
    guard CGImageDestinationFinalize(encoder), data.length <= maximumPreviewBytes else { return nil }
    return "data:image/png;base64," + data.base64EncodedString()
  }
}
