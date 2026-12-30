import { describe, expect, test } from "bun:test"
import { allowedHosts, proxyHosts, refuse } from "../src/server/Guard.ts"

// The write path takes only the app's own JSON writes, from its own page.
const hosts = { hosts: allowedHosts(4180, "127.0.0.1", ["board.tailnet.ts.net"]), login: null }
const write = {
  method: "POST",
  host: "127.0.0.1:4180",
  origin: "http://127.0.0.1:4180",
  contentType: "application/json"
}

describe("Guard", () => {
  test("the app's own write goes through, from any of its names", () => {
    expect(refuse(write, hosts)).toBeNull()
    expect(refuse({ ...write, host: "localhost:4180", origin: "http://localhost:4180" }, hosts)).toBeNull()
    expect(refuse({ ...write, host: "board.tailnet.ts.net", origin: "https://board.tailnet.ts.net" }, hosts)).toBeNull()
  })

  test("DNS rebinding: a request naming another host is refused, reads too", () => {
    expect(
      refuse({ method: "GET", host: "evil.example:4180", origin: undefined, contentType: undefined }, hosts)
    ).toEqual({
      status: 421,
      reason: "Unknown host."
    })
    expect(refuse({ method: "GET", host: undefined, origin: undefined, contentType: undefined }, hosts)?.status).toBe(
      421
    )
  })

  test("a cross-site write is refused: another origin, or none", () => {
    expect(refuse({ ...write, origin: "https://evil.example" }, hosts)?.status).toBe(403)
    expect(refuse({ ...write, origin: undefined }, hosts)?.status).toBe(403)
    expect(refuse({ ...write, origin: "null" }, hosts)?.status).toBe(403)
  })

  test("a write that is not JSON (a no-cors fetch, a form) is refused", () => {
    expect(refuse({ ...write, contentType: undefined }, hosts)?.status).toBe(415)
    expect(refuse({ ...write, contentType: "text/plain;charset=UTF-8" }, hosts)?.status).toBe(415)
    expect(refuse({ ...write, contentType: "application/json; charset=utf-8" }, hosts)).toBeNull()
  })

  test("reads from the app's own host need no Origin", () => {
    expect(
      refuse({ method: "GET", host: "127.0.0.1:4180", origin: undefined, contentType: undefined }, hosts)
    ).toBeNull()
  })
})

// On the tailnet, the director alone, as Tailscale Serve names them, on reads and writes.
describe("Guard: the director only", () => {
  const owner = "owner@example.com"
  const policy = {
    hosts: allowedHosts(4180, "127.0.0.1", ["board.tailnet.ts.net:8443"]),
    login: owner
  }
  const served = {
    host: "board.tailnet.ts.net:8443",
    origin: "https://board.tailnet.ts.net:8443",
    peer: "127.0.0.1",
    login: owner
  }
  const read = { ...served, method: "GET", origin: undefined, contentType: undefined }
  const post = { ...served, method: "POST", contentType: "application/json" }
  const denied = { status: 403, reason: "This app is private." }

  test("The director through Serve reads and writes", () => {
    expect(refuse(read, policy)).toBeNull()
    expect(refuse(post, policy)).toBeNull()
    // Logins are emails: their case does not matter.
    expect(refuse({ ...read, login: "Owner@Example.com" }, policy)).toBeNull()
  })

  test("no login, or anyone else's, is refused, reads included", () => {
    for (const request of [read, post]) {
      expect(refuse({ ...request, login: undefined }, policy)).toEqual(denied)
      expect(refuse({ ...request, login: "" }, policy)).toEqual(denied)
      expect(refuse({ ...request, login: "someone@example.com" }, policy)).toEqual(denied)
    }
  })

  test("the login is trusted only from 127.0.0.1, where Serve connects from", () => {
    for (const peer of ["100.101.102.103", "192.168.1.5", "::1", undefined]) {
      expect(refuse({ ...read, peer }, policy)).toEqual(denied)
      expect(refuse({ ...post, peer }, policy)).toEqual(denied)
    }
    expect(refuse({ ...read, peer: "::ffff:127.0.0.1" }, policy)).toBeNull()
  })

  test("The director still needs the app's own host, and a write its own page and JSON", () => {
    expect(refuse({ ...read, host: "evil.example" }, policy)?.status).toBe(421)
    expect(refuse({ ...post, origin: "https://evil.example" }, policy)?.status).toBe(403)
    expect(refuse({ ...post, contentType: "text/plain" }, policy)?.status).toBe(415)
  })

  test("a proxy name is anything but this machine's own", () => {
    expect(proxyHosts(allowedHosts(4180, "127.0.0.1"))).toEqual([])
    expect(proxyHosts(policy.hosts)).toEqual(["board.tailnet.ts.net:8443"])
  })
})
