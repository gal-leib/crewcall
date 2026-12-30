import * as Crypto from "node:crypto"
import type { Role } from "./LaunchRecord.ts"

/** A retry must derive the same key as the original write. */
export const keysOf =
  (role: Role | "monitor") =>
  (...parts: ReadonlyArray<string>) =>
    `${role}-${Crypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`
