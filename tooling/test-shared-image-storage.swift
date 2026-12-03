import Darwin
import Foundation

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
    print("Shared image storage: 6 groups passed")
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
