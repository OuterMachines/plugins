import CryptoKit
import Foundation

public let outerVirtualizationBrokerProtocolVersion = "outer.apple-virtualization-broker.v10"
public let outerVirtualizationSpareShareDevices = 8

public func outerVirtualizationShareDeviceTag(_ index: Int) -> String {
  index == 0 ? "outer-folders" : "outer-folders-\(index)"
}

public enum OuterVirtualizationBrokerOperationKind: String, Codable, Sendable {
  case preflight
  case allocate
  case preparePlace = "prepare_place"
  case quiesce
  case handoff
  case observe
  case sample
  case release
  case recover
  case exportPackCache = "export_pack_cache"
  case saveMachine = "save_machine"
  case sealPackCache = "seal_pack_cache"
  case attachShares = "attach_shares"
  case releaseShares = "release_shares"
}

public enum OuterVirtualizationBrokerResultTag: String, Codable, Sendable {
  case accepted
  case refused
  case failed
}

public enum OuterVirtualizationBrokerRefusalCode: String, Codable, Sendable {
  case helperProtocolVersionMismatch = "helper_protocol_version_mismatch"
  case helperTamper = "helper_tamper"
  case clockSkew = "clock_skew"
  case staleRequest = "stale_request"
  case replayedNonce = "replayed_nonce"
  case staleFence = "stale_fence"
  case unsupportedHost = "unsupported_host"
  case frameworkUnavailable = "framework_unavailable"
  case entitlementMissing = "entitlement_missing"
  case restoreImageIncompatible = "restore_image_incompatible"
  case hardwareModelIncompatible = "hardware_model_incompatible"
  case capacityExhausted = "capacity_exhausted"
  case foreignDiskStatePairing = "foreign_disk_state_pairing"
  case execServerUnavailable = "exec_server_unavailable"
  case brokerImplementationUnavailable = "broker_implementation_unavailable"
  case networkModeUnavailable = "network_mode_unavailable"
  case machineRestoreFailed = "machine_restore_failed"
}

public enum OuterVirtualizationBrokerFailureCode: String, Codable, Sendable {
  case protocolDecodeFailure = "protocol_decode_failure"
  case brokerOperationFailed = "broker_operation_failed"
}

public enum OuterVirtualizationBrokerObservationState: String, Codable, Sendable {
  case allocated
  case ready
  case active
  case quiesced
  case recovering
  case released
}

public struct OuterVirtualizationBrokerResourceSample: Codable, Sendable, Equatable {
  public let cpuCount: Int
  public let memoryLimitBytes: UInt64
  public let writableDiskLimitBytes: UInt64
  public let writableDiskAllocatedBytes: UInt64
  public let networkMode: OuterVirtualizationNetworkMode
  public let execServerChannelConnected: Bool

  public init(
    cpuCount: Int,
    memoryLimitBytes: UInt64,
    writableDiskLimitBytes: UInt64,
    writableDiskAllocatedBytes: UInt64,
    networkMode: OuterVirtualizationNetworkMode,
    execServerChannelConnected: Bool
  ) {
    self.cpuCount = cpuCount
    self.memoryLimitBytes = memoryLimitBytes
    self.writableDiskLimitBytes = writableDiskLimitBytes
    self.writableDiskAllocatedBytes = writableDiskAllocatedBytes
    self.networkMode = networkMode
    self.execServerChannelConnected = execServerChannelConnected
  }
}

public struct OuterVirtualizationHelperAttestationBinding: Codable, Sendable, Equatable {
  public let schemaVersion: String
  public let attestationRef: String
  public let observationRef: String
  public let verificationSource: String
  public let helperArtifactDigest: String
  public let protocolVersion: String
  public let observedAtEpochMs: Int64

  public init(
    schemaVersion: String,
    attestationRef: String,
    observationRef: String,
    verificationSource: String,
    helperArtifactDigest: String,
    protocolVersion: String,
    observedAtEpochMs: Int64
  ) {
    self.schemaVersion = schemaVersion
    self.attestationRef = attestationRef
    self.observationRef = observationRef
    self.verificationSource = verificationSource
    self.helperArtifactDigest = helperArtifactDigest
    self.protocolVersion = protocolVersion
    self.observedAtEpochMs = observedAtEpochMs
  }
}

