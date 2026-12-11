// The mod loaded by the engine's own host: `classic.MessageDisplay` streamed flush by
// flush, and `prompt.compose`. Run with `bun tests/engine-run.ts`, which stages the folder with
// its manifest: run in place, the test host finds no manifest, fills no option default in, and
// the mod stays off.
import type { On } from 'claude-code'
import { describe, expect, test, type Engine } from 'claude-code/testing'

const FENCE = '```'
const FLOW_SECTION_ID = 'rich-format:flow'
const FACTS = { model: 'test-model', promptModel: 'test-model', tools: [] as string[], outputStyle: null }
const BASE_SECTION = { id: 'intro', text: 'base', scope: 'shared' as const }
const strip = (s: string): string => s.replace(/\x1b\[[0-9;:]*m/g, '')

/** The test's bottom of the classic chain: no settings hook changes the display. */
function engineDisplay(on: On): void {
  on('classic.MessageDisplay', () => ({}))
}

function engineCompose(on: On): void {
  on('prompt.compose', () => ({ sections: [BASE_SECTION] }))
}

/** Compose as an interactive terminal session, the only kind this mod draws in. */
async function interactive($: Engine, on: On): Promise<void> {
  engineCompose(on)
  engineDisplay(on)
  await $.prompt.compose({ ...FACTS, surfaces: ['terminal'], traits: [] })
}

/** A real delay: the sandbox has timers but this folder's tsconfig loads no lib that types them. */
const wait = (ms: number): Promise<void> =>
  new Promise(r => (globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }).setTimeout(r, ms))

const flush = (message_id: string, index: number, delta: string, final: boolean) => ({
  turn_id: 't1',
  message_id,
  index,
  delta,
  final,
})

describe('engine', () => {
  test('a flow fence split across two flushes is held, then drawn as boxes', async ($, on) => {
    await interactive($, on)
    const first = await $.classic.MessageDisplay(flush('m1', 0, `Before\n${FENCE}flow\na -> b\n`, false))
    expect(strip(first.displayContent ?? '')).toBe('Before\n')
    const second = await $.classic.MessageDisplay(flush('m1', 1, `${FENCE}\nAfter`, true))
    const text = strip(second.displayContent ?? '')
    expect(text).toContain('│ a │')
    expect(text).not.toContain(FENCE)
    expect(text.endsWith('After')).toBe(true)
  })

  test('VERIFY marks are coloured and the closer gets the LifeOS rule', async ($, on) => {
    await interactive($, on)
    const out = await $.classic.MessageDisplay(
      flush('m2', 0, '✅ VERIFY:\n\n- ✓ Tests pass.\n\n🗣️ Ada: Done.', true),
    )
    const shown = out.displayContent ?? ''
    expect(shown).toContain('\x1b[32m✓')
    expect(strip(shown)).toContain('◆ LifeOS')
    // One invisible spacer line follows the closer, so the turn timer is not flush under it.
    // The closer's emoji is drawn as its Nerd Font glyph (hooks/glyph-core.ts), as in stream.spec.ts.
    expect(strip(shown).trimEnd().endsWith('  Ada: Done.')).toBe(true)
    expect(shown.endsWith('\n\x1b[39m')).toBe(true)
  })

  test('with the option off the display is left alone', { options: { enabled: false } }, async ($, on) => {
    await interactive($, on)
    const out = await $.classic.MessageDisplay(flush('m3', 0, '✅ VERIFY:\n', true))
    expect(out.displayContent).toBeUndefined()
  })

  test('compose in an interactive terminal session adds the flow section', async ($, on) => {
    engineCompose(on)
    const out = await $.prompt.compose({ ...FACTS, surfaces: ['terminal'], traits: [] })
    expect(out.sections.map(s => s.id)).toEqual(['intro', FLOW_SECTION_ID])
  })

  test('compose in a headless session adds nothing', async ($, on) => {
    engineCompose(on)
    const out = await $.prompt.compose({ ...FACTS, surfaces: [], traits: ['print'] })
    expect(out.sections.map(s => s.id)).toEqual(['intro'])
  })

  test('a --print run is never drawn, so text and voice channels get the plain reply', async ($, on) => {
    engineCompose(on)
    engineDisplay(on)
    await $.prompt.compose({ ...FACTS, surfaces: [], traits: ['print'] })
    const out = await $.classic.MessageDisplay(flush('m5', 0, '- **Bold** bullet\n\n✅ VERIFY:\n\n- ✓ Tests pass.', true))
    expect(out.displayContent).toBeUndefined()
  })

  test('one-row list items across two flushes sit together, and an item holding a nested one keeps one blank row below it', async ($, on) => {
    await interactive($, on)
    const first = await $.classic.MessageDisplay(flush('m6', 0, '- one\n', false))
    expect(strip(first.displayContent ?? '')).toBe('• one\n')
    const second = await $.classic.MessageDisplay(flush('m6', 1, '- two\n  - nested\n\n\n- three', true))
    expect(strip(second.displayContent ?? '')).toBe('• two\n  ◦ nested\n\n• three')
  })

  test('a typed agents line is shown as written and the mod adds no second', async ($, on) => {
    await interactive($, on)
    const out = await $.classic.MessageDisplay(flush('m7', 0, 'Done.\n\n🤖 AGENTS: Opus ✓\n\n🗣️ Ada: Done.', true))
    const text = strip(out.displayContent ?? '')
    expect(text.split('AGENTS:').length - 1).toBe(1)
    expect(text).toContain('AGENTS: Opus ✓')
  })

  test('with the option off a list is left alone', { options: { enabled: false } }, async ($, on) => {
    await interactive($, on)
    const out = await $.classic.MessageDisplay(flush('m8', 0, '- one\n- two\n', true))
    expect(out.displayContent).toBeUndefined()
  })

  test('ISC-234 a table answer draws a framed grid', async ($, on) => {
    await interactive($, on)
    const out = await $.classic.MessageDisplay(flush('m4', 0, '| Model | Score |\n|---|---:|\n| Opus | 412 |\n\nDone.', true))
    const text = strip(out.displayContent ?? '')
    expect(text).toContain('╭')
    expect(text).not.toContain('|---')
    expect(text.endsWith('Done.')).toBe(true)
  })

  test('ISC-253 flushes that finish out of order still draw in flush order', async ($, on) => {
    engineCompose(on)
    // The first flush is slow below this mod, as it is live when it waits on a fetch.
    on('classic.MessageDisplay', async (_$, e) => {
      if (e.index === 0) await wait(80)
      return {}
    })
    await $.prompt.compose({ ...FACTS, surfaces: ['terminal'], traits: [] })
    const outs = await Promise.all([
      $.classic.MessageDisplay(flush('m9', 0, '◆\n\n| Probe | Note |\n|---|---|\n| One | first |\n', false)),
      $.classic.MessageDisplay(flush('m9', 1, '| Two | second |\n| Three | third |\n', false)),
      $.classic.MessageDisplay(flush('m9', 2, '\nDone.\n\n🗣️ Ada: Done.', true)),
    ])
    const text = strip(outs.map(o => o.displayContent ?? '').join(''))
    expect(text).not.toContain('| Two |')
    expect(text.split('╭').length - 1).toBe(1)
    expect(text).toContain('│ Three │')
    expect(text.split('◆ LifeOS').length - 1).toBe(1)
    expect(text.indexOf('◆ LifeOS') >= 0 && text.indexOf('◆ LifeOS') < text.indexOf('╭')).toBe(true)
  })
})
