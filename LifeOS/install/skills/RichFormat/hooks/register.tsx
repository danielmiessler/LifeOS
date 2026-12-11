// rich-format: draws flow and chart fences, diffs, coloured labels, callout bars, VERIFY
// marks and the LifeOS rule above the closer, in the terminal. It hooks three events:
// - `prompt.compose`: the section that teaches the drawable fences, terminal sessions only.
// - `classic.MessageDisplay`: each batch of finished lines while an answer streams; the
//   engine shows what the hook returns instead. On the main screen (the classic layout) that
//   drawing is the answer's first and only copy, so nothing repaints. The engine raises the
//   next flush without waiting for this one's result, so a message's flushes are queued and
//   drawn one at a time in flush order (hooks/order.ts).
// - `ui.render` on AssistantMessage, matched to the fullscreen layout alone. Fullscreen draws
//   the transcript as a tree and asks again whenever the pane's width changes, so the hook
//   redraws each message from its markdown source at the width it is given (hooks/settled.ts):
//   wrapped bullets, tables, diagrams and rules follow a resize, narrow to wide and back.
//   On the main screen, leave finished answers to the engine to avoid drawing a long answer
//   twice. tests/hooked-events.check.ts checks the fullscreen matcher.
// The flush that holds the closer also asks `HookBridge.ts agents-line` for the turn's agents line, drawn as the
// `🤖 AGENTS:` field above the closer unless the reply typed one (hooks/agents.ts), and kept for the fullscreen redraw.
// A closed `workflow` fence draws as the run's live card from `HookBridge.ts workflow-card`
// (WORKFLOW BOARD ISA F7), fetched only for the flush that closes it, and fetched again in
// fullscreen when the width it was drawn at changes.
import type { Register } from 'claude-code'

import { fetchAgentsLine } from './agents'
import { composeSections, fetchBandState, FLOW_SECTION_ID, isDrawnSession } from './core'
import { KeyedQueue } from './order'
import { drawSettled, drawSettledTree, MessageStore, type SettledSource } from './settled'
import { GUTTER, needsAgents, needsBand, needsWidth, newStreamState, renderLines, splitDelta, workflowRunIds, type StreamState } from './stream'
import { fetchWorkflowCards, withWorkflowFence } from './workflow'

const DEFAULT_COLUMNS = 80
const WIDTH_TTL_MS = 5000

// The terminal's size as `rows cols`. A child of `$.process.run` has no controlling
// terminal, so `/dev/tty` fails there ("Device not configured") and every answer was
// wrapped at the 80-column fallback, a narrow strip on a wide desktop pane (2026-11-03).
// The engine itself holds the pane's tty, so the probe walks up the child's ancestors to
// the first one with a tty and reads that device by path. Fixed script, no input.
export const SIZE_PROBE = [
  '/bin/sh',
  '-c',
  [
    '/bin/stty -f /dev/tty size 2>/dev/null && exit 0',
    'p=$PPID',
    'while [ -n "$p" ] && [ "$p" -gt 1 ]; do',
    '  t=$(/bin/ps -o tty= -p "$p" | tr -d " ")',
    '  case "$t" in ""|"??") ;; *) exec /bin/stty -f "/dev/$t" size ;; esac',
    '  p=$(/bin/ps -o ppid= -p "$p" | tr -d " ")',
    'done',
    'exit 1',
  ].join('\n'),
] as const
const MAX_OPEN_MESSAGES = 32

/** Streamed messages kept for the fullscreen redraw; an older one keeps the drawing it streamed with. */
const MAX_KEPT_MESSAGES = 400

/** Workflow cards kept by run and width; past this the oldest goes and is fetched again if drawn. */
const MAX_KEPT_CARDS = 64

const CARD_KEY = (runId: string, columns: number): string => `${runId}@${columns}`