public struct OuterVirtualizationWorkPlaceBinding: Codable, Sendable, Equatable {
  public let schemaVersion: String
  public let placeId: String
  public let workId: String
  public let generation: Int
  public let fence: Int
  public let workspaceIsolationOwner: String
  public let providerId: String
  public let profileId: String
  public let bindingFingerprint: String

  public init(
    schemaVersion: String,
    placeId: String,
    workId: String,
    generation: Int,
    fence: Int,
    workspaceIsolationOwner: String,
    providerId: String,
    profileId: String,
    bindingFingerprint: String
  ) {
    self.schemaVersion = schemaVersion
    self.placeId = placeId
    self.workId = workId
    self.generation = generation
    self.fence = fence
    self.workspaceIsolationOwner = workspaceIsolationOwner
    self.providerId = providerId
    self.profileId = profileId
    self.bindingFingerprint = bindingFingerprint
  }
}

public struct OuterVirtualizationGatewayCommitment: Codable, Sendable, Equatable {
  public let schemaVersion: String
  public let commitmentRef: String
  public let issuer: String
  public let gatewayInstanceRef: String
  public let placeId: String
  public let workId: String
  public let leaseRef: String
  public let generation: Int
  public let highestCommittedFence: Int
  public let placeBindingFingerprint: String
  public let commitmentFingerprint: String
  public let issuedAtEpochMs: Int64
  public let expiresAtEpochMs: Int64

  public init(
    schemaVersion: String,
    commitmentRef: String,
    issuer: String,
    gatewayInstanceRef: String,
    placeId: String,
    workId: String,
    leaseRef: String,
    generation: Int,
    highestCommittedFence: Int,
    placeBindingFingerprint: String,
    commitmentFingerprint: String,
    issuedAtEpochMs: Int64,
    expiresAtEpochMs: Int64
  ) {
    self.schemaVersion = schemaVersion
    self.commitmentRef = commitmentRef
    self.issuer = issuer
    self.gatewayInstanceRef = gatewayInstanceRef
    self.placeId = placeId
    self.workId = workId
    self.leaseRef = leaseRef
    self.generation = generation
    self.highestCommittedFence = highestCommittedFence
    self.placeBindingFingerprint = placeBindingFingerprint
    self.commitmentFingerprint = commitmentFingerprint
    self.issuedAtEpochMs = issuedAtEpochMs
    self.expiresAtEpochMs = expiresAtEpochMs
  }
}

public struct OuterVirtualizationExecServerChannelBinding: Codable, Sendable, Equatable {
  public let transport: String
  public let channelIdentity: String
  public let contextId: Int
  public let port: Int

  public init(
    transport: String,
    channelIdentity: String,
    contextId: Int,
    port: Int
  ) {
    self.transport = transport
    self.channelIdentity = channelIdentity
    self.contextId = contextId
    self.port = port
  }
}

public struct OuterVirtualizationMachineBinding: Codable, Sendable {
  public let restoreImageDigest: String
  public let hardwareModelDigest: String
  public let auxiliaryStorageDigest: String
  public let machineIdentity: String
  public let helperArtifactDigest: String
  public let runtimeArtifactDigest: String
  public let diskGeneration: Int
  public let diskStateDigest: String
  public let restoreCompatibilityFingerprint: String
  public let execServerChannel: OuterVirtualizationExecServerChannelBinding
  public let networkMode: OuterVirtualizationNetworkMode?

  public var requestedNetworkMode: OuterVirtualizationNetworkMode {
    networkMode ?? OuterVirtualizationNetworkMode.none
  }

