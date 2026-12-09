import fs from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

import { Effect, Context as EffectContext, Layer } from "effect"

export interface IMessageServerConfigApi {
  readonly chatDbPath: string
  readonly accessFilePath: string
  readonly pairingsFilePath: string
  readonly userDataDir: string
  readonly spaceId: string | undefined
}

class MissingIMessageServerConfigError extends Error {
  readonly missingKeys: string[]

  constructor(missingKeys: string[]) {
    super(
      `iMessage app socket skipped startup because setup is incomplete. Missing: ${missingKeys.join(", ")}.`,
    )
    this.name = "MissingIMessageServerConfigError"
    this.missingKeys = missingKeys
  }
}

export function isMissingIMessageServerConfigError(
  error: unknown,
): error is MissingIMessageServerConfigError {
  return error instanceof MissingIMessageServerConfigError
}

function readIMessageServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): IMessageServerConfigApi {
  const accessFilePath = env.OUTER_IMESSAGE_ACCESS_FILE || ""
  const pairingsFilePath = env.OUTER_IMESSAGE_PAIRINGS_FILE || ""
  const chatDbPath =
    env.OUTER_IMESSAGE_DB_PATH ||
    path.join(homedir(), "Library", "Messages", "chat.db")

  const missingKeys = [
    accessFilePath ? "" : "OUTER_IMESSAGE_ACCESS_FILE",
    pairingsFilePath ? "" : "OUTER_IMESSAGE_PAIRINGS_FILE",
  ].filter(Boolean)
  if (missingKeys.length > 0) {
    throw new MissingIMessageServerConfigError(missingKeys)
  }

  fs.mkdirSync(path.dirname(accessFilePath), { recursive: true })
  fs.mkdirSync(path.dirname(pairingsFilePath), { recursive: true })

  return {
    chatDbPath,
    accessFilePath,
    pairingsFilePath,
    userDataDir: path.dirname(pairingsFilePath),
    spaceId: env.OUTER_IMESSAGE_SPACE_ID || undefined,
  }
}

export class IMessageServerConfig extends EffectContext.Service<
  IMessageServerConfig,
  IMessageServerConfigApi
>()("@outer/plugin-imessage/IMessageServerConfig") {
  static readonly layer = Layer.effect(
    this,
    Effect.sync(() => IMessageServerConfig.of(readIMessageServerConfig())),
  )
}
