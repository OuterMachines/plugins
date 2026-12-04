import OuterVirtualizationBrokerCore
import Darwin
import Foundation

private enum OuterVirtualizationBrokerProcessFailure: String, Error {
  case startupFrameMissing = "startup_frame_missing"
  case startupFrameInvalid = "startup_frame_invalid"
  case startupConfigurationRefused = "startup_configuration_refused"
  case startupDiffersFromRunning = "startup_differs_from_running"
  case protocolVersionMismatch = "protocol_version_mismatch"
  case requestFrameInvalid = "request_frame_invalid"
  case transportReadFailed = "transport_read_failed"
  case transportWriteFailed = "transport_write_failed"
  case controlSocketRefused = "control_socket_refused"
}

@MainActor
private final class OuterVirtualizationBrokerSession {
  private var startupPayload: Data?
  private var framing: OuterVirtualizationBrokerFraming?
  private var broker: OuterVirtualizationBroker?
  private var controller: OuterVirtualizationMachineController?

  var started: Bool { broker != nil }
  var runsMachine: Bool { controller?.runsMachine ?? false }

  func serve(input: FileHandle, output: FileHandle) async throws {
    let bootstrapFraming = try OuterVirtualizationBrokerFraming(
      maximumFrameBytes: outerVirtualizationBrokerHardMaximumFrameBytes
    )
    guard let startupPayload = try bootstrapFraming.readFrame(from: input) else {
      throw OuterVirtualizationBrokerProcessFailure.startupFrameMissing
    }
    if let running = self.startupPayload, let framing, let broker {
      guard
        startupPayload == running
          || startupPayload == OuterVirtualizationBrokerOutputFrame.startupDigest(running)
      else {
        try? bootstrapFraming.writeFrame(
          OuterVirtualizationBrokerOutputFrame.transportFailed(
            OuterVirtualizationBrokerProcessFailure.startupDiffersFromRunning.rawValue
          ),
          to: output
        )
        throw OuterVirtualizationBrokerProcessFailure.startupDiffersFromRunning
      }
      try framing.writeFrame(OuterVirtualizationBrokerOutputFrame.startupAccepted(), to: output)
      try await serveRequests(framing: framing, broker: broker, input: input, output: output)
      return
    }
    if let mismatch = OuterVirtualizationBrokerOutputFrame.startupProtocolVersionMismatch(
      startupPayload: startupPayload
    ) {
      try? bootstrapFraming.writeFrame(mismatch, to: output)
      throw OuterVirtualizationBrokerProcessFailure.protocolVersionMismatch
    }
    let startup: OuterVirtualizationBrokerStartupConfiguration
    do {
      startup = try bootstrapFraming.decodeStrict(
        OuterVirtualizationBrokerStartupConfiguration.self,
        from: startupPayload
      )
    } catch {
      try? bootstrapFraming.writeFrame(
        OuterVirtualizationBrokerOutputFrame.transportFailed(
          OuterVirtualizationBrokerProcessFailure.startupFrameInvalid.rawValue
        ),
        to: output
      )
      throw OuterVirtualizationBrokerProcessFailure.startupFrameInvalid
    }
    let validated: OuterVirtualizationValidatedStartupConfiguration
    do {
      validated = try startup.validate()
    } catch {
      let reason = (error as? OuterVirtualizationBrokerStartupError).map { "startup_\(String(describing: $0))" }
        ?? OuterVirtualizationBrokerProcessFailure.startupConfigurationRefused.rawValue
      try? bootstrapFraming.writeFrame(
        OuterVirtualizationBrokerOutputFrame.transportFailed(reason),
        to: output
      )
      throw OuterVirtualizationBrokerProcessFailure.startupConfigurationRefused
    }
    let framing = try OuterVirtualizationBrokerFraming(
      maximumFrameBytes: validated.capacity.maximumFrameBytes
    )
    let controller = OuterVirtualizationMachineController(configuration: validated)
    let executor = OuterVirtualizationFrameworkExecutor(controller: controller)
    let broker = OuterVirtualizationBroker(
      configuration: validated.brokerConfiguration,
      executor: executor
    )
    self.startupPayload = startupPayload
    self.framing = framing
    self.broker = broker
    self.controller = controller
    try framing.writeFrame(OuterVirtualizationBrokerOutputFrame.startupAccepted(), to: output)
    try await serveRequests(framing: framing, broker: broker, input: input, output: output)
  }

