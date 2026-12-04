import Foundation

private let outerVirtualizationErrorDetailLimit = 512
private let outerVirtualizationErrorTextLimit = 160
private let outerVirtualizationUnderlyingErrorLimit = 4
private let outerVirtualizationPathEnds: Set<Character> = ["”", "\"", "'", ")", "]", ",", ";", "\n"]
private let outerVirtualizationPathStarts: Set<Character> = [" ", "“", "\"", "'", "(", "[", "=", ":"]

func outerVirtualizationErrorDetail(
  _ context: String,
  _ error: any Error,
  privateStateRoot: URL
) -> String {
  let nsError = error as NSError
  let explanation = [
    outerVirtualizationOwnDescription(nsError),
    nsError.localizedFailureReason,
    nsError.localizedRecoverySuggestion,
  ]
  .compactMap { $0 }
  .map {
    outerVirtualizationClipped(outerVirtualizationSentence($0), to: outerVirtualizationErrorTextLimit)
  }
  .reduce(into: [String]()) { kept, part in
    if !part.isEmpty && !kept.contains(where: { $0.contains(part) }) { kept.append(part) }
  }
  .joined(separator: " ")
  let codes = ([nsError] + outerVirtualizationUnderlyingErrors(of: nsError)).enumerated().map {
    index, error in
    let code = "\(error.domain) \(error.code)"
    guard index > 0, let description = outerVirtualizationOwnDescription(error) else { return code }
    return "\(code) “\(outerVirtualizationClipped(description, to: outerVirtualizationErrorTextLimit))”"
  }
  let opening = outerVirtualizationRedactedHostPaths(
    explanation.isEmpty ? "\(context)." : "\(context): \(explanation)",
    keeping: privateStateRoot
  )
  let tag = outerVirtualizationClipped(
    outerVirtualizationRedactedHostPaths(
      "[\(codes.joined(separator: " < "))]", keeping: privateStateRoot),
    to: outerVirtualizationErrorDetailLimit / 2
  )
  return outerVirtualizationClipped(
    opening,
    to: outerVirtualizationErrorDetailLimit - tag.utf16.count - 1
  ) + " " + tag
}

private func outerVirtualizationUnderlyingErrors(of error: NSError) -> [NSError] {
  var found: [NSError] = []
  var pending = error.underlyingErrors.map { $0 as NSError }
  while !pending.isEmpty, found.count < outerVirtualizationUnderlyingErrorLimit {
    let next = pending.removeFirst()
    found.append(next)
    pending.append(contentsOf: next.underlyingErrors.map { $0 as NSError })
  }
  return found
}

private func outerVirtualizationOwnDescription(_ error: NSError) -> String? {
  let description = error.localizedDescription
  guard !description.isEmpty, !description.contains("\(error.domain) error \(error.code)")
  else { return nil }
  return description
}

private func outerVirtualizationSentence(_ text: String) -> String {
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  guard let last = trimmed.last else { return trimmed }
  return ".!?".contains(last) ? trimmed : trimmed + "."
}

private func outerVirtualizationClipped(_ text: String, to limit: Int) -> String {
  guard text.utf16.count > limit else { return text }
  var kept = ""
  var used = 1
  for character in text {
    let width = String(character).utf16.count
    guard used + width <= limit else { break }
    kept.append(character)
    used += width
  }
  return kept + "…"
}

private func outerVirtualizationRedactedHostPaths(_ text: String, keeping root: URL) -> String {
  let forms = Set(
    [
      root.path,
      root.standardizedFileURL.path,
      root.resolvingSymlinksInPath().path,
      root.absoluteString,
      root.resolvingSymlinksInPath().absoluteString,
    ].map { $0.hasSuffix("/") ? String($0.dropLast()) : $0 }
  )
  .filter { $0.count > 1 }
  .sorted { $0.count > $1.count }
  let kept = forms.reduce(text) { value, form in
    value.replacingOccurrences(of: form, with: "<VM folder>")
  }
  var redacted = ""
  var previous: Character? = nil
  var inPath = false
  for character in kept {
    if inPath {
      if outerVirtualizationPathEnds.contains(character) {
        inPath = false
        redacted.append(character)
      }
    } else if character == "/" && (previous.map(outerVirtualizationPathStarts.contains) ?? true) {
      inPath = true
      redacted.append("<host path>")
    } else {
      redacted.append(character)
    }
    previous = character
  }
  return redacted
}