  public init(
    restoreImageDigest: String,
    hardwareModelDigest: String,
    auxiliaryStorageDigest: String,
    machineIdentity: String,
    helperArtifactDigest: String,
    runtimeArtifactDigest: String,
    diskGeneration: Int,
    diskStateDigest: String,
    restoreCompatibilityFingerprint: String,
    execServerChannel: OuterVirtualizationExecServerChannelBinding,
    networkMode: OuterVirtualizationNetworkMode? = nil
  ) {
    self.restoreImageDigest = restoreImageDigest
    self.hardwareModelDigest = hardwareModelDigest
    self.auxiliaryStorageDigest = auxiliaryStorageDigest
    self.machineIdentity = machineIdentity
    self.helperArtifactDigest = helperArtifactDigest
    self.runtimeArtifactDigest = runtimeArtifactDigest
    self.diskGeneration = diskGeneration
    self.diskStateDigest = diskStateDigest
    self.restoreCompatibilityFingerprint = restoreCompatibilityFingerprint
    self.execServerChannel = execServerChannel
    self.networkMode = networkMode
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(restoreImageDigest, forKey: .restoreImageDigest)
    try container.encode(hardwareModelDigest, forKey: .hardwareModelDigest)
    try container.encode(auxiliaryStorageDigest, forKey: .auxiliaryStorageDigest)
    try container.encode(machineIdentity, forKey: .machineIdentity)
    try container.encode(helperArtifactDigest, forKey: .helperArtifactDigest)
    try container.encode(runtimeArtifactDigest, forKey: .runtimeArtifactDigest)
    try container.encode(diskGeneration, forKey: .diskGeneration)
    try container.encode(diskStateDigest, forKey: .diskStateDigest)
    try container.encode(restoreCompatibilityFingerprint, forKey: .restoreCompatibilityFingerprint)
    try container.encode(execServerChannel, forKey: .execServerChannel)
    try container.encodeIfPresent(networkMode, forKey: .networkMode)
  }
}

public struct OuterVirtualizationBrokerOperation: Codable, Sendable {
  public let tag: OuterVirtualizationBrokerOperationKind
  public let attemptRef: String?
  public let placeRef: String?
  public var runtimeReference: String? {
    if let placeRef { return "place:\(placeRef)" }
    return attemptRef.map { "attempt:\($0)" }
  }
  public let successorCommitment: OuterVirtualizationGatewayCommitment?
  public let packCacheRef: String?
  public let publishedRef: String?
  public let restoreMachine: Bool?
  public let sharedDirectories: [OuterVirtualizationSharedDirectory]?
  public let shareDevice: Int?

  enum CodingKeys: String, CodingKey {
    case tag = "_tag"
    case attemptRef
    case placeRef
    case successorCommitment
    case packCacheRef
    case publishedRef
    case restoreMachine
    case sharedDirectories
    case shareDevice
  }

  public init(
    tag: OuterVirtualizationBrokerOperationKind,
    attemptRef: String? = nil,
    placeRef: String? = nil,
    successorCommitment: OuterVirtualizationGatewayCommitment? = nil,
    packCacheRef: String? = nil,
    publishedRef: String? = nil,
    restoreMachine: Bool? = nil,
    sharedDirectories: [OuterVirtualizationSharedDirectory]? = nil,
    shareDevice: Int? = nil
  ) {
    self.tag = tag
    self.attemptRef = attemptRef
    self.placeRef = placeRef
    self.successorCommitment = successorCommitment
    self.packCacheRef = packCacheRef
    self.publishedRef = publishedRef
    self.restoreMachine = restoreMachine
    self.sharedDirectories = sharedDirectories
    self.shareDevice = shareDevice
  }
}

public func outerVirtualizationPackCacheEntryRefIsValid(_ value: String) -> Bool {
  value.count == 64 && value.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
}

public func outerVirtualizationPackCacheStagingRefIsValid(_ value: String) -> Bool {
  guard value.hasPrefix("staging-"), value.count == 40 else { return false }
  return value.dropFirst(8).allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
}

public struct OuterVirtualizationPackCacheDisk: Codable, Sendable, Equatable {
  public let diskStateDigest: String
  public let bytes: UInt64

  public init(diskStateDigest: String, bytes: UInt64) {
    self.diskStateDigest = diskStateDigest
    self.bytes = bytes
  }
}

public struct OuterVirtualizationMachineState: Codable, Sendable, Equatable {
  public let machineStateDigest: String
  public let bytes: UInt64

  public init(machineStateDigest: String, bytes: UInt64) {
    self.machineStateDigest = machineStateDigest
    self.bytes = bytes
  }
}

public struct OuterVirtualizationBrokerRequest: Codable, Sendable {
  public let schemaVersion: String
  public let protocolVersion: String
  public let requestNonce: String
  public let issuedAtEpochMs: Int64
  public let expiresAtEpochMs: Int64
  public let helperAttestation: OuterVirtualizationHelperAttestationBinding
  public let gatewayCommitment: OuterVirtualizationGatewayCommitment
  public let place: OuterVirtualizationWorkPlaceBinding
  public let machine: OuterVirtualizationMachineBinding
  public let operation: OuterVirtualizationBrokerOperation

