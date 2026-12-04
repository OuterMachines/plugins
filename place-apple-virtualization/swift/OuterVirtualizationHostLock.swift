import Darwin
import Foundation
import IOKit
import Security
import Virtualization

private let outerVirtualizationErrorChainLimit = 16

func outerVirtualizationRestoreRefusedWhileLocked(_ error: any Error) -> Bool {
  let nsError = error as NSError
  if outerVirtualizationErrorChain(nsError).contains(where: outerVirtualizationKeybagRefusal) {
    return true
  }
  return nsError.domain == VZErrorDomain && nsError.code == VZError.Code.restore.rawValue
    && outerVirtualizationConsoleSessionLocked()
}

private func outerVirtualizationKeybagRefusal(_ error: NSError) -> Bool {
  (error.domain == NSOSStatusErrorDomain && error.code == Int(errSecInteractionNotAllowed))
    || error.code == Int(kIOReturnNotPermitted)
}

private func outerVirtualizationErrorChain(_ error: NSError) -> [NSError] {
  var found = [error]
  var pending = error.underlyingErrors.map { $0 as NSError }
  while !pending.isEmpty, found.count < outerVirtualizationErrorChainLimit {
    let next = pending.removeFirst()
    found.append(next)
    pending.append(contentsOf: next.underlyingErrors.map { $0 as NSError })
  }
  return found
}

func outerVirtualizationConsoleSessionLocked() -> Bool {
  let root = IORegistryGetRootEntry(kIOMainPortDefault)
  defer { IOObjectRelease(root) }
  guard
    let sessions = IORegistryEntryCreateCFProperty(
      root, "IOConsoleUsers" as CFString, kCFAllocatorDefault, 0
    )?.takeRetainedValue() as? [[String: Any]]
  else { return false }
  let own = sessions.filter {
    ($0["kCGSSessionUserIDKey"] as? NSNumber)?.uint32Value == getuid()
  }
  return !own.contains {
    ($0["kCGSSessionOnConsoleKey"] as? Bool) == true
      && ($0["CGSSessionScreenIsLocked"] as? Bool) != true
  }
}
