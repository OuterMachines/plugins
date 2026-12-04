import Foundation

public enum OuterVirtualizationBrokerConfigurationError: Error, Sendable {
  case invalidCapacity
  case invalidGatewayCommitment
  case invalidHelperRequirement
}

public struct OuterVirtualizationBrokerHelperRequirement: Codable, Sendable, Equatable {
  public let expectedHelperArtifactDigest: String
  public let maximumAttestationAgeMs: Int64
  public let maximumFutureSkewMs: Int64

  public init(
    expectedHelperArtifactDigest: String,
    maximumAttestationAgeMs: Int64,
    maximumFutureSkewMs: Int64
  ) {
    self.expectedHelperArtifactDigest = expectedHelperArtifactDigest
    self.maximumAttestationAgeMs = maximumAttestationAgeMs
    self.maximumFutureSkewMs = maximumFutureSkewMs
  }
}

public struct OuterVirtualizationBrokerConfiguration: Sendable {
  public var gatewayCommitment: OuterVirtualizationGatewayCommitment
  public let helperRequirement: OuterVirtualizationBrokerHelperRequirement
  public let maximumInFlightOperations: Int
  public let maximumRetainedNonces: Int
  public let maximumRequestLifetimeMs: Int64
  public let maximumFutureSkewMs: Int64

  public init(
    gatewayCommitment: OuterVirtualizationGatewayCommitment,
    helperRequirement: OuterVirtualizationBrokerHelperRequirement,
    maximumInFlightOperations: Int,
    maximumRetainedNonces: Int,
    maximumRequestLifetimeMs: Int64 = 30_000,
    maximumFutureSkewMs: Int64 = 5_000
  ) throws {
    guard
      maximumInFlightOperations > 0,
      maximumRetainedNonces > 0,
      maximumRequestLifetimeMs > 0,
      maximumFutureSkewMs >= 0
    else {
      throw OuterVirtualizationBrokerConfigurationError.invalidCapacity
    }
    guard
      gatewayCommitment.schemaVersion == "outer-virtualization-gateway-commitment.v1",
      gatewayCommitment.issuer == "gateway_invocation_kernel",
      !gatewayCommitment.commitmentRef.isEmpty,
      !gatewayCommitment.gatewayInstanceRef.isEmpty,
      !gatewayCommitment.placeId.isEmpty,
      !gatewayCommitment.workId.isEmpty,
      !gatewayCommitment.leaseRef.isEmpty,
      gatewayCommitment.generation > 0,
      gatewayCommitment.highestCommittedFence > 0,
      isSha256Digest(gatewayCommitment.placeBindingFingerprint),
      isSha256Digest(gatewayCommitment.commitmentFingerprint),
      gatewayCommitment.expiresAtEpochMs >= gatewayCommitment.issuedAtEpochMs
    else {
      throw OuterVirtualizationBrokerConfigurationError.invalidGatewayCommitment
    }
    guard
      isSha256Digest(helperRequirement.expectedHelperArtifactDigest),
      helperRequirement.maximumAttestationAgeMs > 0,
      helperRequirement.maximumFutureSkewMs >= 0
    else {
      throw OuterVirtualizationBrokerConfigurationError.invalidHelperRequirement
    }
    self.gatewayCommitment = gatewayCommitment
    self.helperRequirement = helperRequirement
    self.maximumInFlightOperations = maximumInFlightOperations
    self.maximumRetainedNonces = maximumRetainedNonces
    self.maximumRequestLifetimeMs = maximumRequestLifetimeMs
    self.maximumFutureSkewMs = maximumFutureSkewMs
  }
}