  public init(
    schemaVersion: String,
    protocolVersion: String,
    requestNonce: String,
    issuedAtEpochMs: Int64,
    expiresAtEpochMs: Int64,
    helperAttestation: OuterVirtualizationHelperAttestationBinding,
    gatewayCommitment: OuterVirtualizationGatewayCommitment,
    place: OuterVirtualizationWorkPlaceBinding,
    machine: OuterVirtualizationMachineBinding,
    operation: OuterVirtualizationBrokerOperation
  ) {
    self.schemaVersion = schemaVersion
    self.protocolVersion = protocolVersion
    self.requestNonce = requestNonce
    self.issuedAtEpochMs = issuedAtEpochMs
    self.expiresAtEpochMs = expiresAtEpochMs
    self.helperAttestation = helperAttestation
    self.gatewayCommitment = gatewayCommitment
    self.place = place
    self.machine = machine
    self.operation = operation
  }

}

public struct OuterVirtualizationBrokerObservation: Codable, Sendable {
  public let placeId: String
  public let workId: String
  public let generation: Int
  public let fence: Int
  public let machineIdentity: String
  public let diskGeneration: Int
  public let execServerChannelIdentity: String
  public let operation: OuterVirtualizationBrokerOperationKind
  public let state: OuterVirtualizationBrokerObservationState
  public let observedAtEpochMs: Int64

  public init(
    placeId: String,
    workId: String,
    generation: Int,
    fence: Int,
    machineIdentity: String,
    diskGeneration: Int,
    execServerChannelIdentity: String,
    operation: OuterVirtualizationBrokerOperationKind,
    state: OuterVirtualizationBrokerObservationState,
    observedAtEpochMs: Int64
  ) {
    self.placeId = placeId
    self.workId = workId
    self.generation = generation
    self.fence = fence
    self.machineIdentity = machineIdentity
    self.diskGeneration = diskGeneration
    self.execServerChannelIdentity = execServerChannelIdentity
    self.operation = operation
    self.state = state
    self.observedAtEpochMs = observedAtEpochMs
  }
}

public struct OuterVirtualizationBrokerResult: Codable, Sendable {
  public let tag: OuterVirtualizationBrokerResultTag
  public let observation: OuterVirtualizationBrokerObservation?
  public let code: String?
  public let message: String?
  public let retryable: Bool?
  public let resourceSample: OuterVirtualizationBrokerResourceSample?
  public let packCacheDisk: OuterVirtualizationPackCacheDisk?
  public let machineState: OuterVirtualizationMachineState?

  enum CodingKeys: String, CodingKey {
    case tag = "_tag"
    case observation
    case code
    case message
    case retryable
    case resourceSample
    case packCacheDisk
    case machineState
  }

  public static func accepted(
    _ observation: OuterVirtualizationBrokerObservation,
    resourceSample: OuterVirtualizationBrokerResourceSample? = nil,
    packCacheDisk: OuterVirtualizationPackCacheDisk? = nil,
    machineState: OuterVirtualizationMachineState? = nil
  ) -> OuterVirtualizationBrokerResult {
    OuterVirtualizationBrokerResult(
      tag: .accepted,
      observation: observation,
      code: nil,
      message: nil,
      retryable: nil,
      resourceSample: resourceSample,
      packCacheDisk: packCacheDisk,
      machineState: machineState
    )
  }

  public static func refused(
    _ code: OuterVirtualizationBrokerRefusalCode,
    message: String,
    retryable: Bool
  ) -> OuterVirtualizationBrokerResult {
    OuterVirtualizationBrokerResult(
      tag: .refused,
      observation: nil,
      code: code.rawValue,
      message: message,
      retryable: retryable,
      resourceSample: nil,
      packCacheDisk: nil,
      machineState: nil
    )
  }

  public static func failed(
    _ code: OuterVirtualizationBrokerFailureCode,
    message: String
  ) -> OuterVirtualizationBrokerResult {
    OuterVirtualizationBrokerResult(
      tag: .failed,
      observation: nil,
      code: code.rawValue,
      message: message,
      retryable: nil,
      resourceSample: nil,
      packCacheDisk: nil,
      machineState: nil
    )
  }

