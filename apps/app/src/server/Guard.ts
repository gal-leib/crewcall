/**
 * Who may talk to the app's server.
 *
 * - the director alone, when the server is published on the tailnet. Tailscale Serve
 *   connects from 127.0.0.1 and names the tailnet user who sent the request
 *   in `Tailscale-User-Login`, after dropping any such header the client
 *   sent. With `OWNER_LOGIN` set, every request, reads included, must come
 *   from 127.0.0.1 and carry exactly that login; anything else is 403. A
 *   request from a tagged device carries no login and is refused too.
 *   Without `OWNER_LOGIN` (a local run) there is no identity check, and the
 *   server refuses to start with a proxy name in `ALLOWED_HOSTS`.
 * - Every request must name one of the app's hosts in `Host`, so a page on
 *   another site that rebinds its DNS to 127.0.0.1 reads nothing.
 * - A write (anything but GET and HEAD) must come from the app's own page
 *   (`Origin`) and carry `Content-Type: application/json`, so a cross-site
 *   form or a `no-cors` fetch, which can send neither, is refused before any
 *   handler runs.
 *
 * The login is trusted from any process on this machine that can reach the
 * port: the machine is the director's, and its agents already hold the Board's owner
 * credentials.
 */
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

export interface Request {
  readonly method: string
  readonly host: string | undefined
  readonly origin: string | undefined
  readonly contentType: string | undefined
  // The connection's own address, and the tailnet user Serve says sent it.
  readonly peer?: string | undefined
  readonly login?: string | undefined
}

/** Who the app answers to: the director's tailnet login, or anyone on this machine when null. */
export interface Policy {
  readonly hosts: ReadonlySet<string>
  readonly login: string | null
}

// Serve connects over IPv4 loopback.
const proxyPeers = new Set(["127.0.0.1", "::ffff:127.0.0.1"])

/** The hosts the app answers to: loopback on its port, the bound host, and any listed in `ALLOWED_HOSTS`. */
export const allowedHosts = (port: number, hostname: string, extra: ReadonlyArray<string> = []): ReadonlySet<string> =>
  new Set(
    ["127.0.0.1", "localhost", "[::1]", hostname]
      .map((host) => `${host}:${port}`)
      .concat(extra.map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0))
  )

/** The names in `hosts` that are not this machine's own: a proxy's, which needs `OWNER_LOGIN`. */
export const proxyHosts = (hosts: ReadonlySet<string>): Array<string> =>
  [...hosts].filter((host) => !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host))

/** Why a request is refused, with its status; null when it may go on. */
export const refuse = (
  request: Request,
  { hosts, login }: Policy
): { readonly status: number; readonly reason: string } | null => {
  if (login !== null) {
    const fromProxy = request.peer !== undefined && proxyPeers.has(request.peer)
    if (!fromProxy || request.login?.trim().toLowerCase() !== login.toLowerCase()) {
      return { status: 403, reason: "This app is private." }
    }
  }
  const host = request.host?.toLowerCase()
  if (host === undefined || !hosts.has(host)) return { status: 421, reason: "Unknown host." }
  if (request.method === "GET" || request.method === "HEAD") return null
  let origin: string | null = null
  try {
    origin = request.origin === undefined ? null : new URL(request.origin).host.toLowerCase()
  } catch {
    origin = null
  }
  if (origin === null || !hosts.has(origin)) return { status: 403, reason: "Writes come from the app's own page." }
  const type = request.contentType?.split(";")[0]?.trim().toLowerCase()
  if (type !== "application/json") return { status: 415, reason: "Writes are JSON." }
  return null
}

/** The guard on every route. */
export const layer = (policy: Policy) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const refused = refuse(
          {
            method: request.method,
            host: request.headers.host,
            origin: request.headers.origin,
            contentType: request.headers["content-type"],
            peer: Option.getOrUndefined(request.peerAddress),
            login: request.headers["tailscale-user-login"]
          },
          policy
        )
        if (refused !== null) {
          yield* Effect.logWarning(
            `Refused ${request.method} ${request.url} (host ${request.headers.host ?? "none"}, login ${request.headers["tailscale-user-login"] ?? "none"}): ${refused.reason}`
          )
          return HttpServerResponse.text(refused.reason, { status: refused.status })
        }
        return yield* httpEffect
      }),
    { global: true }
  )
