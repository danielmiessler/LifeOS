import { describe, expect, test } from "bun:test"
import { parseTailnetAccess, frontDoorHost } from "./tailnet-identity.ts"

const base = { principalLogin: "principal", allowedDevices: [{ ips: ["100.1.1.1"] }] }

describe("parseTailnetAccess publicHosts (unchanged behaviour)", () => {
  test("a bridge port is replaced by Pulse's own port", () => {
    const a = parseTailnetAccess({ ...base, publicHosts: ["box.tail.ts.net:8443"] }, 31337)
    expect([...a.hosts]).toEqual(["box.tail.ts.net:31337"])
  })
  test("publicHosts never admit a bare name or another port", () => {
    const a = parseTailnetAccess({ ...base, publicHosts: ["box.tail.ts.net:8443", "box", "box.tail.ts.net:443"] }, 31337)
    expect(a.hosts.has("box.tail.ts.net")).toBe(false)
    expect(a.hosts.has("box")).toBe(false)
    expect(a.hosts.has("box.tail.ts.net:8443")).toBe(false)
  })
})

describe("frontDoors: Host values of any proxy or tunnel that forwards to Pulse", () => {
  test("a name with no port is admitted as the browser sends it on 443 or 80", () => {
    const a = parseTailnetAccess({ ...base, frontDoors: ["pulse.example.com"] }, 31337)
    expect(a.hosts.has("pulse.example.com")).toBe(true)
    expect(a.problem).toBe(null)
  })
  test("a default port is dropped, another port is kept as written", () => {
    const a = parseTailnetAccess({ ...base, frontDoors: ["Box.Tail.ts.net:443", "box.tail.ts.net:80", "box.tail.ts.net:8443"] }, 31337)
    expect([...a.hosts].sort()).toEqual(["box.tail.ts.net", "box.tail.ts.net:8443"])
  })
  test("entries that are not a bare host[:port] are ignored", () => {
    const a = parseTailnetAccess({ ...base, frontDoors: ["https://evil.example", "a/b", "u@host", "*.example.com", "", 7, "host:99999", "host:abc"] }, 31337)
    expect(a.hosts.size).toBe(0)
    expect(a.problem).toBe("tailnet access file lists no publicHosts or frontDoors")
  })
  test("frontDoors and publicHosts combine", () => {
    const a = parseTailnetAccess({ ...base, publicHosts: ["box.tail.ts.net:8443"], frontDoors: ["box.tail.ts.net"] }, 31337)
    expect([...a.hosts].sort()).toEqual(["box.tail.ts.net", "box.tail.ts.net:31337"])
  })
  test("frontDoorHost normalises one entry", () => {
    expect(frontDoorHost(" Pulse.Example.com:443 ")).toBe("pulse.example.com")
    expect(frontDoorHost("[fd7a::1]:8443")).toBe("[fd7a::1]:8443")
    expect(frontDoorHost("[fd7a::1]:443")).toBe("[fd7a::1]")
    expect(frontDoorHost("http://x")).toBe(null)
  })
})