export const register: Register = (on, options) => {
  // The load fills the manifest default (true) in, so only a stored boolean `true` draws.
  const enabled = options.enabled === true

  const states = new Map<string, StreamState>()
  const kept = new MessageStore(MAX_KEPT_MESSAGES)
  // Workflow cards by `run@columns`, so a redraw at a width already seen fetches nothing.
  const cardsAt = new Map<string, readonly string[]>()
  const keepCard = (key: string, card: readonly string[]): void => {
    cardsAt.delete(key)
    cardsAt.set(key, card)
    while (cardsAt.size > MAX_KEPT_CARDS) cardsAt.delete(cardsAt.keys().next().value!)
  }
  let width = { columns: DEFAULT_COLUMNS, at: 0 }
  // The transcript width the fullscreen layout last reported; 0 until it has (always 0 on the main screen).
  let viewColumns = 0

  // Set by each compose; starts false so a run that never proved itself interactive stays plain.
  let drawn = false

  on('prompt.compose', async ($, e, next) => {
    drawn = isDrawnSession(e)
    return withWorkflowFence(composeSections(e, await next(e), enabled), FLOW_SECTION_ID)
  })

  // One flush of a message at a time, in the order the engine raised them: a flush that waits on a
  // fetch would otherwise be drawn after the ones behind it, from a stream state they had already moved on.
  const flushes = new KeyedQueue()

  on('classic.MessageDisplay', ($, e, next) => {
    // Off or never drawn: straight through, as before the queue, so no flush waits on another.
    if (!enabled || !drawn) return next(e)
    return flushes.run(e.message_id, async () => {
      const below = await next(e)
      try {
        let state = states.get(e.message_id)
        if (!state) {
          state = newStreamState()
          states.set(e.message_id, state)
          while (states.size > MAX_OPEN_MESSAGES) states.delete(states.keys().next().value!)
        }
        const lines = splitDelta(e.delta)

        if (viewColumns > 0) {
          // Fullscreen: the width the transcript is drawn at, which a docked pane narrows.
          width = { columns: viewColumns, at: Date.now() }
        } else if (needsWidth(state, lines) && Date.now() - width.at > WIDTH_TTL_MS) {
          try {
            const r = await $.process.run(SIZE_PROBE, { timeoutMs: 1000 })
            const cols = Number(r.stdout.trim().split(/\s+/)[1])
            if (r.exitCode === 0 && cols >= 20) width = { columns: cols, at: Date.now() }
          } catch {}
        }

        // The closer's flush asks for the ISA state and the turn's agents line side by side, each bounded by its own timeout.
        const [band, agents] = await Promise.all([
          needsBand(state, lines)
            ? fetchBandState({
                root: $.plugin.root,
                sessionId: () => $.session.id(),
                run: (argv, init) => $.process.run(argv, init),
              })
            : null,
          needsAgents(state, lines)
            ? fetchAgentsLine({
                root: $.plugin.root,
                sessionId: () => $.session.id(),
                run: (argv, init) => $.process.run(argv, init),
              })
            : null,
        ])

        // Read before renderLines moves the state on: the workflow fences this flush closes.
        const runIds = workflowRunIds(state, lines)
        const cards =
          runIds.length > 0
            ? await fetchWorkflowCards(
                {
                  root: $.plugin.root,
                  sessionId: () => $.session.id(),
                  run: (argv, init) => $.process.run(argv, init),
                },
                runIds,
                Math.max(width.columns - GUTTER, 20),
              )
            : undefined
        if (cards) for (const [id, card] of cards) keepCard(CARD_KEY(id, width.columns), card)

        const out = renderLines(state, lines, e.final, { columns: width.columns, band, cards, agents })
        if (e.final) states.delete(e.message_id)
        const tail = out.length > 0 && e.delta.endsWith('\n') ? '\n' : ''
        const shown = out.join('\n') + tail
        kept.flush(e.message_id, e.index, e.delta, shown, e.final, band, cards, agents)
        return { ...below, displayContent: shown }
      } catch {
        states.delete(e.message_id)
        return below
      }
    })
  })

  on('ui.render', { component: 'AssistantMessage', viewport: { isFullscreen: true } }, async ($, e, next) => {
    if (!enabled || e.surface !== 'terminal' || e.props.isSummary === true) return next(e)
    const columns = e.viewport?.columns ?? 0
    if (columns < 20) return next(e)
    viewColumns = columns
    try {
      const rec = kept.find(e.requestId, e.props.text)
      let src: SettledSource
      if (rec) {
        src = { raw: rec.raw, final: rec.final, band: rec.band, cards: rec.cards, agents: rec.agents }
      } else if (drawn && !e.props.text.includes('\x1b')) {
        // Never streamed through this mod (a resumed session, a message from before a reload): its own markdown.
        src = { raw: e.props.text, final: true, band: null }
      } else {
        return next(e)
      }

      if (rec && rec.cards.size > 0) {
        // A card is drawn to a width: fetch each run again for this one, once per width.
        const missing = [...rec.cards.keys()].filter(id => !cardsAt.has(CARD_KEY(id, columns)))
        if (missing.length > 0) {
          const fresh = await fetchWorkflowCards(
            {
              root: $.plugin.root,
              sessionId: () => $.session.id(),
              run: (argv, init) => $.process.run(argv, init),
            },
            missing,
            Math.max(columns - GUTTER, 20),
          )
          for (const id of missing) keepCard(CARD_KEY(id, columns), fresh.get(id) ?? rec.cards.get(id)!)
        }
        src = { ...src, cards: new Map([...rec.cards.keys()].map(id => [id, cardsAt.get(CARD_KEY(id, columns)) ?? rec.cards.get(id)!])) }
      }

      const blocks = drawSettled(src, columns)
      if (blocks.length === 0) return next(e)
      const { Box, Text, Markdown } = $.ui.resolve(e)
      return drawSettledTree(blocks, { Box, Text, Markdown }, e.props.isFirstOfReply)
    } catch {
      return next(e)
    }
  })
}