  private init(
    tag: OuterVirtualizationBrokerResultTag,
    observation: OuterVirtualizationBrokerObservation?,
    code: String?,
    message: String?,
    retryable: Bool?,
    resourceSample: OuterVirtualizationBrokerResourceSample?,
    packCacheDisk: OuterVirtualizationPackCacheDisk?,
    machineState: OuterVirtualizationMachineState?
  ) {
    self.tag = tag
    self.observation = observation
    self.code = code
    self.message = message
    self.retryable = retryable
    self.resourceSample = resourceSample
    self.packCacheDisk = packCacheDisk
    self.machineState = machineState
  }
}

public struct OuterVirtualizationBrokerResponse: Codable, Sendable {
  public let schemaVersion: String
  public let protocolVersion: String
  public let requestNonce: String
  public let operation: OuterVirtualizationBrokerOperationKind
  public let result: OuterVirtualizationBrokerResult

  public init(
    schemaVersion: String = "outer-virtualization-broker-response.v1",
    protocolVersion: String = outerVirtualizationBrokerProtocolVersion,
    requestNonce: String,
    operation: OuterVirtualizationBrokerOperationKind,
    result: OuterVirtualizationBrokerResult
  ) {
    self.schemaVersion = schemaVersion
    self.protocolVersion = protocolVersion
    self.requestNonce = requestNonce
    self.operation = operation
    self.result = result
  }
}

public enum OuterVirtualizationBrokerOutputFrameTag: String, Codable, Sendable {
  case startupAccepted = "startup_accepted"
  case brokerResponse = "broker_response"
  case transportFailed = "transport_failed"
}

private struct OuterVirtualizationBrokerProtocolEnvelope: Decodable {
  let protocolVersion: String
}

public struct OuterVirtualizationBrokerOutputFrame: Codable, Sendable {
  public let schemaVersion: String
  public let protocolVersion: String
  public let tag: OuterVirtualizationBrokerOutputFrameTag
  public let response: OuterVirtualizationBrokerResponse?
  public let failureCode: String?
  public let processId: Int32?

  enum CodingKeys: String, CodingKey {
    case schemaVersion
    case protocolVersion
    case tag = "_tag"
    case response
    case failureCode
    case processId
  }

  public static func startupAccepted() -> OuterVirtualizationBrokerOutputFrame {
    OuterVirtualizationBrokerOutputFrame(
      tag: .startupAccepted,
      response: nil,
      failureCode: nil,
      processId: getpid()
    )
  }

  public static func startupDigest(_ payload: Data) -> Data {
    Data(SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined().utf8)
  }

  public static func brokerResponse(
    _ response: OuterVirtualizationBrokerResponse
  ) -> OuterVirtualizationBrokerOutputFrame {
    OuterVirtualizationBrokerOutputFrame(
      tag: .brokerResponse,
      response: response,
      failureCode: nil
    )
  }

  public static func transportFailed(
    _ failureCode: String
  ) -> OuterVirtualizationBrokerOutputFrame {
    OuterVirtualizationBrokerOutputFrame(
      tag: .transportFailed,
      response: nil,
      failureCode: failureCode
    )
  }

  public static func startupProtocolVersionMismatch(
    startupPayload: Data
  ) -> OuterVirtualizationBrokerOutputFrame? {
    guard
      let envelope = try? JSONDecoder().decode(
        OuterVirtualizationBrokerProtocolEnvelope.self,
        from: startupPayload
      ),
      envelope.protocolVersion != outerVirtualizationBrokerProtocolVersion,
      !envelope.protocolVersion.isEmpty,
      envelope.protocolVersion.utf8.count <= 128
    else {
      return nil
    }
    return OuterVirtualizationBrokerOutputFrame(
      protocolVersion: envelope.protocolVersion,
      tag: .transportFailed,
      response: nil,
      failureCode: "protocol_version_mismatch"
    )
  }

  private init(
    schemaVersion: String = "outer-virtualization-broker-output-frame.v1",
    protocolVersion: String = outerVirtualizationBrokerProtocolVersion,
    tag: OuterVirtualizationBrokerOutputFrameTag,
    response: OuterVirtualizationBrokerResponse?,
    failureCode: String?,
    processId: Int32? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.protocolVersion = protocolVersion
    self.tag = tag
    self.response = response
    self.failureCode = failureCode
    self.processId = processId
  }
}