  private func serveRequests(
    framing: OuterVirtualizationBrokerFraming,
    broker: OuterVirtualizationBroker,
    input: FileHandle,
    output: FileHandle
  ) async throws {
    while let requestPayload = try await Task.detached(operation: {
      try framing.readFrame(from: input)
    }).value {
      let request: OuterVirtualizationBrokerRequest
      do {
        request = try framing.decodeStrict(
          OuterVirtualizationBrokerRequest.self,
          from: requestPayload
        )
      } catch {
        try? framing.writeFrame(
          OuterVirtualizationBrokerOutputFrame.transportFailed(
            OuterVirtualizationBrokerProcessFailure.requestFrameInvalid.rawValue
          ),
          to: output
        )
        throw OuterVirtualizationBrokerProcessFailure.requestFrameInvalid
      }
      let response = await broker.handle(request)
      do {
        try framing.writeFrame(
          OuterVirtualizationBrokerOutputFrame.brokerResponse(response),
          to: output
        )
      } catch {
        throw OuterVirtualizationBrokerProcessFailure.transportWriteFailed
      }
    }
  }
}

@main
struct OuterVirtualizationBrokerMain {
  @MainActor
  static func main() async {
    signal(SIGPIPE, SIG_IGN)
    let arguments = CommandLine.arguments
    if arguments.count == 3, arguments[1] == "--control" {
      leaveLauncher(path: arguments[2])
    }
    if arguments.count == 3, arguments[1] == "--serve-control" {
      await serveControl(path: arguments[2])
    }
    let session = OuterVirtualizationBrokerSession()
    do {
      try await session.serve(input: FileHandle.standardInput, output: FileHandle.standardOutput)
    } catch {
      exitFailing(error)
    }
  }

  private static func leaveLauncher(path: String) -> Never {
    guard let executable = Bundle.main.executablePath else {
      writeSanitizedFailure(OuterVirtualizationBrokerProcessFailure.controlSocketRefused.rawValue)
      Darwin.exit(64)
    }
    var attributes: posix_spawnattr_t?
    var actions: posix_spawn_file_actions_t?
    posix_spawnattr_init(&attributes)
    posix_spawn_file_actions_init(&actions)
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT))
    posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
    posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
    posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
    let words = [executable, "--serve-control", path].map { strdup($0) }
    var processId: pid_t = 0
    let spawned = posix_spawn(&processId, executable, &actions, &attributes, words + [nil], environ)
    guard spawned == 0 else {
      writeSanitizedFailure(OuterVirtualizationBrokerProcessFailure.controlSocketRefused.rawValue)
      Darwin.exit(64)
    }
    Darwin.exit(0)
  }

  @MainActor
  private static func serveControl(path: String) async -> Never {
    let listener: OuterVirtualizationBrokerControlListener
    do {
      listener = try OuterVirtualizationBrokerControlListener(path: path)
    } catch {
      writeSanitizedFailure(OuterVirtualizationBrokerProcessFailure.controlSocketRefused.rawValue)
      Darwin.exit(64)
    }
    let session = OuterVirtualizationBrokerSession()
    var alone = DispatchTime.now()
    while true {
      let accepted = await Task.detached(operation: { listener.accept(timeoutMs: 1_000) }).value
      if let connection = accepted {
        let handle = FileHandle(fileDescriptor: connection, closeOnDealloc: true)
        do {
          try await session.serve(input: handle, output: handle)
        } catch {
          if !session.started {
            listener.remove()
            exitFailing(error)
          }
        }
        try? handle.close()
        alone = DispatchTime.now()
      }
      guard session.started else {
        if seconds(since: alone) >= outerVirtualizationBrokerControlFirstConnectionSeconds {
          listener.remove()
          Darwin.exit(64)
        }
        continue
      }
      if !session.runsMachine || seconds(since: alone) >= outerVirtualizationBrokerControlWindowSeconds {
        listener.remove()
        Darwin.exit(0)
      }
    }
  }

  private static func seconds(since start: DispatchTime) -> UInt64 {
    (DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000_000
  }

  private static func exitFailing(_ error: any Error) -> Never {
    if let failure = error as? OuterVirtualizationBrokerProcessFailure {
      writeSanitizedFailure(failure.rawValue)
    } else if let framingError = error as? OuterVirtualizationBrokerFramingError {
      let failure: OuterVirtualizationBrokerProcessFailure =
        switch framingError {
        case .writeFailure, .encodeFailure:
          .transportWriteFailed
        default:
          .transportReadFailed
        }
      writeSanitizedFailure(failure.rawValue)
    } else {
      writeSanitizedFailure(OuterVirtualizationBrokerProcessFailure.transportReadFailed.rawValue)
    }
    Darwin.exit(64)
  }

  private static func writeSanitizedFailure(_ code: String) {
    let line = Data("outer-virtualization-broker:\(code)\n".utf8)
    try? FileHandle.standardError.write(contentsOf: line)
  }
}
