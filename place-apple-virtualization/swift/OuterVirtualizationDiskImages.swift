import CryptoKit
import Darwin
import Foundation

public struct OuterVirtualizationFileStamp: Codable, Sendable, Equatable {
  public let device: Int64
  public let inode: UInt64
  public let size: Int64
  public let modifiedNanoseconds: Int64
  public let changedNanoseconds: Int64
  public let bornNanoseconds: Int64
  public let allocatedBytes: UInt64

  public var identity: String { "\(device)-\(inode)" }

  public func sameContent(as other: OuterVirtualizationFileStamp) -> Bool {
    device == other.device && inode == other.inode && size == other.size
      && modifiedNanoseconds == other.modifiedNanoseconds
      && changedNanoseconds == other.changedNanoseconds
      && bornNanoseconds == other.bornNanoseconds
  }
}

private func outerNanoseconds(_ value: timespec) -> Int64 {
  Int64(value.tv_sec) * 1_000_000_000 + Int64(value.tv_nsec)
}

private func outerStampFromStat(_ info: stat) -> OuterVirtualizationFileStamp {
  OuterVirtualizationFileStamp(
    device: Int64(info.st_dev),
    inode: UInt64(info.st_ino),
    size: Int64(info.st_size),
    modifiedNanoseconds: outerNanoseconds(info.st_mtimespec),
    changedNanoseconds: outerNanoseconds(info.st_ctimespec),
    bornNanoseconds: outerNanoseconds(info.st_birthtimespec),
    allocatedBytes: UInt64(max(0, info.st_blocks)) * 512
  )
}

public enum OuterVirtualizationDiskImageError: Error, Sendable, Equatable {
  case notRegularFile
  case unreadable(Int32)
  case copyFailed(Int32)
  case changedWhileDigesting
}

public func outerVirtualizationFileStamp(of url: URL) throws -> OuterVirtualizationFileStamp {
  var info = stat()
  guard lstat(url.path, &info) == 0 else {
    throw OuterVirtualizationDiskImageError.unreadable(errno)
  }
  guard info.st_mode & S_IFMT == S_IFREG else {
    throw OuterVirtualizationDiskImageError.notRegularFile
  }
  return outerStampFromStat(info)
}

public func outerVirtualizationFreeBytes(at url: URL) throws -> UInt64 {
  var volume = statfs()
  guard statfs(url.path, &volume) == 0 else {
    throw OuterVirtualizationDiskImageError.unreadable(errno)
  }
  return UInt64(volume.f_bavail) * UInt64(volume.f_bsize)
}

private let outerDigestChunkBytes = 1_048_576

public func outerSha256Digest(of url: URL) throws -> String {
  let descriptor = Darwin.open(url.path, O_RDONLY | O_CLOEXEC)
  guard descriptor >= 0 else { throw OuterVirtualizationDiskImageError.unreadable(errno) }
  defer { Darwin.close(descriptor) }
  var info = stat()
  guard fstat(descriptor, &info) == 0 else {
    throw OuterVirtualizationDiskImageError.unreadable(errno)
  }
  guard info.st_mode & S_IFMT == S_IFREG else {
    throw OuterVirtualizationDiskImageError.notRegularFile
  }
  let size = info.st_size
  var hasher = SHA256()
  let zeros = [UInt8](repeating: 0, count: outerDigestChunkBytes)
  var buffer = [UInt8](repeating: 0, count: outerDigestChunkBytes)
  func hashZeros(_ count: off_t) {
    var remaining = count
    zeros.withUnsafeBufferPointer { pointer in
      while remaining > 0 {
        let take = Int(min(remaining, off_t(outerDigestChunkBytes)))
        hasher.update(bufferPointer: UnsafeRawBufferPointer(start: pointer.baseAddress, count: take))
        remaining -= off_t(take)
      }
    }
  }
  func hashData(from start: off_t, to end: off_t) throws {
    var offset = start
    while offset < end {
      let want = Int(min(end - offset, off_t(outerDigestChunkBytes)))
      let count = buffer.withUnsafeMutableBytes { pointer in
        pread(descriptor, pointer.baseAddress, want, offset)
      }
      guard count > 0 else { throw OuterVirtualizationDiskImageError.unreadable(errno) }
      buffer.withUnsafeBytes { pointer in
        hasher.update(bufferPointer: UnsafeRawBufferPointer(start: pointer.baseAddress, count: count))
      }
      offset += off_t(count)
    }
  }
  var offset: off_t = 0
  while offset < size {
    var dataStart = lseek(descriptor, offset, SEEK_DATA)
    if dataStart < 0 {
      dataStart = errno == ENXIO ? size : offset
    }
    dataStart = min(dataStart, size)
    hashZeros(dataStart - offset)
    offset = dataStart
    if offset >= size { break }
    var holeStart = lseek(descriptor, offset, SEEK_HOLE)
    if holeStart < 0 || holeStart <= offset { holeStart = size }
    holeStart = min(holeStart, size)
    try hashData(from: offset, to: holeStart)
    offset = holeStart
  }
  return "sha256:" + hasher.finalize().map { String(format: "%02x", $0) }.joined()
}

public func outerVirtualizationGrownDiskDigest(baseDigest: String, bytes: UInt64) -> String {
  let label = "outer.apple-virtualization.grown-disk.v1:\(baseDigest):\(bytes)"
  return "sha256:" + SHA256.hash(data: Data(label.utf8)).map { String(format: "%02x", $0) }.joined()
}

public struct OuterVirtualizationStagedDigest: Sendable {
  public let stamp: OuterVirtualizationFileStamp
  public let digest: String

  public var bytes: UInt64 { UInt64(max(0, stamp.size)) }
}

