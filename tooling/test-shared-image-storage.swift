import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

private struct FixtureFailure: Error {
  let message: String
}

@main
struct SharedImageStorageTests {
  static func main() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    let time = Date(timeIntervalSince1970: 2_000_000_000)
    try checkPreviewLifetime(root: root, time: time)
    try checkCapacity(root: root, time: time)
    try checkConcurrentAdmission(root: root, time: time)
    try checkBusyStorage(root: root, time: time)
    try checkBusyPreviewRelease(root: root, time: time)
    try checkPublicationTime(root: root, time: time)
    try checkPendingImages(root: root, time: time)
    try checkForegroundCleanup(root: root, time: time)
    try checkRejectedFormat(root: root, time: time)
    try checkImageAdmission(root: root, time: time)
    print("Shared image storage: 10 groups passed")
  }

  private static func checkForegroundCleanup(root: URL, time: Date) throws {
    let files = FileManager.default
    let directory = root.appendingPathComponent("foreground-cleanup")
    let storage = SharedImageStorage(directory: directory)
    storage.pruneExpired(now: time)
    try require(!files.fileExists(atPath: directory.path), "startup without shares does not create storage")

    let source = root.appendingPathComponent("foreground-source")
    try Data([1]).write(to: source)
    let expiredAt = time.addingTimeInterval(-301)
    let fresh = try storeFile(source, in: storage, at: time)
    let pinned = try storeFile(source, in: storage, at: expiredAt)
    let pinnedURL = try storage.openForPreview(pinned, now: expiredAt)
    let expired = try storeFile(source, in: storage, at: expiredAt)
    let freshURL = directory.appendingPathComponent("\(fresh).image")
    let expiredURL = directory.appendingPathComponent("\(expired).image")
    let expiredPartial = directory.appendingPathComponent(".\(UUID().uuidString.lowercased()).partial")
    let freshPartial = directory.appendingPathComponent(".\(UUID().uuidString.lowercased()).partial")
    let unrelated = directory.appendingPathComponent("unrelated.image")
    try sizedFile(expiredPartial, bytes: 1, at: expiredAt)
    try sizedFile(freshPartial, bytes: 1, at: time)
    try sizedFile(unrelated, bytes: 1, at: expiredAt)

    let busyLock = try FileHandle(forUpdating: directory.appendingPathComponent(".admission.lock"))
    try require(flock(busyLock.fileDescriptor, LOCK_EX) == 0, "fixture holds the write lock")
    storage.pruneExpired(now: time)
    try require(files.fileExists(atPath: expiredURL.path), "cleanup defers while the share writer owns the lock")
    try busyLock.close()

    // Inspect the files directly so reading the chooser does not perform the cleanup.
    storage.pruneExpired(now: time)
    try require(!files.fileExists(atPath: expiredURL.path), "cleanup removes the expired share")
    try require(!files.fileExists(atPath: expiredPartial.path), "cleanup removes the expired staging file")
    try require(files.fileExists(atPath: freshURL.path), "cleanup preserves the fresh share")
    try require(files.fileExists(atPath: freshPartial.path), "cleanup preserves recent staging")
    try require(files.fileExists(atPath: pinnedURL.path), "cleanup preserves a preview already in use")
    let newPreview = try? storage.openForPreview(pinned, now: time)
    try require(newPreview == nil, "a pin must not allow a new preview after expiry")
    let directoryProtection = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey])
    let imageProtection = try pinnedURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
    try require(directoryProtection.isExcludedFromBackup == true, "the shared image directory must be excluded from backup")
    try require(imageProtection.isExcludedFromBackup == true, "published shares must retain backup exclusion")
    try require(files.fileExists(atPath: unrelated.path), "cleanup preserves unrelated files")
    try require(storage.remove(pinned), "the preview is deletable once released")
  }

  private static func checkImageAdmission(root: URL, time: Date) throws {
    try require(SharedImageStorage.admitsPixelDimensions(width: 8_000, height: 4_000), "accepts the source pixel budget")
    try require(!SharedImageStorage.admitsPixelDimensions(width: 8_001, height: 4_000), "rejects pixels over budget")
    try require(!SharedImageStorage.admitsPixelDimensions(width: Int.max, height: Int.max), "compares without overflow")
    try require(!SharedImageStorage.admitsPixelDimensions(width: 1, height: 0), "rejects a zero dimension")

    let fixture = root.appendingPathComponent("admission.png")
    guard let canvas = CGContext(
      data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ), let image = canvas.makeImage(),
      let destination = CGImageDestinationCreateWithURL(fixture as CFURL, UTType.png.identifier as CFString, 1, nil) else {
      throw FixtureFailure(message: "creates a regular PNG fixture")
    }
    CGImageDestinationAddImage(destination, image, nil)
    try require(CGImageDestinationFinalize(destination), "writes a regular PNG fixture")
    try require(SharedImageStorage.imageSourceForDecoding(at: fixture) != nil, "accepts detected PNG content")

    try Data("plain text".utf8).write(to: fixture)
    try require(SharedImageStorage.imageSourceForDecoding(at: fixture) == nil, "does not trust a PNG filename")
    let storage = SharedImageStorage(directory: root.appendingPathComponent("admission-stage"))
    let handle = try SharedImageStorage.openProviderImage(fixture)
    defer { try? handle.close() }
    do {
      _ = try storage.store(handle, clock: { time }, validate: { staged in
        guard SharedImageStorage.imageSourceForDecoding(at: staged) != nil else { throw CocoaError(.fileReadCorruptFile) }
      })
      throw FixtureFailure(message: "publishes only admitted images")
    } catch let error as CocoaError where error.code == .fileReadCorruptFile {}
    let pending = try storage.pendingImages(now: time)
    try require(pending.isEmpty, "leaves no pending image on rejection")
  }

  private static func checkRejectedFormat(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("invalid-format")
    let sourceURL = root.appendingPathComponent("unsupported")
    let payload = Data([1, 2, 3])
    try payload.write(to: sourceURL)
    let storage = SharedImageStorage(directory: directory)
    let source = try SharedImageStorage.openProviderImage(sourceURL)
    defer { try? source.close() }
    do {
      _ = try storage.store(source, clock: { time }, validate: { candidate in
        try require(try Data(contentsOf: candidate) == payload, "validation must see the complete copy")
        throw CocoaError(.fileReadCorruptFile)
      })
      throw FixtureFailure(message: "invalid data was published")
    } catch CocoaError.fileReadCorruptFile {}
    try require(try storage.pendingImages(now: time).isEmpty, "invalid data must never appear in the list")
    try require(try FileManager.default.contentsOfDirectory(atPath: directory.path) == [".admission.lock"],
      "rejecting the file must clean the incomplete write")
  }

  private static func checkPendingImages(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("pending")
    let source = root.appendingPathComponent("pending-source")
    try Data([18]).write(to: source)
    let storage = SharedImageStorage(directory: directory)
    let first = try storeFile(source, in: storage, at: time)
    let second = try storeFile(source, in: storage, at: time.addingTimeInterval(10))
    let partial = directory.appendingPathComponent(".20000000-0000-4000-8000-000000000000.partial")
    try Data([19]).write(to: partial)
    try FileManager.default.setAttributes([.modificationDate: time], ofItemAtPath: partial.path)
    let link = directory.appendingPathComponent("20000000-0000-4000-8000-000000000001.image")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: source)

    let received = try storage.pendingImages(now: time.addingTimeInterval(20))
    try require(received.map(\.token) == [second, first], "pending images must be newest first and completed")
    try require(received.last?.sharedAt == time, "pending image must retain its publication time")
    let preview = SharedImageStorage(directory: directory)
    let pinned = try preview.openForPreview(first, now: time)
    let next = try storage.pendingImages(now: time.addingTimeInterval(300))
    try require(next.map(\.token) == [second], "the image must be absent at its exact expiry")
    try require(FileManager.default.fileExists(atPath: partial.path), "listing must not remove another write")
    try require(FileManager.default.fileExists(atPath: pinned.path), "listing must preserve an active preview")
    try require(preview.remove(first), "closing the preview must release the temporary image")
    _ = try storage.pendingImages(now: time.addingTimeInterval(310))
    try require(!FileManager.default.fileExists(atPath: directory.appendingPathComponent("\(second).image").path),
      "listing must prune an expired image when no preview owns it")
  }

  private static func checkPreviewLifetime(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("previews")
    let sourceURL = root.appendingPathComponent("provider")
    let payload = Data([1, 2, 3, 4])
    try payload.write(to: sourceURL)
    let source = try SharedImageStorage.openProviderImage(sourceURL)
    defer { try? source.close() }
    try FileManager.default.removeItem(at: sourceURL)
    let writer = SharedImageStorage(directory: directory)
    let token = try writer.store(source, clock: { time })
    var preview: SharedImageStorage? = SharedImageStorage(directory: directory)
    guard let url = try preview?.openForPreview(token, now: time) else {
      throw FixtureFailure(message: "share did not open for preview")
    }

    try payload.write(to: sourceURL)
    let expired = time.addingTimeInterval(301)
    _ = try storeFile(sourceURL, in: writer, at: expired)
    try require(try Data(contentsOf: url) == payload, "a displayed preview was pruned")
    try require(!writer.remove(token), "another process was allowed to delete a held preview")
    preview = nil
    _ = try storeFile(sourceURL, in: writer, at: expired)
    try require(!FileManager.default.fileExists(atPath: url.path), "expired data survived after its preview closed")
  }

  private static func checkCapacity(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("capacity")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let fileManager = FileManager.default

    for index in 0..<3 {
      let token = "20000000-0000-4000-8000-00000000000\(index)"
      let name = index == 0 ? ".\(token).partial" : "\(token).image"
      try sizedFile(directory.appendingPathComponent(name), bytes: 21 * 1024 * 1024, at: time)
    }
    let larger = root.appendingPathComponent("2MiB")
    try sizedFile(larger, bytes: 2 * 1024 * 1024, at: time)
    let storage = SharedImageStorage(directory: directory)
    do {
      _ = try storeFile(larger, in: storage, at: time)
      throw FixtureFailure(message: "aggregate limit, including an incomplete write, was ignored")
    } catch CocoaError.fileWriteOutOfSpace {}
    let before = try fileManager.contentsOfDirectory(atPath: directory.path)
    try require(before.filter { $0.hasSuffix(".partial") }.count == 1, "rejection left another staging file")

    _ = try storeFile(larger, in: storage, at: time.addingTimeInterval(301))
    let after = try fileManager.contentsOfDirectory(atPath: directory.path)
    try require(after.filter { $0.hasSuffix(".image") }.count == 1, "expired pending data did not free capacity")
    try require(!after.contains(where: { $0.hasSuffix(".partial") }), "expired staging data survived")
  }

  private static func checkConcurrentAdmission(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("concurrent")
    let sourceURL = root.appendingPathComponent("short")
    try Data([7]).write(to: sourceURL)

    DispatchQueue.concurrentPerform(iterations: 8) { _ in
      let storage = SharedImageStorage(directory: directory)
      _ = try? storeFile(sourceURL, in: storage, at: time)
    }
    let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    try require(names.filter { $0.hasSuffix(".image") }.count == 4, "concurrent admissions exceeded or failed to reach the count limit")
    try require(!names.contains(where: { $0.hasSuffix(".partial") }), "concurrent writes left staging files")
  }

  private static func checkBusyStorage(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("busy")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let lockURL = directory.appendingPathComponent(".admission.lock")
    try Data().write(to: lockURL)
    let lock = try FileHandle(forUpdating: lockURL)
    defer { try? lock.close() }
    try require(flock(lock.fileDescriptor, LOCK_EX) == 0, "could not lock the busy-store fixture")
    let sourceURL = root.appendingPathComponent("busy-source")
    try Data([8]).write(to: sourceURL)
    let started = DispatchTime.now()
    do {
      _ = try storeFile(sourceURL, in: SharedImageStorage(directory: directory), at: time)
      throw FixtureFailure(message: "admission ignored an existing lock")
    } catch let error as POSIXError where error.code == .EWOULDBLOCK {}
    try require(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds < 2_000_000_000,
      "admission waited indefinitely for a busy store")
    try require(try FileManager.default.contentsOfDirectory(atPath: directory.path) == [".admission.lock"],
      "admission failure wrote an image")
  }

  private static func checkBusyPreviewRelease(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("busy-preview")
    let sourceURL = root.appendingPathComponent("busy-preview-source")
    try Data([9]).write(to: sourceURL)
    let writer = SharedImageStorage(directory: directory)
    let host = SharedImageStorage(directory: directory)
    let token = try storeFile(sourceURL, in: writer, at: time)
    let url = try host.openForPreview(token, now: time)
    let lock = try FileHandle(forUpdating: directory.appendingPathComponent(".admission.lock"))
    try require(flock(lock.fileDescriptor, LOCK_EX) == 0, "could not lock the preview fixture")
    try require(!host.remove(token), "preview unexpectedly unlinked during admission")
    try lock.close()
    _ = try storeFile(sourceURL, in: writer, at: time.addingTimeInterval(301))
    try require(!FileManager.default.fileExists(atPath: url.path), "busy cleanup kept an unused preview pinned")
  }

  private static func checkPublicationTime(root: URL, time: Date) throws {
    let directory = root.appendingPathComponent("publication")
    let sourceURL = root.appendingPathComponent("publication-source")
    try Data([10]).write(to: sourceURL)
    let storage = SharedImageStorage(directory: directory)
    let source = try SharedImageStorage.openProviderImage(sourceURL)
    defer { try? source.close() }
    let published = time.addingTimeInterval(301)
    var timestamps = [time, published]
    let token = try storage.store(source, clock: { timestamps.removeFirst() })
    _ = try storage.openForPreview(token, now: published)
  }

  private static func storeFile(_ url: URL, in storage: SharedImageStorage, at time: Date) throws -> String {
    let source = try SharedImageStorage.openProviderImage(url)
    defer { try? source.close() }
    return try storage.store(source, clock: { time })
  }

  private static func sizedFile(_ url: URL, bytes: UInt64, at time: Date) throws {
    try Data().write(to: url)
    let file = try FileHandle(forWritingTo: url)
    try file.truncate(atOffset: bytes)
    try file.close()
    try FileManager.default.setAttributes([.modificationDate: time], ofItemAtPath: url.path)
  }

  private static func require(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
    guard try condition() else { throw FixtureFailure(message: message) }
  }
}
