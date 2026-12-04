import { Option } from "effect"

export function e164(input: string): Option.Option<string> {
  const trimmed = input.trim()
  const digits = trimmed.replace(/\D/gu, "")
  if (trimmed.startsWith("+"))
    return digits.length >= 8 && digits.length <= 15
      ? Option.some(`+${digits}`)
      : Option.none()
  if (digits.length === 10) return Option.some(`+1${digits}`)
  if (digits.length === 11 && digits.startsWith("1"))
    return Option.some(`+${digits}`)
  return Option.none()
}

export function prettyPhone(number: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/u.exec(number)
  return match === null ? number : `+1 (${match[1]}) ${match[2]}-${match[3]}`
}

export function sameHandle(left: string, right: string): boolean {
  const first = e164(left)
  const second = e164(right)
  return Option.isSome(first) && Option.isSome(second)
    ? first.value === second.value
    : left.trim().toLowerCase() === right.trim().toLowerCase()
}
