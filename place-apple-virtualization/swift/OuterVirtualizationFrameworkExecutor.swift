import CryptoKit
import Darwin
import Foundation
import Security
import Virtualization

public enum OuterVirtualizationControllerError: Error, Sendable, Equatable {
  case refused(OuterVirtualizationBrokerRefusalCode, String, Bool)
  case failed(String)
}

@MainActor
public protocol OuterVirtualizationMachineControlling: AnyObject {
  func execute(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async throws -> OuterVirtualizationBrokerResult
}

public final class OuterVirtualizationFrameworkExecutor:
  OuterVirtualizationBrokerOperationExecutor,
  @unchecked Sendable
{
  private let controller: any OuterVirtualizationMachineControlling

  public init(controller: any OuterVirtualizationMachineControlling) {
    self.controller = controller
  }

  public func execute(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async -> OuterVirtualizationBrokerResult {
    do {
      return try await controller.execute(request, at: nowEpochMs)
    } catch let OuterVirtualizationControllerError.refused(code, message, retryable) {
      return .refused(code, message: message, retryable: retryable)
    } catch let OuterVirtualizationControllerError.failed(message) {
      return .failed(.brokerOperationFailed, message: message)
    } catch {
      let nsError = error as NSError
      return .failed(
        .brokerOperationFailed,
        message:
          "Apple Virtualization broker operation failed. [\(nsError.domain) \(nsError.code)]"
      )
    }
  }
}

public enum OuterVirtualizationPersistedState: String, Codable, Sendable {
  case allocated
  case ready
  case active
  case quiesced
  case recovering
}

public struct OuterVirtualizationPersistedPlace: Codable, Sendable, Equatable {
  public let schemaVersion: String
  public let placeId: String
  public let workId: String
  public let generation: Int
  public let fence: Int
  public let logicalMachineIdentity: String
  public let guestKind: OuterVirtualizationGuestKind
  public let platformMachineIdentifier: String
  public let diskGeneration: Int
  public let diskStateDigest: String
  public let writableDiskFileName: String
  public let restoreImageDigest: String
  public let hardwareModelDigest: String
  public let auxiliaryStorageDigest: String
  public let runtimeArtifactDigest: String
  public let restoreCompatibilityFingerprint: String
  public let execServerChannel: OuterVirtualizationExecServerChannelBinding
  public let activeRuntimeRef: String?
  public let state: OuterVirtualizationPersistedState
  public let cpuCount: Int?
  public let memoryBytes: UInt64?
  public let networkMode: OuterVirtualizationNetworkMode?
  public let diskCopy: OuterVirtualizationDiskCopy?
  public let restoreRef: String?

  public var effectiveNetworkMode: OuterVirtualizationNetworkMode {
    networkMode ?? OuterVirtualizationNetworkMode.none
  }

  public init(
    schemaVersion: String = "outer-virtualization-persisted-place.v1",
    placeId: String,
    workId: String,
    generation: Int,
    fence: Int,
    logicalMachineIdentity: String,
    guestKind: OuterVirtualizationGuestKind,
    platformMachineIdentifier: String,
    diskGeneration: Int,
    diskStateDigest: String,
    writableDiskFileName: String,
    restoreImageDigest: String,
    hardwareModelDigest: String,
    auxiliaryStorageDigest: String,
    runtimeArtifactDigest: String,
    restoreCompatibilityFingerprint: String,
    execServerChannel: OuterVirtualizationExecServerChannelBinding,
    activeRuntimeRef: String?,
    state: OuterVirtualizationPersistedState,
    cpuCount: Int? = nil,
    memoryBytes: UInt64? = nil,
    networkMode: OuterVirtualizationNetworkMode? = nil,
    diskCopy: OuterVirtualizationDiskCopy? = nil,
    restoreRef: String? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.placeId = placeId
    self.workId = workId
    self.generation = generation
    self.fence = fence
    self.logicalMachineIdentity = logicalMachineIdentity
    self.guestKind = guestKind
    self.platformMachineIdentifier = platformMachineIdentifier
    self.diskGeneration = diskGeneration
    self.diskStateDigest = diskStateDigest
    self.writableDiskFileName = writableDiskFileName
    self.restoreImageDigest = restoreImageDigest
    self.hardwareModelDigest = hardwareModelDigest
    self.auxiliaryStorageDigest = auxiliaryStorageDigest
    self.runtimeArtifactDigest = runtimeArtifactDigest
    self.restoreCompatibilityFingerprint = restoreCompatibilityFingerprint
    self.execServerChannel = execServerChannel
    self.activeRuntimeRef = activeRuntimeRef
    self.state = state
    self.cpuCount = cpuCount
    self.memoryBytes = memoryBytes
    self.networkMode = networkMode
    self.diskCopy = diskCopy
    self.restoreRef = restoreRef
  }
}

public func outerVirtualizationMACAddress(machineIdentity: String) -> String {
  var bytes = Array(
    SHA256.hash(data: Data("outer.apple-virtualization.mac:\(machineIdentity)".utf8)).prefix(6))
  bytes[0] = (bytes[0] & 0xFC) | 0x02
  return bytes.map { String(format: "%02x", $0) }.joined(separator: ":")
}

public func outerVirtualizationNetworkDevices(
  mode: OuterVirtualizationNetworkMode,
  machineIdentity: String,
  card: (card: OuterVirtualizationNetworkCard, placeRoot: URL)? = nil
) throws -> [VZNetworkDeviceConfiguration] {
  switch mode {
  case .none:
    guard let card else { return [] }
    return [
      try outerVirtualizationNetworkCardDevice(card: card.card, placeRoot: card.placeRoot)
    ]
  case .nat:
    guard
      let macAddress = VZMACAddress(
        string: outerVirtualizationMACAddress(machineIdentity: machineIdentity))
    else {
      throw OuterVirtualizationControllerError.refused(
        .networkModeUnavailable,
        "Apple Virtualization could not derive the place network address.",
        false
      )
    }
    let network = VZVirtioNetworkDeviceConfiguration()
    network.attachment = VZNATNetworkDeviceAttachment()
    network.macAddress = macAddress
    return [network]
  }
}

public func outerVirtualizationDiskCachingMode(
  guestKind: OuterVirtualizationGuestKind
) -> VZDiskImageCachingMode {
  .cached
}

func outerAllocatedPlaces(
  in root: URL,
  read: (URL) throws -> OuterVirtualizationPersistedPlace
) throws -> [OuterVirtualizationPersistedPlace] {
  guard FileManager.default.fileExists(atPath: root.path) else { return [] }
  let candidates: [URL]
  do {
    candidates = try FileManager.default.contentsOfDirectory(
      at: root,
      includingPropertiesForKeys: [.isDirectoryKey],
      options: [.skipsHiddenFiles]
    )
  } catch {
    guard FileManager.default.fileExists(atPath: root.path) else { return [] }
    throw OuterVirtualizationControllerError.failed(
      "Apple Virtualization could not list allocated places to account host capacity."
    )
  }
  var places: [OuterVirtualizationPersistedPlace] = []
  for candidate in candidates {
    let manifestURL = candidate.appendingPathComponent("place.json")
    let values: URLResourceValues
    do {
      values = try candidate.resourceValues(forKeys: [.isDirectoryKey])
    } catch {
      guard FileManager.default.fileExists(atPath: candidate.path) else { continue }
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization could not inspect an allocated place to account host capacity."
      )
    }
    guard
      values.isDirectory == true,
      FileManager.default.fileExists(atPath: manifestURL.path)
    else { continue }
    do {
      places.append(try read(manifestURL))
    } catch {
      guard FileManager.default.fileExists(atPath: manifestURL.path) else { continue }
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization could not read an allocated place's manifest to account host capacity."
      )
    }
  }
  return places
}

public struct OuterVirtualizationPlaceSize: Sendable, Equatable {
  public let cpuCount: Int
  public let memoryBytes: UInt64

  public init(cpuCount: Int, memoryBytes: UInt64) {
    self.cpuCount = cpuCount
    self.memoryBytes = memoryBytes
  }
}

/// Where a private generation's initial disk bytes come from.
private enum OuterVirtualizationGenerationSource {
  /// The authorized template base disk, grown to the committed writable size.
  case template
  case packCache(disk: URL)
}

private struct OuterVirtualizationLivePlace {
  var persisted: OuterVirtualizationPersistedPlace
  var virtualMachine: VZVirtualMachine?
  var machineConfiguration: VZVirtualMachineConfiguration? = nil
}