public func outerVirtualizationStagedDigest(of url: URL) throws -> OuterVirtualizationStagedDigest {
  let before = try outerVirtualizationFileStamp(of: url)
  let digest = try outerSha256Digest(of: url)
  let after = try outerVirtualizationFileStamp(of: url)
  guard after.sameContent(as: before) else {
    throw OuterVirtualizationDiskImageError.changedWhileDigesting
  }
  return OuterVirtualizationStagedDigest(stamp: after, digest: digest)
}

private let outerRememberedDigestSchemaVersion = "outer-virtualization-remembered-digest.v2"

private struct OuterVirtualizationRememberedDigest: Codable, Sendable {
  let schemaVersion: String
  let path: String
  let stamp: OuterVirtualizationFileStamp
  let digest: String
}

public struct OuterVirtualizationDigestMemo: Sendable {
  public let root: URL

  public init(privateStateRoot: URL) {
    root = privateStateRoot.appendingPathComponent("digests", isDirectory: true)
    dropStaleRecords()
  }

  private func recordURL(for stamp: OuterVirtualizationFileStamp) -> URL {
    root.appendingPathComponent("\(stamp.identity).json")
  }

  private func decodedRecord(at url: URL) -> OuterVirtualizationRememberedDigest? {
    guard
      let data = try? Data(contentsOf: url),
      let record = try? JSONDecoder().decode(OuterVirtualizationRememberedDigest.self, from: data),
      record.schemaVersion == outerRememberedDigestSchemaVersion,
      isOuterSha256Digest(record.digest)
    else {
      return nil
    }
    return record
  }

  private func dropStaleRecords() {
    guard
      let names = try? FileManager.default.contentsOfDirectory(atPath: root.path)
    else {
      return
    }
    for name in names {
      let url = root.appendingPathComponent(name)
      if let record = decodedRecord(at: url),
        let current = try? outerVirtualizationFileStamp(of: URL(fileURLWithPath: record.path)),
        current.sameContent(as: record.stamp)
      {
        continue
      }
      try? FileManager.default.removeItem(at: url)
    }
  }

  private func remembered(_ stamp: OuterVirtualizationFileStamp) -> String? {
    let url = recordURL(for: stamp)
    guard let record = decodedRecord(at: url), record.stamp.sameContent(as: stamp) else {
      try? FileManager.default.removeItem(at: url)
      return nil
    }
    return record.digest
  }

  private func record(_ stamp: OuterVirtualizationFileStamp, of url: URL, digest: String) {
    do {
      try FileManager.default.createDirectory(
        at: root,
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
      )
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys]
      let data = try encoder.encode(
        OuterVirtualizationRememberedDigest(
          schemaVersion: outerRememberedDigestSchemaVersion,
          path: url.path,
          stamp: stamp,
          digest: digest
        ))
      try data.write(to: recordURL(for: stamp), options: [.atomic])
    } catch {
      return
    }
  }

  public func digest(of url: URL) throws -> String {
    let before = try outerVirtualizationFileStamp(of: url)
    if let known = remembered(before) { return known }
    let digest = try outerSha256Digest(of: url)
    if let after = try? outerVirtualizationFileStamp(of: url), after.sameContent(as: before) {
      record(after, of: url, digest: digest)
    }
    return digest
  }

  public func remember(_ url: URL, digest: String) throws {
    record(try outerVirtualizationFileStamp(of: url), of: url, digest: digest)
  }

  public func remember(_ staged: OuterVirtualizationStagedDigest, at url: URL) {
    record(staged.stamp, of: url, digest: staged.digest)
  }
}

public enum OuterVirtualizationDiskCopyStrategy: String, Codable, Sendable {
  case clonefile
  case byteCopy = "byte_copy"
}

public struct OuterVirtualizationDiskCopy: Codable, Sendable, Equatable {
  public let strategy: OuterVirtualizationDiskCopyStrategy
  public let fallbackReason: String?
}

public func outerVirtualizationCloneDisk(
  from source: URL,
  to target: URL,
  beforeByteCopy: (UInt64) throws -> Void = { _ in }
) throws -> OuterVirtualizationDiskCopy {
  if clonefile(source.path, target.path, UInt32(CLONE_NOFOLLOW | CLONE_NOOWNERCOPY)) == 0 {
    return OuterVirtualizationDiskCopy(strategy: .clonefile, fallbackReason: nil)
  }
  let cloneError = errno
  guard cloneError == ENOTSUP || cloneError == EXDEV || cloneError == EPERM else {
    throw OuterVirtualizationDiskImageError.copyFailed(cloneError)
  }
  try beforeByteCopy(try outerVirtualizationFileStamp(of: source).allocatedBytes)
  guard copyfile(source.path, target.path, nil, copyfile_flags_t(COPYFILE_DATA | COPYFILE_EXCL)) == 0
  else {
    let copyError = errno
    try? FileManager.default.removeItem(at: target)
    throw OuterVirtualizationDiskImageError.copyFailed(copyError)
  }
  return OuterVirtualizationDiskCopy(
    strategy: .byteCopy,
    fallbackReason: String(cString: strerror(cloneError))
  )
}

public func outerVirtualizationFullSynchronize(_ url: URL) throws {
  let descriptor = Darwin.open(url.path, O_RDWR | O_CLOEXEC)
  guard descriptor >= 0 else { throw OuterVirtualizationDiskImageError.unreadable(errno) }
  defer { Darwin.close(descriptor) }
  if fcntl(descriptor, F_FULLFSYNC) != 0 {
    guard Darwin.fsync(descriptor) == 0 else {
      throw OuterVirtualizationDiskImageError.unreadable(errno)
    }
  }
}
