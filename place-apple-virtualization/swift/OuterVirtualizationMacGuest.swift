import Foundation
import Virtualization

public let outerVirtualizationMacBootShareTag = "outer-boot"
public let outerVirtualizationMacBootScopeFileName = "scope"
public let outerVirtualizationMacBootDialFileName = "dial"
public let outerVirtualizationMacAuxiliaryStorageFileName = "aux.img"
public let outerVirtualizationMacHardwareModelFileName = "hardware-model.bin"
public let outerVirtualizationMacMachineIdentifierFileName = "machine-identifier.bin"
public let outerVirtualizationMacBaseDiskFileName = "base.img"

public enum OuterVirtualizationMacGuestError: Error, Sendable, Equatable {
  case hardwareModelUnsupported
  case machineIdentifierInvalid
}

public func outerVirtualizationMacHardwareModel(at url: URL) throws -> VZMacHardwareModel {
  guard
    let model = VZMacHardwareModel(dataRepresentation: try Data(contentsOf: url)),
    model.isSupported
  else {
    throw OuterVirtualizationMacGuestError.hardwareModelUnsupported
  }
  return model
}

public func outerVirtualizationMacMachineIdentifier(base64Encoded value: String) throws
  -> VZMacMachineIdentifier
{
  guard
    let data = Data(base64Encoded: value),
    let identifier = VZMacMachineIdentifier(dataRepresentation: data)
  else {
    throw OuterVirtualizationMacGuestError.machineIdentifierInvalid
  }
  return identifier
}

public func outerVirtualizationApplyMacPlatform(
  to configuration: VZVirtualMachineConfiguration,
  hardwareModel: VZMacHardwareModel,
  machineIdentifier: VZMacMachineIdentifier,
  auxiliaryStorage: VZMacAuxiliaryStorage
) {
  let platform = VZMacPlatformConfiguration()
  platform.hardwareModel = hardwareModel
  platform.machineIdentifier = machineIdentifier
  platform.auxiliaryStorage = auxiliaryStorage
  configuration.platform = platform
  configuration.bootLoader = VZMacOSBootLoader()
  let graphics = VZMacGraphicsDeviceConfiguration()
  graphics.displays = [
    VZMacGraphicsDisplayConfiguration(widthInPixels: 1920, heightInPixels: 1080, pixelsPerInch: 144)
  ]
  configuration.graphicsDevices = [graphics]
  configuration.keyboards = [VZMacKeyboardConfiguration()]
  configuration.pointingDevices = [VZMacTrackpadConfiguration()]
}

public func outerVirtualizationMacBootShareDevice(
  directory: URL,
  scope: String,
  dialPort: UInt32? = nil
) throws -> VZVirtioFileSystemDeviceConfiguration {
  try FileManager.default.createDirectory(
    at: directory,
    withIntermediateDirectories: true,
    attributes: [.posixPermissions: 0o700]
  )
  let dialFile = directory.appendingPathComponent(outerVirtualizationMacBootDialFileName)
  if let dialPort {
    try Data("outer.dial=\(dialPort)\n".utf8).write(to: dialFile, options: [.atomic])
  } else if FileManager.default.fileExists(atPath: dialFile.path) {
    try FileManager.default.removeItem(at: dialFile)
  }
  try Data(scope.utf8).write(
    to: directory.appendingPathComponent(outerVirtualizationMacBootScopeFileName),
    options: [.atomic]
  )
  let device = VZVirtioFileSystemDeviceConfiguration(tag: outerVirtualizationMacBootShareTag)
  device.share = VZSingleDirectoryShare(directory: VZSharedDirectory(url: directory, readOnly: true))
  return device
}
