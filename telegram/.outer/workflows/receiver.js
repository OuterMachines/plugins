async function callable(name) {
  const address = "outer://system/task/callables/" + name
  let cursor
  do {
    const page = await tools.search({
      limit: 100,
      ...(cursor ? { cursor } : {}),
    })
    const entry = page.items.find((item) => item.callableAddress === address)
    if (entry)
      return entry.path
        .split(".")
        .slice(1)
        .reduce((value, key) => value[key], tools)
    cursor = page.nextCursor
  } while (cursor)
  throw new Error("The Telegram receiver requires the callable " + name)
}

const WINDOWS = 12

function windowEnd(value, depth) {
  if (value === null || typeof value !== "object" || depth > 4) return null
  if (typeof value.outcome === "string" && typeof value.summary === "string")
    return value
  for (const key of Object.keys(value)) {
    const found = windowEnd(value[key], depth + 1)
    if (found !== null) return found
  }
  return null
}

const receive = await callable("receive_messages")
let received = 0
for (let window = 0; window < WINDOWS; window++) {
  const answer = await receive({})
  if (!answer.ok) {
    if (String(answer.error.message).includes("interrupted: ")) continue
    return answer.error.message
  }
  const ended = windowEnd(answer.data, 0)
  if (ended === null) return JSON.stringify(answer.data)
  received += ended.received
  if (ended.outcome !== "elapsed") return ended.summary
}
return "Received " + received + " Telegram messages in this run."
