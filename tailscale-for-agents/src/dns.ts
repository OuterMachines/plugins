import { Effect } from "effect"
import { PrivateNetworkError } from "@outer/services/private-network"

export const dnsAddresses = (encoded: string, requestedName: string) =>
  Effect.try({
    try: () => {
      const bytes = Buffer.from(encoded, "base64")
      if (
        bytes.length < 12 ||
        bytes.length > 65535 ||
        (bytes.readUInt16BE(2) & 0x8000) === 0 ||
        (bytes.readUInt16BE(2) & 0x020f) !== 0 ||
        bytes.readUInt16BE(4) !== 1
      )
        throw new Error("Invalid private DNS response")
      const nameAt = (offset: number) => {
        let cursor = offset
        let next = offset
        let jumped = false
        const labels: Array<string> = []
        const seen = new Set<number>()
        for (let steps = 0; steps < 128; steps += 1) {
          if (cursor >= bytes.length || seen.has(cursor))
            throw new Error("Invalid DNS name")
          seen.add(cursor)
          const length = bytes[cursor]!
          if ((length & 0xc0) === 0xc0) {
            if (cursor + 1 >= bytes.length)
              throw new Error("Invalid DNS pointer")
            if (!jumped) next = cursor + 2
            cursor = ((length & 0x3f) << 8) | bytes[cursor + 1]!
            jumped = true
            continue
          }
          if (length > 63 || cursor + 1 + length > bytes.length)
            throw new Error("Invalid DNS label")
          cursor += 1
          if (length === 0)
            return {
              name: labels.join(".").toLowerCase(),
              next: jumped ? next : cursor,
            }
          labels.push(bytes.subarray(cursor, cursor + length).toString("ascii"))
          cursor += length
        }
        throw new Error("DNS name exceeds limit")
      }
      const question = nameAt(12)
      if (question.name !== requestedName.toLowerCase().replace(/\.$/u, ""))
        throw new Error("Private DNS question mismatch")
      if (
        question.next + 4 > bytes.length ||
        ![1, 28].includes(bytes.readUInt16BE(question.next)) ||
        bytes.readUInt16BE(question.next + 2) !== 1
      )
        throw new Error("Invalid private DNS question")
      let cursor = question.next + 4
      const addresses: Array<{
        readonly name: string
        readonly address: string
      }> = []
      const aliases = new Map<string, string>()
      const answers = bytes.readUInt16BE(6)
      for (let index = 0; index < answers; index += 1) {
        const name = nameAt(cursor)
        cursor = name.next
        if (cursor + 10 > bytes.length) throw new Error("Truncated DNS answer")
        const type = bytes.readUInt16BE(cursor)
        const family = bytes.readUInt16BE(cursor + 2)
        const length = bytes.readUInt16BE(cursor + 8)
        cursor += 10
        if (cursor + length > bytes.length)
          throw new Error("Truncated DNS data")
        if (family === 1 && type === 5) {
          const alias = nameAt(cursor)
          if (alias.next !== cursor + length)
            throw new Error("Invalid private DNS alias")
          aliases.set(name.name, alias.name)
        }
        if (family === 1 && type === 1 && length === 4)
          addresses.push({
            name: name.name,
            address: [...bytes.subarray(cursor, cursor + 4)].join("."),
          })
        if (family === 1 && type === 28 && length === 16)
          addresses.push({
            name: name.name,
            address: Array.from({ length: 8 }, (_, i) =>
              bytes.readUInt16BE(cursor + i * 2).toString(16),
            ).join(":"),
          })
        cursor += length
      }
      const names = new Set([question.name])
      let next = aliases.get(question.name)
      while (next !== undefined) {
        if (names.has(next)) throw new Error("Private DNS alias cycle")
        names.add(next)
        next = aliases.get(next)
      }
      if (addresses.some((address) => !names.has(address.name)))
        throw new Error("Private DNS answer mismatch")
      return [...new Set(addresses.map((address) => address.address))]
    },
    catch: () =>
      new PrivateNetworkError({
        code: "destination",
        message: "Private DNS did not return a valid address set.",
      }),
  })
