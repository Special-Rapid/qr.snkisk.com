import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

final class SharedImageStorage {
  struct PendingImage {
    let token: String
    let sharedAt: Date
  }

  static let maximumImageBytes = 24 * 1024 * 1024
  static let readableImageTypes = Set(
    (CGImageSourceCopyTypeIdentifiers() as? [String] ?? []).filter {
      UTType($0)?.conforms(to: .image) == true
    }
  )
  private static let maximumSourcePixels = 32_000_000
  private static let maximumPendingImages = 4
  private static let maximumStoredBytes = 64 * 1024 * 1024
  private static let maximumAge: TimeInterval = 5 * 60

  private let directory: URL
  private let files = FileManager.default
  // An active read lock prevents the extension from pruning a preview.
  // In-flight requests can briefly overlap while the UI changes tokens.
  private let previewLock = NSLock()
  private var pinnedImages: [String: FileHandle] = [:]

  init(directory: URL) {
    self.directory = directory
  }

  static func appGroupStorage() -> SharedImageStorage? {
    FileManager.default
      .containerURL(forSecurityApplicationGroupIdentifier: "group.com.snkisk.qrscan")
      .map { SharedImageStorage(directory: $0.appendingPathComponent("shared-images", isDirectory: true)) }
  }

  static func imageSourceForDecoding(at url: URL) -> (source: CGImageSource, index: Int)? {
    let options = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(url as CFURL, options),
          let imageType = CGImageSourceGetType(source) as String?,
          readableImageTypes.contains(imageType),
          CGImageSourceGetCount(source) > 0 else { return nil }
    let index = CGImageSourceGetPrimaryImageIndex(source)
    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, index, options) as? [String: Any],
          let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
          let height = properties[kCGImagePropertyPixelHeight as String] as? Int,
          admitsPixelDimensions(width: width, height: height) else { return nil }
    return (source, index)
  }

  static func admitsPixelDimensions(width: Int, height: Int) -> Bool {
    width > 0 && height > 0 && width <= maximumSourcePixels / height
  }

  static func openProviderImage(_ url: URL) throws -> FileHandle {
    let source = try openFile(url, flags: O_RDONLY | O_NONBLOCK)
    let size = try regularFileSize(source)
    guard size > 0, size <= maximumImageBytes else { throw CocoaError(.fileReadTooLarge) }
    return source
  }

  func store(_ source: FileHandle, clock: () -> Date = Date.init, validate: (URL) throws -> Void = { _ in }) throws -> String {
    try withDirectoryLock {
      try excludeFromBackup(directory)
      let available = try remainingCapacity(now: clock())
      let byteLimit = min(available, Self.maximumImageBytes)
      let size = try Self.regularFileSize(source)
      guard size > 0, size <= byteLimit else { throw CocoaError(.fileWriteOutOfSpace) }

      let token = UUID().uuidString.lowercased()
      let staging = directory.appendingPathComponent(".\(token).partial")
      let output = try Self.openFile(staging, flags: O_WRONLY | O_CREAT | O_EXCL)
      defer {
        try? output.close()
        try? files.removeItem(at: staging)
      }
      try excludeFromBackup(staging)
      var written = 0
      while let data = try source.read(upToCount: 64 * 1024), !data.isEmpty {
        guard data.count <= byteLimit - written else { throw CocoaError(.fileWriteOutOfSpace) }
        try output.write(contentsOf: data)
        written += data.count
      }
      guard written > 0 else { throw CocoaError(.fileReadCorruptFile) }
      try output.close()
      try validate(staging)
      try files.setAttributes([.modificationDate: clock()], ofItemAtPath: staging.path)
      let destination = imageURL(token)
      try files.moveItem(at: staging, to: destination)
      do {
        try excludeFromBackup(destination)
      } catch {
        try? files.removeItem(at: destination)
        throw error
      }
      return token
    }
  }

  func openForPreview(_ token: String, now: Date = Date()) throws -> URL {
    guard Self.isToken(token) else { throw CocoaError(.fileNoSuchFile) }
    return try withDirectoryLock {
      // Keep the original best-effort host-side cleanup as well as writer cleanup.
      _ = try? remainingCapacity(now: now)
      return try previewLock.withLock {
        let url = imageURL(token)
        guard try !isExpired(url, now: now) else { throw CocoaError(.fileReadNoSuchFile) }
        if pinnedImages[token] != nil { return url }
        let image = try Self.openFile(url, flags: O_RDONLY | O_NONBLOCK)
        guard try Self.regularFileSize(image) > 0,
              flock(image.fileDescriptor, LOCK_SH | LOCK_NB) == 0 else {
          throw CocoaError(.fileReadNoSuchFile)
        }
        pinnedImages[token] = image
        return url
      }
    }
  }

  func pendingImages(now: Date = Date()) throws -> [PendingImage] {
    try withDirectoryLock {
      let entries = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])
      let pending: [PendingImage] = entries.compactMap { url in
        guard url.pathExtension == "image" else { return nil }
        let token = url.deletingPathExtension().lastPathComponent
        guard Self.isToken(token),
              let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
              let image = try? Self.openFile(url, flags: O_RDONLY | O_NONBLOCK),
              let bytes = try? Self.regularFileSize(image),
              bytes > 0, bytes <= Self.maximumImageBytes else { return nil }
        if now.timeIntervalSince(date) >= Self.maximumAge {
          _ = try? removeIfUnused(url)
          return nil
        }
        return PendingImage(token: token, sharedAt: date)
      }
      return Array(pending.sorted {
        if $0.sharedAt == $1.sharedAt { return $0.token < $1.token }
        return $0.sharedAt > $1.sharedAt
      }.prefix(Self.maximumPendingImages))
    }
  }

  func remove(_ token: String) -> Bool {
    guard Self.isToken(token) else { return false }
    // Release the local pin even if another process makes unlinking time out.
    _ = previewLock.withLock { try? pinnedImages.removeValue(forKey: token)?.close() }
    return (try? withDirectoryLock {
      try removeIfUnused(imageURL(token))
    }) ?? false
  }

  func pruneExpired(now: Date = Date()) {
    guard files.fileExists(atPath: directory.path) else { return }
    try? withDirectoryLock {
      try? excludeFromBackup(directory)
      guard let entries = files.enumerator(
        at: directory, includingPropertiesForKeys: nil, options: .skipsSubdirectoryDescendants,
        errorHandler: { _, _ in true }
      ) else { return }
      for case let url as URL in entries where Self.isStoredImage(url) {
        if (try? isExpired(url, now: now)) == true {
          _ = try? removeIfUnused(url)
        }
        if let attributes = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
           attributes.isRegularFile == true, attributes.isSymbolicLink != true {
          try? excludeFromBackup(url)
        }
      }
    }
  }

  private func excludeFromBackup(_ url: URL) throws {
    var location = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try location.setResourceValues(values)
  }

  private func remainingCapacity(now: Date) throws -> Int {
    var enumerationError: Error?
    guard let entries = files.enumerator(at: directory, includingPropertiesForKeys: nil,
      options: .skipsSubdirectoryDescendants, errorHandler: { _, error in
        enumerationError = error
        return false
      }) else {
      throw CocoaError(.fileReadUnknown)
    }

    var count = 0
    var bytes = 0
    for case let url as URL in entries where Self.isStoredImage(url) {
      if try isExpired(url, now: now), try removeIfUnused(url) { continue }

      let entry = try Self.openFile(url, flags: O_RDONLY | O_NONBLOCK)
      let size = try Self.regularFileSize(entry)
      count = min(count + 1, Self.maximumPendingImages)
      bytes += min(size, Self.maximumStoredBytes - bytes)
    }
    if let enumerationError { throw enumerationError }
    return count < Self.maximumPendingImages ? Self.maximumStoredBytes - bytes : 0
  }

  private static func isStoredImage(_ url: URL) -> Bool {
    let name = url.lastPathComponent
    if name.hasSuffix(".image") { return isToken(String(name.dropLast(".image".count))) }
    if name.hasPrefix("."), name.hasSuffix(".partial") {
      return isToken(String(name.dropFirst().dropLast(".partial".count)))
    }
    return false
  }

  private func removeIfUnused(_ url: URL) throws -> Bool {
    let image = try Self.openFile(url, flags: O_RDONLY | O_NONBLOCK)
    _ = try Self.regularFileSize(image)
    if flock(image.fileDescriptor, LOCK_EX | LOCK_NB) != 0 {
      let error = errno
      if error == EWOULDBLOCK { return false }
      throw POSIXError(POSIXErrorCode(rawValue: error) ?? .EIO)
    }
    try files.removeItem(at: url)
    withExtendedLifetime(image) {}
    return true
  }

  private func withDirectoryLock<T>(_ operation: () throws -> T) throws -> T {
    try files.createDirectory(at: directory, withIntermediateDirectories: true)
    let lock = try Self.openFile(directory.appendingPathComponent(".admission.lock"), flags: O_RDWR | O_CREAT)
    defer { try? lock.close() }
    _ = try Self.regularFileSize(lock)
    let deadline = DispatchTime.now() + .milliseconds(250)
    while flock(lock.fileDescriptor, LOCK_EX | LOCK_NB) != 0 {
      let error = errno
      guard (error == EWOULDBLOCK || error == EINTR), DispatchTime.now() < deadline else {
        throw POSIXError(POSIXErrorCode(rawValue: error) ?? .EIO)
      }
      Thread.sleep(forTimeInterval: 0.01)
    }
    return try operation()
  }

  private func isExpired(_ url: URL, now: Date) throws -> Bool {
    guard let modified = try url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else {
      return false
    }
    return now.timeIntervalSince(modified) >= Self.maximumAge
  }

  private func imageURL(_ token: String) -> URL {
    directory.appendingPathComponent("\(token).image")
  }

  private static func isToken(_ token: String) -> Bool {
    token == token.lowercased() && UUID(uuidString: token)?.uuidString.lowercased() == token
  }

  private static func openFile(_ url: URL, flags: Int32) throws -> FileHandle {
    let descriptor = url.withUnsafeFileSystemRepresentation { path in
      guard let path else { return Int32(-1) }
      return Darwin.open(path, flags | O_NOFOLLOW | O_CLOEXEC, mode_t(0o600))
    }
    guard descriptor >= 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
  }

  private static func regularFileSize(_ file: FileHandle) throws -> Int {
    var info = stat()
    guard fstat(file.fileDescriptor, &info) == 0 else {
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
    guard info.st_mode & S_IFMT == S_IFREG, let size = Int(exactly: info.st_size), size >= 0 else {
      throw CocoaError(.fileReadCorruptFile)
    }
    return size
  }
}
