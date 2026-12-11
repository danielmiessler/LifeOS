// Runs async jobs that share a key one at a time, in the order they were queued.
//
// The engine raises `classic.MessageDisplay` once per flush of a message and does not wait for
// one call's result before it raises the next. A flush that fetches something (the pane's width,
// the ISA state, a workflow card) therefore finishes after later flushes that fetch nothing.
// The stream state is one object per message that every flush moves on, so flushes drawn out
// of order cut a table in two, left its later rows as raw pipes and put the rule after the
// table; and the text the engine then held matched no kept message, so fullscreen never drew
// it again at a new width (2026-12-04). Queued by message, each flush starts only when the one
// before it has settled, whatever either of them waits on.

export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>()

  /** Keys with a job still queued or running. */
  get size(): number {
    return this.tails.size
  }

  /** Runs `job` after every job queued earlier under `key` has settled; a failed job never blocks the next. */
  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(job)
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return result
  }
}