public protocol OuterVirtualizationBrokerOperationExecutor: Sendable {
  func execute(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async -> OuterVirtualizationBrokerResult
}

public struct OuterVirtualizationBrokerUnavailableExecutor:
  OuterVirtualizationBrokerOperationExecutor
{
  public init() {}

  public func execute(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) async -> OuterVirtualizationBrokerResult {
    .refused(
      .brokerImplementationUnavailable,
      message:
        "Apple Virtualization physical broker implementation is not present in this construction packet.",
      retryable: false
    )
  }
}

public actor OuterVirtualizationBroker {
  private var configuration: OuterVirtualizationBrokerConfiguration
  private let executor: any OuterVirtualizationBrokerOperationExecutor
  private var inFlightOperations = 0
  private var retainedNonces: [String: Int64] = [:]

  public init(
    configuration: OuterVirtualizationBrokerConfiguration,
    executor: any OuterVirtualizationBrokerOperationExecutor
  ) {
    self.configuration = configuration
    self.executor = executor
  }

  public func handle(
    _ request: OuterVirtualizationBrokerRequest,
    at now: Date = Date()
  ) async -> OuterVirtualizationBrokerResponse {
    let nowEpochMs = Int64(now.timeIntervalSince1970 * 1_000)
    purgeExpiredNonces(at: nowEpochMs)
    if let refusal = validate(request, at: nowEpochMs) {
      return response(for: request, result: refusal)
    }
    guard retainedNonces.count < configuration.maximumRetainedNonces else {
      return response(
        for: request,
        result: .refused(
          .capacityExhausted,
          message: "Apple Virtualization broker live nonce capacity is exhausted.",
          retryable: true
        )
      )
    }
    retainedNonces[request.requestNonce] = request.expiresAtEpochMs
    guard inFlightOperations < configuration.maximumInFlightOperations else {
      return response(
        for: request,
        result: .refused(
          .capacityExhausted,
          message: "Apple Virtualization broker capacity is exhausted.",
          retryable: true
        )
      )
    }
    inFlightOperations += 1
    defer { inFlightOperations -= 1 }
    let result = validateExecutorResult(
      await executor.execute(request, at: nowEpochMs),
      for: request,
      at: nowEpochMs
    )
    if request.operation.tag == .handoff, result.tag == .accepted,
      let successor = request.operation.successorCommitment
    {
      configuration.gatewayCommitment = successor
    }
    return response(for: request, result: result)
  }

  private func validate(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) -> OuterVirtualizationBrokerResult? {
    guard
      request.schemaVersion == "outer-virtualization-broker-request.v1",
      request.protocolVersion == outerVirtualizationBrokerProtocolVersion,
      request.helperAttestation.protocolVersion == outerVirtualizationBrokerProtocolVersion
    else {
      return .refused(
        .helperProtocolVersionMismatch,
        message: "Apple Virtualization broker protocol version is not supported.",
        retryable: false
      )
    }
    guard
      !request.requestNonce.isEmpty,
      request.place.generation > 0,
      request.place.fence > 0,
      ["folder_owned", "place_owned"].contains(request.place.workspaceIsolationOwner)
    else {
      return .refused(
        .staleFence,
        message: "Apple Virtualization broker request lacks a current place lease or fence.",
        retryable: false
      )
    }
    let commitment = request.gatewayCommitment
    guard
      commitment == configuration.gatewayCommitment,
      commitment.issuer == "gateway_invocation_kernel",
      commitment.placeId == request.place.placeId,
      commitment.workId == request.place.workId,
      commitment.generation == request.place.generation,
      commitment.highestCommittedFence == request.place.fence,
      commitment.placeBindingFingerprint == request.place.bindingFingerprint,
      nowEpochMs >= commitment.issuedAtEpochMs,
      (nowEpochMs <= commitment.expiresAtEpochMs
        || request.operation.tag == .recover
        || request.operation.tag == .release)
    else {
      return .refused(
        .staleFence,
        message:
          "Apple Virtualization broker request does not match the Gateway-committed Work lease and highest fence.",
        retryable: false
      )
    }
    let requestLifetime = request.expiresAtEpochMs - request.issuedAtEpochMs
    guard
      requestLifetime >= 0,
      requestLifetime <= configuration.maximumRequestLifetimeMs,
      request.issuedAtEpochMs - nowEpochMs <= configuration.maximumFutureSkewMs
    else {
      return .refused(
        .clockSkew,
        message: "Apple Virtualization broker request has an invalid currentness window.",
        retryable: false
      )
    }
    guard nowEpochMs <= request.expiresAtEpochMs else {
      return .refused(
        .staleRequest,
        message: "Apple Virtualization broker request is stale.",
        retryable: false
      )
    }
    guard retainedNonces[request.requestNonce] == nil else {
      return .refused(
        .replayedNonce,
        message: "Apple Virtualization broker request nonce was already consumed.",
        retryable: false
      )
    }
    let helperRequirement = configuration.helperRequirement
    let attestationAge = nowEpochMs - request.helperAttestation.observedAtEpochMs
    guard
      request.helperAttestation.schemaVersion == "outer-virtualization-helper-attestation.v1",
      request.helperAttestation.verificationSource == "gateway_codesign_preflight",
      !request.helperAttestation.attestationRef.isEmpty,
      !request.helperAttestation.observationRef.isEmpty,
      request.helperAttestation.helperArtifactDigest
        == helperRequirement.expectedHelperArtifactDigest,
      attestationAge <= helperRequirement.maximumAttestationAgeMs,
      attestationAge >= -helperRequirement.maximumFutureSkewMs,
      request.helperAttestation.helperArtifactDigest == request.machine.helperArtifactDigest
    else {
      return .refused(
        .helperTamper,
        message: "Apple Virtualization helper identity binding is invalid.",
        retryable: false
      )
    }
    guard
      request.machine.diskGeneration > 0,
      !request.machine.machineIdentity.isEmpty,
      isSha256Digest(request.machine.restoreImageDigest),
      isSha256Digest(request.machine.hardwareModelDigest),
      isSha256Digest(request.machine.auxiliaryStorageDigest),
      isSha256Digest(request.machine.helperArtifactDigest),
      isSha256Digest(request.machine.runtimeArtifactDigest),
      isSha256Digest(request.machine.diskStateDigest),
      isSha256Digest(request.machine.restoreCompatibilityFingerprint),
      request.machine.execServerChannel.transport == "virtio_socket",
      !request.machine.execServerChannel.channelIdentity.isEmpty,
      request.machine.execServerChannel.contextId > 0,
      request.machine.execServerChannel.port > 0
    else {
      return .refused(
        .execServerUnavailable,
        message: "Apple Virtualization exec server channel binding is invalid.",
        retryable: false
      )
    }
    guard operationShapeIsValid(request.operation) else {
      return .failed(
        .protocolDecodeFailure,
        message: "Apple Virtualization broker operation has invalid logical fields."
      )
    }
    if request.operation.tag == .handoff,
      let refusal = successorRefusal(request, at: nowEpochMs)
    {
      return .refused(.staleFence, message: refusal, retryable: false)
    }
    return nil
  }

  private func successorRefusal(
    _ request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) -> String? {
    guard let successor = request.operation.successorCommitment else {
      return "Apple Virtualization hand-off requires its successor commitment."
    }
    let current = configuration.gatewayCommitment
    guard
      successor.schemaVersion == current.schemaVersion,
      successor.issuer == current.issuer,
      successor.gatewayInstanceRef == current.gatewayInstanceRef,
      successor.placeId == current.placeId,
      successor.workId == current.workId,
      successor.leaseRef == current.leaseRef,
      successor.generation == current.generation,
      successor.placeBindingFingerprint == current.placeBindingFingerprint,
      successor.highestCommittedFence > current.highestCommittedFence,
      successor.commitmentRef != current.commitmentRef,
      isSha256Digest(successor.commitmentFingerprint),
      successor.issuedAtEpochMs <= nowEpochMs,
      nowEpochMs <= successor.expiresAtEpochMs
    else {
      return "Apple Virtualization hand-off must advance the same machine's commitment to a later fence."
    }
    return nil
  }

  private func operationShapeIsValid(
    _ operation: OuterVirtualizationBrokerOperation
  ) -> Bool {
    if let placeRef = operation.placeRef {
      guard !placeRef.isEmpty, operation.attemptRef == nil,
        operation.tag == .preparePlace || operation.tag == .saveMachine
          || operation.tag == .attachShares || operation.tag == .releaseShares
          || operation.tag == .exportPackCache
      else { return false }
    }
    switch operation.tag {
    case .allocate:
      guard
        operation.packCacheRef.map(outerVirtualizationPackCacheEntryRefIsValid) ?? true,
        operation.restoreMachine ?? true,
        operation.restoreMachine == nil || operation.packCacheRef != nil
      else {
        return false
      }
    case .exportPackCache, .saveMachine, .sealPackCache:
      guard operation.packCacheRef.map(outerVirtualizationPackCacheStagingRefIsValid) ?? false
      else {
        return false
      }
    default:
      guard operation.packCacheRef == nil else { return false }
    }
    guard
      operation.tag == .sealPackCache
        ? operation.publishedRef.map(outerVirtualizationPackCacheEntryRefIsValid) ?? false
        : operation.publishedRef == nil
    else { return false }
    guard operation.tag == .allocate || operation.restoreMachine == nil else { return false }
    guard operation.tag == .attachShares || operation.tag == .releaseShares
      || (operation.sharedDirectories == nil && operation.shareDevice == nil)
    else { return false }
    guard
      operation.tag == .releaseShares
        ? operation.sharedDirectories == nil && operation.shareDevice != nil
        : (operation.sharedDirectories == nil) == (operation.shareDevice == nil),
      operation.shareDevice.map({ (1...outerVirtualizationSpareShareDevices).contains($0) }) ?? true
    else { return false }
    switch operation.tag {
    case .preflight, .allocate, .observe, .sample, .release, .recover, .sealPackCache:
      return operation.attemptRef == nil
        && operation.successorCommitment == nil
    case .exportPackCache:
      return (operation.attemptRef?.isEmpty == false) != (operation.placeRef?.isEmpty == false)
        && operation.successorCommitment == nil
    case .quiesce:
      return !(operation.attemptRef?.isEmpty ?? true)
        && operation.successorCommitment == nil
    case .preparePlace, .saveMachine, .attachShares, .releaseShares:
      return !(operation.placeRef?.isEmpty ?? true)
        && operation.attemptRef == nil
        && operation.successorCommitment == nil
    case .handoff:
      return operation.attemptRef == nil
        && operation.successorCommitment != nil
    }
  }

  private func validateExecutorResult(
    _ result: OuterVirtualizationBrokerResult,
    for request: OuterVirtualizationBrokerRequest,
    at nowEpochMs: Int64
  ) -> OuterVirtualizationBrokerResult {
    guard result.tag == .accepted else { return result }
    guard
      let observation = result.observation,
      observation.placeId == request.place.placeId,
      observation.workId == request.place.workId,
      observation.generation == request.place.generation,
      observation.fence == request.place.fence,
      observation.machineIdentity == request.machine.machineIdentity,
      observation.diskGeneration == request.machine.diskGeneration,
      observation.execServerChannelIdentity == request.machine.execServerChannel.channelIdentity,
      observation.operation == request.operation.tag,
      observation.observedAtEpochMs >= request.issuedAtEpochMs,
      observation.observedAtEpochMs <= nowEpochMs + configuration.maximumFutureSkewMs
    else {
      return .failed(
        .brokerOperationFailed,
        message: "Apple Virtualization broker executor substituted accepted observation authority."
      )
    }
    let sealed = request.operation.tag == .sealPackCache
    if (result.machineState != nil && (!sealed || result.packCacheDisk == nil))
      || !(result.machineState.map { isSha256Digest($0.machineStateDigest) && $0.bytes > 0 } ?? true)
    {
      return .failed(
        .brokerOperationFailed,
        message: "Apple Virtualization broker executor substituted saved machine state authority."
      )
    }
    if let packCacheDisk = result.packCacheDisk {
      guard
        sealed,
        isSha256Digest(packCacheDisk.diskStateDigest),
        packCacheDisk.bytes > 0
      else {
        return .failed(
          .brokerOperationFailed,
          message: "Apple Virtualization broker executor substituted pack cache disk authority."
        )
      }
    }
    if result.resourceSample != nil, request.operation.tag != .sample {
      return .failed(
        .brokerOperationFailed,
        message: "Apple Virtualization broker executor substituted resource sampling authority."
      )
    }
    return result
  }

  private func purgeExpiredNonces(at nowEpochMs: Int64) {
    retainedNonces = retainedNonces.filter { $0.value >= nowEpochMs }
  }

  private func response(
    for request: OuterVirtualizationBrokerRequest,
    result: OuterVirtualizationBrokerResult
  ) -> OuterVirtualizationBrokerResponse {
    OuterVirtualizationBrokerResponse(
      requestNonce: request.requestNonce,
      operation: request.operation.tag,
      result: result
    )
  }
}

private func isSha256Digest(_ value: String) -> Bool {
  guard value.hasPrefix("sha256:"), value.count == 71 else { return false }
  return value.dropFirst(7).allSatisfy { character in
    character.isNumber || ("a"..."f").contains(String(character))
  }
}
