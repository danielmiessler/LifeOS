import { describe, expect, test } from "bun:test"
import { bannerCode, bannerSequence, isOwnTerminal, parseTerminal, showTerminalBanner } from "./terminal-banner.ts"

const ESC = "\u001b", BEL = "\u0007"

describe("bannerCode", () => {
  test("Ghostty-family terminals and WezTerm use OSC 777", () => {
    for (const p of ["rex", "ghostty", "WezTerm", " Rex "]) expect(bannerCode(p)).toBe("osc777")
  })
  test("iTerm2 uses OSC 9", () => expect(bannerCode("iTerm.app")).toBe("osc9"))
  test("Apple Terminal, unknown and missing programs have no code", () => {
    for (const p of ["Apple_Terminal", "vscode", "", undefined]) expect(bannerCode(p)).toBeNull()
  })
})

describe("bannerSequence", () => {
  test("OSC 777 carries title and body in their fields", () => {
    expect(bannerSequence("osc777", "Kai says", "Done.")).toBe(`${ESC}]777;notify;Kai says;Done.${BEL}`)
  })
  test("OSC 9 leads the single field with the title", () => {
    expect(bannerSequence("osc9", "Kai · fix login", "Done.")).toBe(`${ESC}]9;Kai · fix login: Done.${BEL}`)
  })
  test("control characters cannot end the code early or start another", () => {
    const seq = bannerSequence("osc777", `a${BEL}b`, `x${ESC}]52;c;evil${BEL}y\u009cz`)
    const inner = seq.slice(2, -1)
    expect(inner).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    expect(seq.endsWith(BEL)).toBe(true)
  })
  test("a semicolon in the OSC 777 title cannot shift text into the body field", () => {
    expect(bannerSequence("osc777", "a;b", "c")).toBe(`${ESC}]777;notify;a,b;c${BEL}`)
  })
  test("long text is cut", () => {
    expect(bannerSequence("osc9", "", "x".repeat(2000)).length).toBeLessThan(420)
  })
})

describe("isOwnTerminal", () => {
  test("only terminal device paths pass", () => {
    for (const p of ["/etc/passwd", "/dev/null", "/dev/ttys003/../../etc/passwd", "/tmp/ttys003", "/dev/disk0"]) {
      expect(isOwnTerminal(p)).toBe(false)
    }
  })
  test("a device path that does not exist fails", () => expect(isOwnTerminal("/dev/ttys9999")).toBe(false))
})

describe("parseTerminal", () => {
  test("reads tty and program", () => expect(parseTerminal({ tty: "/dev/ttys003", program: "rex" })).toEqual({ tty: "/dev/ttys003", program: "rex" }))
  test("anything malformed is no target", () => {
    for (const v of [undefined, null, "x", 3, {}, { tty: 1, program: "rex" }, { tty: "/dev/ttys003" }]) expect(parseTerminal(v)).toBeNull()
  })
})

describe("showTerminalBanner falls back", () => {
  test("no target, unknown terminal, or a path that is not a terminal is false, so osascript runs", () => {
    expect(showTerminalBanner(null, "t", "m")).toBe(false)
    expect(showTerminalBanner({ tty: "/dev/ttys003", program: "Apple_Terminal" }, "t", "m")).toBe(false)
    expect(showTerminalBanner({ tty: "/etc/hosts", program: "rex" }, "t", "m")).toBe(false)
  })
})