private let outerVirtualizationDiskWatchNanoseconds: UInt64 = 5_000_000_000
private let outerVirtualizationDiskResumeMarginBytes: UInt64 = 1_073_741_824
private let outerVirtualizationExecServerChannelSettleNanoseconds: UInt64 = 300_000_000

func outerSanitizedFailure(_ context: String, _ error: any Error) -> OuterVirtualizationControllerError {
  let nsError = error as NSError
  return .failed("\(context) [\(nsError.domain) \(nsError.code)]")
}

private enum OuterVirtualizationStagedSeal: Sendable {
  case hashing
  case hashed(disk: OuterVirtualizationStagedDigest, machineState: OuterVirtualizationStagedDigest?)
  case unverified
}

private enum OuterVirtualizationOptionalReplacement<Value> {
  case keep
  case set(Value?)
}

@MainActor
public final class OuterVirtualizationMachineController:
  OuterVirtualizationMachineControlling
{
  private let configuration: OuterVirtualizationValidatedStartupConfiguration
  private let digests: OuterVirtualizationDigestMemo
  private var places: [String: OuterVirtualizationLivePlace] = [:]
  private var stagedSeals: [String: OuterVirtualizationStagedSeal] = [:]
  private var runLocks: [String: Int32] = [:]
  private var diskPausedPlaces: Set<String> = []
  private var diskWatch: Task<Void, Never>? = nil
  private let execServerDial: OuterVirtualizationExecServerDialListener?

  public init(configuration: OuterVirtualizationValidatedStartupConfiguration) {
    self.configuration = configuration
    self.execServerDial = configuration.execServerDial.map {
      OuterVirtualizationExecServerDialListener(dial: $0)
    }
    self.digests = OuterVirtualizationDigestMemo(
      privateStateRoot: configuration.privateStateRoot)
  }

  public func execute(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async throws -> OuterVirtualizationBrokerResult {
    if request.operation.tag != .release && request.operation.tag != .observe
      && request.operation.tag != .sample
    {
      guard configuration.networkModes.contains(request.machine.requestedNetworkMode) else {
        throw OuterVirtualizationControllerError.refused(
          .networkModeUnavailable,
          "Apple Virtualization broker was not started with the requested place network mode.",
          false
        )
      }
    }
    if request.operation.tag != .preflight && request.operation.tag != .allocate {
      _ = try loadPlace(for: request)
    }
    switch request.operation.tag {
    case .preflight:
      return try preflight(request, at: nowEpochMs)
    case .allocate:
      return try allocate(request, at: nowEpochMs)
    case .preparePlace:
      return try await startEnvironment(request, at: nowEpochMs)
    case .quiesce:
      return try await quiesce(request, at: nowEpochMs)
    case .handoff:
      return try handoff(request, at: nowEpochMs)
    case .observe:
      return try observe(request, at: nowEpochMs)
    case .sample:
      return try sample(request, at: nowEpochMs)
    case .release:
      return try await release(request, at: nowEpochMs)
    case .recover:
      return try recover(request, at: nowEpochMs)
    case .exportPackCache:
      return try exportPackCache(request, at: nowEpochMs)
    case .saveMachine:
      return try await saveMachine(request, at: nowEpochMs)
    case .sealPackCache:
      return try sealPackCache(request, at: nowEpochMs)
    case .attachShares:
      return try attachShares(request, at: nowEpochMs)
    case .releaseShares:
      return try releaseShares(request, at: nowEpochMs)
    }
  }

  private func preflight(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    guard ProcessInfo.processInfo.processorCount >= configuration.capacity.cpuCount else {
      throw OuterVirtualizationControllerError.refused(
        .capacityExhausted,
        "Apple Virtualization host CPU capacity is insufficient.",
        true
      )
    }
    guard
      configuration.capacity.memoryBytes <= VZVirtualMachineConfiguration.maximumAllowedMemorySize
    else {
      throw OuterVirtualizationControllerError.refused(
        .capacityExhausted,
        "Apple Virtualization host memory capacity is insufficient.",
        true
      )
    }
    guard hasVirtualizationEntitlement() else {
      throw OuterVirtualizationControllerError.refused(
        .entitlementMissing,
        "Apple Virtualization helper entitlement is unavailable.",
        false
      )
    }
    let virtualMachineConfiguration = try makeVirtualMachineConfiguration(for: request)
    do {
      try virtualMachineConfiguration.validate()
      try virtualMachineConfiguration.validateSaveRestoreSupport()
    } catch {
      throw OuterVirtualizationControllerError.refused(
        .frameworkUnavailable,
        "Apple Virtualization framework rejected the authorized guest profile.",
        false
      )
    }
    return accepted(request, state: .allocated, at: nowEpochMs)
  }

  private func allocate(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    try withCapacityLock {
      try allocateWithCapacityLock(request, at: nowEpochMs)
    }
  }

  private func allocateWithCapacityLock(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    if let existing = try loadPlace(for: request) {
      places[placeKey(for: request)] = existing
      return accepted(request, state: state(existing.persisted.state), at: nowEpochMs)
    }
    try requireGenerationCapacity()
    if let packCacheRef = request.operation.packCacheRef {
      guard outerVirtualizationPackCacheEntryRefIsValid(packCacheRef) else {
        throw invalidLifecycle()
      }
      return try materializeGeneration(
        request,
        source: .packCache(
          disk: packCacheRoot()
            .appendingPathComponent(packCacheRef, isDirectory: true)
            .appendingPathComponent("disk.img")
        ),
        restoreRef: request.operation.restoreMachine == true ? packCacheRef : nil,
        at: nowEpochMs
      )
    }
    return try materializeGeneration(request, source: .template, restoreRef: nil, at: nowEpochMs)
  }

  private func saveMachine(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    let persisted = place.persisted
    guard
      configuration.machineSaveScope != nil,
      let stagingRef = request.operation.packCacheRef,
      outerVirtualizationPackCacheStagingRefIsValid(stagingRef),
      persisted.state == .active,
      persisted.activeRuntimeRef == request.operation.runtimeReference,
      let virtualMachine = place.virtualMachine,
      virtualMachine.state == .running,
      let machineConfiguration = place.machineConfiguration
    else {
      throw invalidLifecycle()
    }
    do {
      try machineConfiguration.validateSaveRestoreSupport()
    } catch {
      throw OuterVirtualizationControllerError.refused(
        .frameworkUnavailable,
        "Apple Virtualization cannot save this VM's memory.",
        false
      )
    }
    let stagingRoot = packCacheRoot().appendingPathComponent(stagingRef, isDirectory: true)
    try FileManager.default.createDirectory(
      at: packCacheRoot(),
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    guard !FileManager.default.fileExists(atPath: stagingRoot.path) else {
      throw OuterVirtualizationControllerError.refused(
        .foreignDiskStatePairing,
        "Apple Virtualization machine save staging slot is already occupied.",
        false
      )
    }
    try FileManager.default.createDirectory(
      at: stagingRoot,
      withIntermediateDirectories: false,
      attributes: [.posixPermissions: 0o700]
    )
    try? await Task.sleep(nanoseconds: outerVirtualizationExecServerChannelSettleNanoseconds)
    do {
      try await virtualMachine.pause()
      let stateURL = stagingRoot.appendingPathComponent("machine.vzsave")
      let stagedDisk = stagingRoot.appendingPathComponent("disk.img")
      try await virtualMachine.saveMachineStateTo(url: stateURL)
      try outerVirtualizationFullSynchronize(diskURL(for: persisted))
      _ = try cloneDisk(from: diskURL(for: persisted), to: stagedDisk)
      try stageAuxiliaryStorage(for: persisted, in: stagingRoot)
      try Data(persisted.platformMachineIdentifier.utf8).write(
        to: stagingRoot.appendingPathComponent("machine-identifier"),
        options: [.atomic]
      )
      try await virtualMachine.resume()
      try outerVirtualizationFullSynchronize(stagedDisk)
      try outerVirtualizationFullSynchronize(stateURL)
      let diskBytes = UInt64(try outerVirtualizationFileStamp(of: stagedDisk).size)
      let stateBytes = UInt64(try outerVirtualizationFileStamp(of: stateURL).size)
      guard diskBytes == configuration.capacity.writableDiskBytes, stateBytes > 0 else {
        throw OuterVirtualizationControllerError.refused(
          .foreignDiskStatePairing,
          "Apple Virtualization saved machine does not match the committed writable size.",
          false
        )
      }
      try synchronizeDirectory(stagingRoot)
      sealInBackground(stagingRef, disk: stagedDisk, machineState: stateURL)
      return accepted(request, state: .active, at: nowEpochMs)
    } catch {
      if virtualMachine.state == .paused {
        try? await virtualMachine.resume()
      }
      try? FileManager.default.removeItem(at: stagingRoot)
      if let controllerError = error as? OuterVirtualizationControllerError {
        throw controllerError
      }
      throw OuterVirtualizationControllerError.failed(
        outerVirtualizationErrorDetail(
          "Apple Virtualization could not save this VM's memory", error,
          privateStateRoot: configuration.privateStateRoot))
    }
  }

  private func sealInBackground(_ stagingRef: String, disk: URL, machineState: URL?) {
    stagedSeals[stagingRef] = .hashing
    Task.detached { [weak self] in
      let outcome: OuterVirtualizationStagedSeal
      do {
        outcome = .hashed(
          disk: try outerVirtualizationStagedDigest(of: disk),
          machineState: try machineState.map(outerVirtualizationStagedDigest(of:))
        )
      } catch {
        outcome = .unverified
      }
      await self?.finishSeal(stagingRef, outcome)
    }
  }

  private func finishSeal(_ stagingRef: String, _ outcome: OuterVirtualizationStagedSeal) {
    guard case .hashing = stagedSeals[stagingRef] else { return }
    stagedSeals[stagingRef] = outcome
  }

  private func sealPackCache(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    guard
      let stagingRef = request.operation.packCacheRef,
      let publishedRef = request.operation.publishedRef,
      let seal = stagedSeals[stagingRef]
    else {
      throw invalidLifecycle()
    }
    switch seal {
    case .hashing:
      return accepted(request, state: observedState(place), at: nowEpochMs)
    case .unverified:
      stagedSeals[stagingRef] = nil
      throw OuterVirtualizationControllerError.refused(
        .foreignDiskStatePairing,
        "Apple Virtualization could not verify the files it staged for the pack cache.",
        false
      )
    case .hashed(let disk, let machineState):
      stagedSeals[stagingRef] = nil
      digests.remember(
        disk,
        at: packCacheRoot()
          .appendingPathComponent(publishedRef, isDirectory: true)
          .appendingPathComponent("disk.img")
      )
      return accepted(
        request,
        state: observedState(place),
        at: nowEpochMs,
        packCacheDisk: OuterVirtualizationPackCacheDisk(
          diskStateDigest: disk.digest,
          bytes: disk.bytes
        ),
        machineState: machineState.map {
          OuterVirtualizationMachineState(machineStateDigest: $0.digest, bytes: $0.bytes)
        }
      )
    }
  }

  private func attachShares(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    guard
      place.persisted.state == .active,
      place.persisted.activeRuntimeRef == request.operation.runtimeReference,
      let virtualMachine = place.virtualMachine,
      virtualMachine.state == .running
    else {
      throw invalidLifecycle()
    }
    let devices = virtualMachine.directorySharingDevices.compactMap { $0 as? VZVirtioFileSystemDevice }
    let tag = outerVirtualizationShareDeviceTag(request.operation.shareDevice ?? 0)
    guard let device = devices.first(where: { $0.tag == tag }),
      let current = device.share as? VZMultipleDirectoryShare,
      current.directories.isEmpty
    else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization has no unused share device for these directories.")
    }
    let directories = request.operation.sharedDirectories ?? configuration.sharedDirectories
    if request.operation.shareDevice != nil {
      let held = Set(devices.flatMap { device -> [String] in
        guard let share = device.share as? VZMultipleDirectoryShare else { return [] }
        return share.directories.values.map(\.url.path)
      })
      do {
        guard !directories.isEmpty, directories.count <= 1024,
          Set(directories.map(\.name)).count == directories.count,
          Set(directories.map(\.hostPath)).count == directories.count,
          directories.allSatisfy({ !held.contains($0.hostPath) })
        else { throw OuterVirtualizationBrokerStartupError.invalidSharedDirectory }
        for directory in directories { try directory.validate() }
      } catch {
        throw OuterVirtualizationControllerError.failed(
          "Apple Virtualization cannot share these directories with the running VM.")
      }
    }
    device.share = configuredShare(directories)
    return accepted(request, state: .active, at: nowEpochMs)
  }

  private func releaseShares(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    guard
      place.persisted.state == .active,
      place.persisted.activeRuntimeRef == request.operation.runtimeReference,
      let virtualMachine = place.virtualMachine,
      virtualMachine.state == .running,
      let index = request.operation.shareDevice
    else {
      throw invalidLifecycle()
    }
    let tag = outerVirtualizationShareDeviceTag(index)
    guard
      index > 0,
      let device = virtualMachine.directorySharingDevices
        .compactMap({ $0 as? VZVirtioFileSystemDevice })
        .first(where: { $0.tag == tag })
    else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization has no share device to release.")
    }
    device.share = configuredShare([])
    return accepted(request, state: .active, at: nowEpochMs)
  }

  private func restoreMachine(_ virtualMachine: VZVirtualMachine, from restoreRef: String) async throws {
    guard outerVirtualizationPackCacheEntryRefIsValid(restoreRef) else { throw invalidLifecycle() }
    let stateURL = packCacheRoot()
      .appendingPathComponent(restoreRef, isDirectory: true)
      .appendingPathComponent("machine.vzsave")
    do {
      try await virtualMachine.restoreMachineStateFrom(url: stateURL)
    } catch {
      guard outerVirtualizationRestoreRefusedWhileLocked(error) else {
        throw restoreRefusal("Apple Virtualization could not restore the saved VM memory", error)
      }
      throw restoreRefusal(
        "This Mac is locked, so Apple Virtualization could not open the saved VM memory", error,
        retryable: true)
    }
    do {
      try await virtualMachine.resume()
    } catch {
      throw restoreRefusal("Apple Virtualization restored the saved VM memory but could not resume it", error)
    }
  }

  private func restoreRefusal(
    _ context: String,
    _ error: any Error,
    retryable: Bool = false
  ) -> OuterVirtualizationControllerError {
    .refused(
      .machineRestoreFailed,
      outerVirtualizationErrorDetail(context, error, privateStateRoot: configuration.privateStateRoot),
      retryable
    )
  }

  private func savedMachineIdentifier(in slot: URL) throws -> String {
    guard
      let data = try? Data(contentsOf: slot.appendingPathComponent("machine-identifier")),
      let value = String(data: data, encoding: .utf8),
      let decoded = Data(base64Encoded: value),
      machineIdentifierIsValid(decoded)
    else {
      throw OuterVirtualizationControllerError.refused(
        .machineRestoreFailed,
        "Apple Virtualization saved VM has no readable machine identifier.",
        false
      )
    }
    return value
  }

  private func machineIdentifierIsValid(_ data: Data) -> Bool {
    switch configuration.guestProfile.platform {
    case .linux:
      VZGenericMachineIdentifier(dataRepresentation: data) != nil
    case .macos:
      VZMacMachineIdentifier(dataRepresentation: data) != nil
    }
  }

  private func freshMachineIdentifier() -> String {
    switch configuration.guestProfile.platform {
    case .linux:
      VZGenericMachineIdentifier().dataRepresentation.base64EncodedString()
    case .macos:
      VZMacMachineIdentifier().dataRepresentation.base64EncodedString()
    }
  }

  private func stageAuxiliaryStorage(
    for persisted: OuterVirtualizationPersistedPlace,
    in stagingRoot: URL
  ) throws {
    guard case .macos = configuration.guestProfile.platform else { return }
    _ = try cloneDisk(
      from: placeRoot(for: persisted)
        .appendingPathComponent(outerVirtualizationMacAuxiliaryStorageFileName),
      to: stagingRoot.appendingPathComponent(outerVirtualizationMacAuxiliaryStorageFileName)
    )
  }

  private func exportPackCache(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    let persisted = place.persisted
    guard
      let stagingRef = request.operation.packCacheRef,
      outerVirtualizationPackCacheStagingRefIsValid(stagingRef),
      persisted.state == .active,
      persisted.activeRuntimeRef == request.operation.runtimeReference,
      persisted.diskGeneration == 1,
      persisted.diskStateDigest == request.machine.diskStateDigest
    else {
      throw invalidLifecycle()
    }
    let cacheRoot = packCacheRoot()
    try FileManager.default.createDirectory(
      at: cacheRoot,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    let stagingRoot = cacheRoot.appendingPathComponent(stagingRef, isDirectory: true)
    guard !FileManager.default.fileExists(atPath: stagingRoot.path) else {
      throw OuterVirtualizationControllerError.refused(
        .foreignDiskStatePairing,
        "Apple Virtualization pack cache staging slot is already occupied.",
        false
      )
    }
    try FileManager.default.createDirectory(
      at: stagingRoot,
      withIntermediateDirectories: false,
      attributes: [.posixPermissions: 0o700]
    )
    do {
      let stagedDisk = stagingRoot.appendingPathComponent("disk.img")
      try outerVirtualizationFullSynchronize(diskURL(for: persisted))
      _ = try cloneDisk(from: diskURL(for: persisted), to: stagedDisk)
      try stageAuxiliaryStorage(for: persisted, in: stagingRoot)
      try outerVirtualizationFullSynchronize(stagedDisk)
      let attributes = try FileManager.default.attributesOfItem(atPath: stagedDisk.path)
      guard
        attributes[.type] as? FileAttributeType == .typeRegular,
        let size = attributes[.size] as? NSNumber,
        size.uint64Value == configuration.capacity.writableDiskBytes
      else {
        throw OuterVirtualizationControllerError.refused(
          .foreignDiskStatePairing,
          "Apple Virtualization exported pack cache disk does not match the committed writable size.",
          false
        )
      }
      try synchronizeDirectory(stagingRoot)
      sealInBackground(stagingRef, disk: stagedDisk, machineState: nil)
      return accepted(request, state: observedState(place), at: nowEpochMs)
    } catch {
      try? FileManager.default.removeItem(at: stagingRoot)
      throw error
    }
  }

  private func requireFreeDisk(beyond bytes: UInt64) throws {
    let available = try outerVirtualizationFreeBytes(at: configuration.privateStateRoot)
    let floor = configuration.capacity.minimumFreeDiskBytes
    guard available >= bytes, available - bytes >= floor else {
      throw OuterVirtualizationControllerError.refused(
        .capacityExhausted,
        "Apple Virtualization needs \(bytes + floor) free bytes on the host disk (\(bytes) for the VM disk and \(floor) kept free) and has \(available).",
        true
      )
    }
  }

  private func requireGenerationCapacity() throws {
    let allocated = try allocatedPlaceSizes()
    try requireFreeDisk(beyond: 0)
    guard let budget = configuration.capacity.hostMemoryBudgetBytes else { return }
    let reserved = allocated.reduce(UInt64(0)) { total, size in
      total.addingReportingOverflow(size.memoryBytes).partialValue
    }
    guard
      reserved <= budget,
      configuration.capacity.memoryBytes <= budget - reserved
    else {
      throw OuterVirtualizationControllerError.refused(
        .capacityExhausted,
        "Apple Virtualization host memory budget is exhausted.",
        true
      )
    }
  }

  var sessionSize: OuterVirtualizationPlaceSize {
    OuterVirtualizationPlaceSize(
      cpuCount: configuration.capacity.cpuCount,
      memoryBytes: configuration.capacity.memoryBytes
    )
  }

  var legacyPlaceSize: OuterVirtualizationPlaceSize {
    OuterVirtualizationPlaceSize(
      cpuCount: configuration.capacity.defaultPlaceCpuCount
        ?? configuration.capacity.cpuCount,
      memoryBytes: configuration.capacity.defaultPlaceMemoryBytes
        ?? configuration.capacity.memoryBytes
    )
  }

  func placeSize(
    for persisted: OuterVirtualizationPersistedPlace?
  ) -> OuterVirtualizationPlaceSize {
    guard let persisted else { return sessionSize }
    guard let cpuCount = persisted.cpuCount, let memoryBytes = persisted.memoryBytes else {
      return legacyPlaceSize
    }
    return OuterVirtualizationPlaceSize(cpuCount: cpuCount, memoryBytes: memoryBytes)
  }

  private func requireSessionSize(
    _ persisted: OuterVirtualizationPersistedPlace
  ) throws {
    guard placeSize(for: persisted) == sessionSize else {
      throw OuterVirtualizationControllerError.refused(
        .restoreImageIncompatible,
        "Apple Virtualization place was allocated at a different VM size than this session requests.",
        false
      )
    }
  }

  private func materializeGeneration(
    _ request: OuterVirtualizationBrokerRequest,
    source: OuterVirtualizationGenerationSource,
    restoreRef: String?,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let profile = configuration.guestProfile
    let authorizedBaseDiskDigest = try digests.digest(of: profile.baseDisk)
    guard
      request.machine.restoreImageDigest == authorizedBaseDiskDigest,
      authorizedBaseDiskDigest == profile.baseDiskDigest
    else {
      throw OuterVirtualizationControllerError.refused(
        .restoreImageIncompatible,
        "Apple Virtualization base disk does not match the authorized guest template.",
        false
      )
    }
    let finalRoot = placeRoot(for: request.place)
    let temporaryRoot = configuration.privateStateRoot
      .appendingPathComponent(".allocate-\(UUID().uuidString)", isDirectory: true)
    do {
      try FileManager.default.createDirectory(
        at: temporaryRoot,
        withIntermediateDirectories: false,
        attributes: [.posixPermissions: 0o700]
      )
      let diskURL = temporaryRoot.appendingPathComponent("disk.img")
      let diskCopy: OuterVirtualizationDiskCopy
      var sourceDigest: String? = nil
      var rememberSourceDigest = true
      switch source {
      case .template:
        diskCopy = try cloneDisk(from: profile.baseDisk, to: diskURL)
        let clonedBytes = UInt64(try outerVirtualizationFileStamp(of: diskURL).size)
        if clonedBytes == configuration.capacity.writableDiskBytes {
          sourceDigest = authorizedBaseDiskDigest
        } else if clonedBytes < configuration.capacity.writableDiskBytes {
          let disk = try FileHandle(forWritingTo: diskURL)
          try disk.truncate(atOffset: configuration.capacity.writableDiskBytes)
          try disk.close()
          sourceDigest = outerVirtualizationGrownDiskDigest(
            baseDigest: authorizedBaseDiskDigest,
            bytes: configuration.capacity.writableDiskBytes
          )
          rememberSourceDigest = false
        } else {
          throw OuterVirtualizationControllerError.refused(
            .restoreImageIncompatible,
            "Apple Virtualization template disk is larger than the committed writable size.",
            false
          )
        }
      case .packCache(let cachedDisk):
        let attributes = try? FileManager.default.attributesOfItem(atPath: cachedDisk.path)
        guard
          attributes?[.type] as? FileAttributeType == .typeRegular,
          let cachedBytes = (attributes?[.size] as? NSNumber)?.uint64Value,
          cachedBytes <= configuration.capacity.writableDiskBytes
        else {
          throw OuterVirtualizationControllerError.refused(
            .restoreImageIncompatible,
            "Apple Virtualization pack cache disk is unavailable or does not match the committed writable size.",
            false
          )
        }
        let cachedDigest = try digests.digest(of: cachedDisk)
        diskCopy = try cloneDisk(from: cachedDisk, to: diskURL)
        if cachedBytes < configuration.capacity.writableDiskBytes {
          let disk = try FileHandle(forWritingTo: diskURL)
          try disk.truncate(atOffset: configuration.capacity.writableDiskBytes)
          try disk.close()
          sourceDigest = outerVirtualizationGrownDiskDigest(
            baseDigest: cachedDigest,
            bytes: configuration.capacity.writableDiskBytes
          )
          rememberSourceDigest = false
        } else {
          sourceDigest = cachedDigest
        }
      }
      let diskStateDigest: String
      if let sourceDigest {
        diskStateDigest = sourceDigest
        if rememberSourceDigest {
          try digests.remember(diskURL, digest: sourceDigest)
        }
      } else {
        diskStateDigest = try digests.digest(of: diskURL)
      }
      guard diskStateDigest == request.machine.diskStateDigest else {
        throw OuterVirtualizationControllerError.refused(
          .restoreImageIncompatible,
          "Apple Virtualization initial private disk bytes do not match the committed generation.",
          false
        )
      }
      if case .macos(let templateAuxiliaryStorage, _) = profile.platform {
        let sourceAuxiliaryStorage: URL
        switch source {
        case .template:
          sourceAuxiliaryStorage = templateAuxiliaryStorage
        case .packCache(let cachedDisk):
          sourceAuxiliaryStorage = cachedDisk.deletingLastPathComponent()
            .appendingPathComponent(outerVirtualizationMacAuxiliaryStorageFileName)
        }
        _ = try cloneDisk(
          from: sourceAuxiliaryStorage,
          to: temporaryRoot.appendingPathComponent(outerVirtualizationMacAuxiliaryStorageFileName)
        )
      }
      let platformMachineIdentifier = try restoreRef.map { ref in
        try savedMachineIdentifier(in: packCacheRoot().appendingPathComponent(ref, isDirectory: true))
      } ?? freshMachineIdentifier()
      let persisted = OuterVirtualizationPersistedPlace(
        placeId: request.place.placeId,
        workId: request.place.workId,
        generation: request.place.generation,
        fence: request.place.fence,
        logicalMachineIdentity: request.machine.machineIdentity,
        guestKind: profile.kind,
        platformMachineIdentifier: platformMachineIdentifier,
        diskGeneration: request.machine.diskGeneration,
        diskStateDigest: diskStateDigest,
        writableDiskFileName: "disk.img",
        restoreImageDigest: request.machine.restoreImageDigest,
        hardwareModelDigest: request.machine.hardwareModelDigest,
        auxiliaryStorageDigest: request.machine.auxiliaryStorageDigest,
        runtimeArtifactDigest: request.machine.runtimeArtifactDigest,
        restoreCompatibilityFingerprint: request.machine.restoreCompatibilityFingerprint,
        execServerChannel: request.machine.execServerChannel,
        activeRuntimeRef: nil,
        state: .allocated,
        cpuCount: configuration.capacity.cpuCount,
        memoryBytes: configuration.capacity.memoryBytes,
        networkMode: request.machine.requestedNetworkMode,
        diskCopy: diskCopy,
        restoreRef: restoreRef
      )
      try writePersistedPlace(persisted, in: temporaryRoot)
      try FileManager.default.createDirectory(
        at: configuration.privateStateRoot.appendingPathComponent(
          "places", isDirectory: true),
        withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700]
      )
      try FileManager.default.moveItem(at: temporaryRoot, to: finalRoot)
      try synchronizeDirectory(finalRoot.deletingLastPathComponent())
      places[placeKey(for: request)] = OuterVirtualizationLivePlace(
        persisted: persisted,
        virtualMachine: nil
      )
      return accepted(request, state: .allocated, at: nowEpochMs)
    } catch let error as OuterVirtualizationControllerError {
      try? FileManager.default.removeItem(at: temporaryRoot)
      throw error
    } catch {
      try? FileManager.default.removeItem(at: temporaryRoot)
      throw outerSanitizedFailure(
        "Apple Virtualization private place allocation failed.",
        error
      )
    }
  }

  private func startEnvironment(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async throws -> OuterVirtualizationBrokerResult {
    guard execServerDial != nil else {
      throw OuterVirtualizationControllerError.refused(
        .execServerUnavailable,
        "This helper was started without the Gateway's dial-in, so a VM it started could not reach the Gateway.",
        false
      )
    }
    var place = try requirePlace(for: request)
    let leftRunningByEndedBroker =
      place.virtualMachine == nil && place.persisted.state == .active
    guard
      leftRunningByEndedBroker
        || (place.persisted.activeRuntimeRef == nil
          && (place.persisted.state == .allocated || place.persisted.state == .ready
            || place.persisted.state == .quiesced))
    else {
      throw invalidLifecycle()
    }
    if place.virtualMachine == nil {
      try holdRunLock(for: request)
    }
    let virtualMachine: VZVirtualMachine
    if let existing = place.virtualMachine {
      virtualMachine = existing
      if virtualMachine.state == .paused {
        try await virtualMachine.resume()
        try? await Task.sleep(nanoseconds: outerVirtualizationExecServerChannelSettleNanoseconds)
      } else if virtualMachine.state != .running {
        throw invalidLifecycle()
      }
    } else {
      let vmConfiguration = try makeVirtualMachineConfiguration(
        for: request, place: place.persisted)
      do {
        try vmConfiguration.validate()
      } catch {
        throw OuterVirtualizationControllerError.refused(
          .frameworkUnavailable,
          "Apple Virtualization guest configuration is invalid.",
          false
        )
      }
      virtualMachine = VZVirtualMachine(configuration: vmConfiguration)
      execServerDial?.attach(to: virtualMachine)
      place.machineConfiguration = vmConfiguration
      if let restoreRef = place.persisted.restoreRef {
        try await restoreMachine(virtualMachine, from: restoreRef)
        place.persisted = replacing(
          place.persisted,
          restoreRef: .set(nil),
          state: place.persisted.state
        )
      } else {
        do {
          try await virtualMachine.start()
        } catch let error as NSError
          where error.domain == VZErrorDomain
          && error.code == VZError.Code.virtualMachineLimitExceeded.rawValue
        {
          throw OuterVirtualizationControllerError.refused(
            .capacityExhausted,
            "This Mac is already running two macOS VMs, the most macOS allows. Stop one, including any in another app, and try again.",
            true
          )
        }
      }
    }
    place.virtualMachine = virtualMachine
    startDiskWatch()
    place.persisted = replacing(
      place.persisted,
      activeRuntimeRef: .set(request.operation.runtimeReference),
      state: .active
    )
    try persist(place)
    places[placeKey(for: request)] = place
    return accepted(request, state: .active, at: nowEpochMs)
  }

  public var runsMachine: Bool {
    places.values.contains { place in
      guard let virtualMachine = place.virtualMachine else { return false }
      return virtualMachine.state != .stopped && virtualMachine.state != .error
    }
  }

  private func quiesce(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async throws -> OuterVirtualizationBrokerResult {
    var place = try requirePlace(for: request)
    guard
      place.persisted.state == .active,
      place.persisted.activeRuntimeRef == request.operation.runtimeReference,
      let virtualMachine = place.virtualMachine,
      virtualMachine.state == .running
    else {
      throw invalidLifecycle()
    }
    try? await Task.sleep(nanoseconds: outerVirtualizationExecServerChannelSettleNanoseconds)
    try await virtualMachine.pause()
    place.persisted = replacing(
      place.persisted,
      activeRuntimeRef: .set(nil),
      state: .quiesced
    )
    try persist(place)
    places[placeKey(for: request)] = place
    return accepted(request, state: .quiesced, at: nowEpochMs)
  }

  private func handoff(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    guard let successor = request.operation.successorCommitment else {
      throw invalidLifecycle()
    }
    var place = try requirePlace(for: request)
    guard
      place.persisted.state == .active || place.persisted.state == .quiesced,
      let virtualMachine = place.virtualMachine,
      virtualMachine.state == .running || virtualMachine.state == .paused
    else {
      throw invalidLifecycle()
    }
    place.persisted = replacing(
      place.persisted,
      fence: successor.highestCommittedFence,
      activeRuntimeRef: .set(nil),
      state: place.persisted.state
    )
    try persist(place)
    places[placeKey(for: request)] = place
    return accepted(request, state: state(place.persisted.state), at: nowEpochMs)
  }

  private func observe(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    try validateCurrentDisk(place.persisted, for: request)
    return accepted(request, state: observedState(place), at: nowEpochMs)
  }

  private func sample(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    let place = try requirePlace(for: request)
    try validateCurrentDisk(place.persisted, for: request)
    let diskValues = try diskURL(for: place.persisted)
      .resourceValues(forKeys: [.fileAllocatedSizeKey])
    let size = placeSize(for: place.persisted)
    let sample = OuterVirtualizationBrokerResourceSample(
      cpuCount: size.cpuCount,
      memoryLimitBytes: size.memoryBytes,
      writableDiskLimitBytes: configuration.capacity.writableDiskBytes,
      writableDiskAllocatedBytes: UInt64(max(0, diskValues.fileAllocatedSize ?? 0)),
      networkMode: place.persisted.effectiveNetworkMode,
      execServerChannelConnected: execServerDial != nil && place.virtualMachine?.state == .running
    )
    return accepted(
      request,
      state: observedState(place),
      at: nowEpochMs,
      resourceSample: sample
    )
  }

  private func holdRunLock(for request: OuterVirtualizationBrokerRequest) throws {
    let key = placeKey(for: request)
    if runLocks[key] != nil { return }
    let lockPath = placeRoot(for: request.place).appendingPathComponent("run.lock").path
    let descriptor = Darwin.open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization could not open the place's run lock.")
    }
    guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
      Darwin.close(descriptor)
      throw OuterVirtualizationControllerError.refused(
        .staleFence,
        "Apple Virtualization place is already running in another broker.",
        false
      )
    }
    runLocks[key] = descriptor
  }

  private func releaseRunLock(for request: OuterVirtualizationBrokerRequest) {
    if let descriptor = runLocks.removeValue(forKey: placeKey(for: request)) {
      Darwin.close(descriptor)
    }
  }

  private func release(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async throws -> OuterVirtualizationBrokerResult {
    if let place = places.removeValue(forKey: placeKey(for: request)) {
      if let virtualMachine = place.virtualMachine, virtualMachine.canStop {
        try await stop(virtualMachine)
      }
    }
    releaseRunLock(for: request)
    let root = placeRoot(for: request.place)
    if FileManager.default.fileExists(atPath: root.path) {
      do {
        try FileManager.default.removeItem(at: root)
      } catch {
        throw outerSanitizedFailure(
          "Apple Virtualization private place cleanup failed.",
          error
        )
      }
    }
    return accepted(request, state: .released, at: nowEpochMs)
  }

  private func recover(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) throws -> OuterVirtualizationBrokerResult {
    guard let recovered = try loadPlace(for: request) else {
      let root = placeRoot(for: request.place)
      let remaining = try FileManager.default.contentsOfDirectory(
        atPath: root.deletingLastPathComponent().path
      )
      if !remaining.contains(root.lastPathComponent)
        && places[placeKey(for: request)] == nil
      {
        return accepted(request, state: .released, at: nowEpochMs)
      }
      throw OuterVirtualizationControllerError.refused(
        .staleFence,
        "Apple Virtualization place recovery found unproven private generation residue.",
        false
      )
    }
    var place = recovered
    try validateCurrentDisk(place.persisted, for: request)
    place.persisted = replacing(place.persisted, state: .recovering)
    try persist(place)
    places[placeKey(for: request)] = place
    return accepted(request, state: .recovering, at: nowEpochMs)
  }

  private func liveMachineIdentities() throws -> Set<String> {
    let root = configuration.privateStateRoot.appendingPathComponent(
      "places",
      isDirectory: true
    )
    guard FileManager.default.fileExists(atPath: root.path) else { return [] }
    var identities: Set<String> = []
    for candidate in try FileManager.default.contentsOfDirectory(
      at: root,
      includingPropertiesForKeys: [.isDirectoryKey],
      options: [.skipsHiddenFiles]
    ) {
      let manifestURL = candidate.appendingPathComponent("place.json")
      guard FileManager.default.fileExists(atPath: manifestURL.path) else { continue }
      if let persisted = try? readJSON(
        OuterVirtualizationPersistedPlace.self,
        from: manifestURL
      ) {
        identities.insert(persisted.logicalMachineIdentity)
      }
    }
    return identities
  }

  private func allocatedPlaceSizes() throws -> [OuterVirtualizationPlaceSize] {
    try outerAllocatedPlaces(
      in: configuration.privateStateRoot.appendingPathComponent(
        "places",
        isDirectory: true
      ),
      read: { url in
        try readJSON(OuterVirtualizationPersistedPlace.self, from: url)
      }
    ).map { placeSize(for: $0) }
  }

  private func requirePlace(
    for request: OuterVirtualizationBrokerRequest
  ) throws -> OuterVirtualizationLivePlace {
    if let place = places[placeKey(for: request)] {
      try validate(place.persisted, for: request)
      return place
    }
    guard let place = try loadPlace(for: request) else {
      throw invalidLifecycle()
    }
    places[placeKey(for: request)] = place
    return place
  }

  private func loadPlace(
    for request: OuterVirtualizationBrokerRequest
  ) throws -> OuterVirtualizationLivePlace? {
    let manifestURL = placeRoot(for: request.place)
      .appendingPathComponent("place.json")
    guard FileManager.default.fileExists(atPath: manifestURL.path) else { return nil }
    do {
      let persisted: OuterVirtualizationPersistedPlace = try readJSON(
        OuterVirtualizationPersistedPlace.self,
        from: manifestURL
      )
      try validate(persisted, for: request)
      return OuterVirtualizationLivePlace(
        persisted: persisted,
        virtualMachine: nil
      )
    } catch let error as OuterVirtualizationControllerError {
      throw error
    } catch {
      throw OuterVirtualizationControllerError.refused(
        .staleFence,
        "Apple Virtualization persisted place is not current.",
        false
      )
    }
  }

  private func validate(
    _ place: OuterVirtualizationPersistedPlace,
    for request: OuterVirtualizationBrokerRequest,
    expectedFence: Int? = nil
  ) throws {
    guard
      place.schemaVersion == "outer-virtualization-persisted-place.v1",
      place.placeId == request.place.placeId,
      place.workId == request.place.workId,
      place.generation == request.place.generation,
      place.fence == (expectedFence ?? request.place.fence),
      place.logicalMachineIdentity == request.machine.machineIdentity,
      place.diskGeneration == request.machine.diskGeneration,
      place.restoreImageDigest == request.machine.restoreImageDigest,
      place.hardwareModelDigest == request.machine.hardwareModelDigest,
      place.auxiliaryStorageDigest == request.machine.auxiliaryStorageDigest,
      place.runtimeArtifactDigest == request.machine.runtimeArtifactDigest,
      place.restoreCompatibilityFingerprint
        == request.machine.restoreCompatibilityFingerprint,
      place.execServerChannel == request.machine.execServerChannel,
      place.effectiveNetworkMode == request.machine.requestedNetworkMode,
      place.guestKind == configuration.guestProfile.kind,
      validWritableDiskFileName(place.writableDiskFileName),
      Data(base64Encoded: place.platformMachineIdentifier) != nil
    else {
      throw OuterVirtualizationControllerError.refused(
        .staleFence,
        "Apple Virtualization persisted place binding is not current.",
        false
      )
    }
  }

  private func makeVirtualMachineConfiguration(
    for request: OuterVirtualizationBrokerRequest,
    place: OuterVirtualizationPersistedPlace? = nil,
    writableDiskURL: URL? = nil
  ) throws -> VZVirtualMachineConfiguration {
    if let place {
      try requireSessionSize(place)
    }
    let profile = configuration.guestProfile
    let virtualMachineConfiguration = VZVirtualMachineConfiguration()
    switch profile.platform {
    case .linux(let kernel, let initialRamdisk, let commandLine):
      let machineIdentifier: VZGenericMachineIdentifier
      if let place {
        guard
          let data = Data(base64Encoded: place.platformMachineIdentifier),
          let restoredIdentifier = VZGenericMachineIdentifier(dataRepresentation: data)
        else {
          throw OuterVirtualizationControllerError.refused(
            .hardwareModelIncompatible,
            "Apple Virtualization machine identity is incompatible.",
            false
          )
        }
        machineIdentifier = restoredIdentifier
      } else {
        machineIdentifier = VZGenericMachineIdentifier()
      }
      let bootLoader = VZLinuxBootLoader(kernelURL: kernel)
      let dialArgument = configuration.execServerDial.map { " outer.dial=\($0.port)" } ?? ""
      bootLoader.commandLine = (configuration.machineSaveScope.map { scope in
        "\(commandLine) outer.generation=1 outer.machine=\(scope)"
      } ?? "\(commandLine) outer.generation=\(request.place.generation) outer.machine=\(machineScopeToken(request.machine.machineIdentity))") + dialArgument
      bootLoader.initialRamdiskURL = initialRamdisk
      let platform = VZGenericPlatformConfiguration()
      platform.machineIdentifier = machineIdentifier
      virtualMachineConfiguration.bootLoader = bootLoader
      virtualMachineConfiguration.platform = platform
    case .macos(let templateAuxiliaryStorage, let hardwareModel):
      do {
        outerVirtualizationApplyMacPlatform(
          to: virtualMachineConfiguration,
          hardwareModel: try outerVirtualizationMacHardwareModel(at: hardwareModel),
          machineIdentifier: try place.map {
            try outerVirtualizationMacMachineIdentifier(base64Encoded: $0.platformMachineIdentifier)
          } ?? VZMacMachineIdentifier(),
          auxiliaryStorage: VZMacAuxiliaryStorage(
            url: place.map {
              placeRoot(for: $0)
                .appendingPathComponent(outerVirtualizationMacAuxiliaryStorageFileName)
            } ?? templateAuxiliaryStorage
          )
        )
      } catch {
        throw OuterVirtualizationControllerError.refused(
          .hardwareModelIncompatible,
          "Apple Virtualization macOS hardware model or machine identity is incompatible.",
          false
        )
      }
    }
    let size = placeSize(for: place)
    virtualMachineConfiguration.cpuCount = size.cpuCount
    virtualMachineConfiguration.memorySize = size.memoryBytes
    let storageURL: URL
    let storageIsReadOnly: Bool
    if let place {
      storageURL = writableDiskURL ?? diskURL(for: place)
      storageIsReadOnly = false
    } else {
      storageURL = profile.baseDisk
      storageIsReadOnly = true
    }
    let storageAttachment = try VZDiskImageStorageDeviceAttachment(
      url: storageURL,
      readOnly: storageIsReadOnly,
      cachingMode: outerVirtualizationDiskCachingMode(guestKind: profile.kind),
      synchronizationMode: .fsync
    )
    virtualMachineConfiguration.storageDevices =
      [VZVirtioBlockDeviceConfiguration(attachment: storageAttachment)]
      + (try profile.attachedDisk.map {
        [
          VZVirtioBlockDeviceConfiguration(
            attachment: try VZDiskImageStorageDeviceAttachment(
              url: $0,
              readOnly: true,
              cachingMode: .cached,
              synchronizationMode: .none
            ))
        ]
      } ?? [])
    let folderShareDevices = (0...outerVirtualizationSpareShareDevices).map {
      index in
      let shareDevice = VZVirtioFileSystemDeviceConfiguration(tag: outerVirtualizationShareDeviceTag(index))
      shareDevice.share = configuredShare(
        index == 0 && configuration.machineSaveScope == nil ? configuration.sharedDirectories : [])
      return shareDevice
    }
    switch profile.platform {
    case .linux:
      virtualMachineConfiguration.directorySharingDevices = folderShareDevices
    case .macos:
      virtualMachineConfiguration.directorySharingDevices =
        folderShareDevices + [try macBootShareDevice(for: request, place: place)]
    }
    virtualMachineConfiguration.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
    virtualMachineConfiguration.socketDevices = [VZVirtioSocketDeviceConfiguration()]
    if let place {
      let consoleURL = placeRoot(for: place).appendingPathComponent("console.log")
      if !FileManager.default.fileExists(atPath: consoleURL.path) {
        FileManager.default.createFile(
          atPath: consoleURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
      }
      if let consoleHandle = try? FileHandle(forWritingTo: consoleURL) {
        _ = try? consoleHandle.seekToEnd()
        let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
        serial.attachment = VZFileHandleSerialPortAttachment(
          fileHandleForReading: nil, fileHandleForWriting: consoleHandle)
        virtualMachineConfiguration.serialPorts = [serial]
      }
    }
    virtualMachineConfiguration.networkDevices = try outerVirtualizationNetworkDevices(
      mode: place?.effectiveNetworkMode ?? request.machine.requestedNetworkMode,
      machineIdentity: request.machine.machineIdentity,
      card: place.flatMap { place in
        configuration.networkCard.map { (card: $0, placeRoot: placeRoot(for: place)) }
      }
    )
    return virtualMachineConfiguration
  }

  private func macBootShareDevice(
    for request: OuterVirtualizationBrokerRequest,
    place: OuterVirtualizationPersistedPlace?
  ) throws -> VZVirtioFileSystemDeviceConfiguration {
    let bootRoot = configuration.privateStateRoot
      .appendingPathComponent("macos-boot", isDirectory: true)
    let scope: String
    let directory: URL
    if let saveScope = configuration.machineSaveScope {
      scope = "g1-\(saveScope)"
      directory = bootRoot.appendingPathComponent(saveScope, isDirectory: true)
    } else {
      scope = "g\(request.place.generation)-\(machineScopeToken(request.machine.machineIdentity))"
      directory =
        place.map { placeRoot(for: $0).appendingPathComponent("boot", isDirectory: true) }
        ?? bootRoot.appendingPathComponent("preflight", isDirectory: true)
    }
    return try outerVirtualizationMacBootShareDevice(
      directory: directory,
      scope: scope,
      dialPort: configuration.execServerDial.map(\.port)
    )
  }

  private func configuredShare(
    _ directories: [OuterVirtualizationSharedDirectory]
  ) -> VZMultipleDirectoryShare {
    VZMultipleDirectoryShare(directories: Dictionary(uniqueKeysWithValues:
      directories.map { directory in
        (directory.name, VZSharedDirectory(url: URL(fileURLWithPath: directory.hostPath), readOnly: directory.readOnly))
      }))
  }

  private func validateCurrentDisk(
    _ place: OuterVirtualizationPersistedPlace,
    for request: OuterVirtualizationBrokerRequest
  ) throws {
    guard place.diskStateDigest == request.machine.diskStateDigest else {
      throw foreignCurrentDiskRefusal()
    }
    switch place.state {
    case .active, .quiesced:
      return
    case .allocated, .ready, .recovering:
      break
    }
    do {
      guard try digests.digest(of: diskURL(for: place)) == place.diskStateDigest
      else {
        throw foreignCurrentDiskRefusal()
      }
    } catch let error as OuterVirtualizationControllerError {
      throw error
    } catch {
      throw foreignCurrentDiskRefusal()
    }
  }

  private func foreignCurrentDiskRefusal() -> OuterVirtualizationControllerError {
    .refused(
      .foreignDiskStatePairing,
      "Apple Virtualization current writable disk does not match persisted lineage.",
      false
    )
  }

  private func validWritableDiskFileName(_ value: String) -> Bool {
    if value == "disk.img" { return true }
    guard
      value.hasPrefix("disk-"),
      value.hasSuffix(".img"),
      value.count == 45
    else {
      return false
    }
    return value.dropFirst(5).dropLast(4).allSatisfy { character in
      character.isHexDigit || character == "-"
    }
  }

  private func accepted(
    _ request: OuterVirtualizationBrokerRequest,
    state: OuterVirtualizationBrokerObservationState,
    at nowEpochMs: Int64,
    resourceSample: OuterVirtualizationBrokerResourceSample? = nil,
    packCacheDisk: OuterVirtualizationPackCacheDisk? = nil,
    machineState: OuterVirtualizationMachineState? = nil
  ) -> OuterVirtualizationBrokerResult {
    .accepted(
      OuterVirtualizationBrokerObservation(
        placeId: request.place.placeId,
        workId: request.place.workId,
        generation: request.place.generation,
        fence: request.place.fence,
        machineIdentity: request.machine.machineIdentity,
        diskGeneration: request.machine.diskGeneration,
        execServerChannelIdentity: request.machine.execServerChannel.channelIdentity,
        operation: request.operation.tag,
        state: state,
        observedAtEpochMs: nowEpochMs
      ),
      resourceSample: resourceSample,
      packCacheDisk: packCacheDisk,
      machineState: machineState
    )
  }

  private func persist(_ place: OuterVirtualizationLivePlace) throws {
    try writePersistedPlace(
      place.persisted,
      in: placeRoot(for: place.persisted)
    )
  }

  private func writePersistedPlace(
    _ place: OuterVirtualizationPersistedPlace,
    in root: URL
  ) throws {
    try writeJSON(place, to: root.appendingPathComponent("place.json"))
  }

  private func writeJSON<T: Encodable>(_ value: T, to url: URL) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let data = try encoder.encode(value)
    try data.write(to: url, options: [.atomic])
  }

  private func readJSON<T: Decodable>(_ type: T.Type, from url: URL) throws -> T {
    let data = try Data(contentsOf: url, options: [.mappedIfSafe])
    return try JSONDecoder().decode(type, from: data)
  }

  private func cloneDisk(from source: URL, to target: URL) throws -> OuterVirtualizationDiskCopy {
    let copy = try outerVirtualizationCloneDisk(from: source, to: target) { bytes in
      try requireFreeDisk(beyond: bytes)
    }
    try FileManager.default.setAttributes(
      [.posixPermissions: 0o600], ofItemAtPath: target.path)
    return copy
  }

  private func synchronize(_ url: URL) throws {
    let handle = try FileHandle(forWritingTo: url)
    try handle.synchronize()
    try handle.close()
  }

  private func synchronizeDirectory(_ url: URL) throws {
    let descriptor = Darwin.open(url.path, O_RDONLY)
    guard descriptor >= 0 else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization private state synchronization failed."
      )
    }
    defer { Darwin.close(descriptor) }
    guard Darwin.fsync(descriptor) == 0 else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization private state synchronization failed."
      )
    }
  }

  private func withCapacityLock<Value>(_ body: () throws -> Value) throws -> Value {
    let lockURL = configuration.privateStateRoot.appendingPathComponent("capacity.lock")
    let descriptor = Darwin.open(lockURL.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard descriptor >= 0 else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization capacity lock acquisition failed."
      )
    }
    defer { Darwin.close(descriptor) }
    guard Darwin.lockf(descriptor, F_LOCK, 0) == 0 else {
      throw OuterVirtualizationControllerError.failed(
        "Apple Virtualization capacity lock acquisition failed."
      )
    }
    defer { Darwin.lockf(descriptor, F_ULOCK, 0) }
    return try body()
  }

  private func placeRoot(
    for place: OuterVirtualizationWorkPlaceBinding
  ) -> URL {
    placeRoot(
      placeId: place.placeId,
      generation: place.generation
    )
  }

  private func placeRoot(
    for place: OuterVirtualizationPersistedPlace
  ) -> URL {
    placeRoot(
      placeId: place.placeId,
      generation: place.generation
    )
  }

  private func placeRoot(placeId: String, generation: Int) -> URL {
    configuration.privateStateRoot
      .appendingPathComponent("places", isDirectory: true)
      .appendingPathComponent(
        opaquePathSegment("\(placeId)\u{0}\(generation)"),
        isDirectory: true
      )
  }

  private func diskURL(
    for place: OuterVirtualizationWorkPlaceBinding
  ) -> URL {
    placeRoot(for: place).appendingPathComponent("disk.img")
  }

  private func diskURL(
    for place: OuterVirtualizationPersistedPlace
  ) -> URL {
    placeRoot(for: place)
      .appendingPathComponent(place.writableDiskFileName)
  }

  private func placeKey(
    for request: OuterVirtualizationBrokerRequest
  ) -> String {
    "\(request.place.placeId)\u{0}\(request.place.generation)"
  }

  private func packCacheRoot() -> URL {
    configuration.privateStateRoot.appendingPathComponent("pack-cache", isDirectory: true)
  }

  private func startDiskWatch() {
    guard diskWatch == nil else { return }
    diskWatch = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: outerVirtualizationDiskWatchNanoseconds)
        guard let self else { return }
        await self.watchHostDisk()
      }
    }
  }

  private func reportDiskGuard(_ message: String) {
    FileHandle.standardError.write(Data("outer-disk-guard:\(message)\n".utf8))
  }

  private func watchHostDisk() async {
    guard let available = try? outerVirtualizationFreeBytes(at: configuration.privateStateRoot)
    else { return }
    let floor = configuration.capacity.minimumFreeDiskBytes
    if available < floor {
      var paused = 0
      for key in places.keys.sorted() where !diskPausedPlaces.contains(key) {
        guard let virtualMachine = places[key]?.virtualMachine,
          virtualMachine.state == .running,
          virtualMachine.canPause
        else { continue }
        do {
          try await virtualMachine.pause()
          diskPausedPlaces.insert(key)
          paused += 1
        } catch {
          reportDiskGuard("A VM could not be paused while this computer's disk is nearly full: \(error.localizedDescription)")
        }
      }
      if paused > 0 {
        reportDiskGuard("This computer has \(available) bytes free, under the \(floor) bytes Outer keeps free, so it paused \(paused) VM(s) until space is freed.")
      }
      return
    }
    guard !diskPausedPlaces.isEmpty,
      available >= floor + outerVirtualizationDiskResumeMarginBytes
    else { return }
    var resumed = 0
    for key in diskPausedPlaces.sorted() {
      diskPausedPlaces.remove(key)
      guard let virtualMachine = places[key]?.virtualMachine,
        virtualMachine.state == .paused,
        virtualMachine.canResume
      else { continue }
      do {
        try await virtualMachine.resume()
        resumed += 1
      } catch {
        reportDiskGuard("A VM paused for disk space could not be resumed: \(error.localizedDescription)")
      }
    }
    if resumed > 0 {
      reportDiskGuard("This computer has \(available) bytes free again, so Outer resumed \(resumed) VM(s) it paused for disk space.")
    }
  }

  func machineScopeToken(_ machineIdentity: String) -> String {
    String(opaquePathSegment(machineIdentity).prefix(16))
  }

  private func opaquePathSegment(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  private func invalidLifecycle() -> OuterVirtualizationControllerError {
    .refused(
      .staleFence,
      "Apple Virtualization lifecycle operation is not current for this generation.",
      false
    )
  }

  private func observedState(
    _ place: OuterVirtualizationLivePlace
  ) -> OuterVirtualizationBrokerObservationState {
    if let virtualMachine = place.virtualMachine {
      switch virtualMachine.state {
      case .running, .starting, .resuming:
        return .active
      case .paused, .pausing, .saving, .restoring:
        return .quiesced
      case .stopped, .stopping, .error:
        break
      @unknown default:
        break
      }
    }
    return place.persisted.state == .active ? .recovering : state(place.persisted.state)
  }

  private func state(
    _ persisted: OuterVirtualizationPersistedState
  ) -> OuterVirtualizationBrokerObservationState {
    switch persisted {
    case .allocated: .allocated
    case .ready: .ready
    case .active: .active
    case .quiesced: .quiesced
    case .recovering: .recovering
    }
  }

  private func replacing(
    _ value: OuterVirtualizationPersistedPlace,
    fence: Int? = nil,
    diskStateDigest: String? = nil,
    writableDiskFileName: String? = nil,
    activeRuntimeRef: OuterVirtualizationOptionalReplacement<String> = .keep,
    restoreRef: OuterVirtualizationOptionalReplacement<String> = .keep,
    state: OuterVirtualizationPersistedState
  ) -> OuterVirtualizationPersistedPlace {
    OuterVirtualizationPersistedPlace(
      placeId: value.placeId,
      workId: value.workId,
      generation: value.generation,
      fence: fence ?? value.fence,
      logicalMachineIdentity: value.logicalMachineIdentity,
      guestKind: value.guestKind,
      platformMachineIdentifier: value.platformMachineIdentifier,
      diskGeneration: value.diskGeneration,
      diskStateDigest: diskStateDigest ?? value.diskStateDigest,
      writableDiskFileName: writableDiskFileName ?? value.writableDiskFileName,
      restoreImageDigest: value.restoreImageDigest,
      hardwareModelDigest: value.hardwareModelDigest,
      auxiliaryStorageDigest: value.auxiliaryStorageDigest,
      runtimeArtifactDigest: value.runtimeArtifactDigest,
      restoreCompatibilityFingerprint: value.restoreCompatibilityFingerprint,
      execServerChannel: value.execServerChannel,
      activeRuntimeRef: replacement(activeRuntimeRef, current: value.activeRuntimeRef),
      state: state,
      cpuCount: value.cpuCount,
      memoryBytes: value.memoryBytes,
      networkMode: value.networkMode,
      diskCopy: value.diskCopy,
      restoreRef: replacement(restoreRef, current: value.restoreRef)
    )
  }

  private func replacement<Value>(
    _ replacement: OuterVirtualizationOptionalReplacement<Value>,
    current: Value?
  ) -> Value? {
    switch replacement {
    case .keep: current
    case .set(let value): value
    }
  }

  private func hasVirtualizationEntitlement() -> Bool {
    guard let task = SecTaskCreateFromSelf(nil) else { return false }
    let value = SecTaskCopyValueForEntitlement(
      task,
      "com.apple.security.virtualization" as CFString,
      nil
    )
    return value as? Bool == true
  }

  private static func stopVirtualMachine(_ virtualMachine: VZVirtualMachine) async throws {
    try await withCheckedThrowingContinuation {
      (continuation: CheckedContinuation<Void, any Error>) in
      virtualMachine.stop { error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume(returning: ())
        }
      }
    }
  }

  private func stop(_ virtualMachine: VZVirtualMachine) async throws {
    try await withCheckedThrowingContinuation {
      (continuation: CheckedContinuation<Void, any Error>) in
      virtualMachine.stop { error in
        if let error {
          continuation.resume(throwing: error)
        } else {
          continuation.resume(returning: ())
        }
      }
    }
  }
}
