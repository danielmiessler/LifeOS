/**
 * A sleep that can be woken early. The main loop waits up to a minute between ticks; a plain Bun.sleep cannot be
 * interrupted, so SIGTERM waited out the sleep and a unit with TimeoutStopSec=5 killed Pulse mid-cleanup
 * (public issue #2599, @MatiasBarboza).
 */
export interface CancellableSleep {
  /** Resolves when `ms` have passed or `cancel()` is called, whichever is first. Never rejects. */
  promise: Promise<void>
  /** Wake the sleeper now. Safe to call more than once, or after the sleep ended. */
  cancel: () => void
}

export function cancellableSleep(ms: number): CancellableSleep {
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    wake = resolve
    timer = setTimeout(resolve, Math.max(0, ms))
  })
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer)
      wake()
    },
  }
}
