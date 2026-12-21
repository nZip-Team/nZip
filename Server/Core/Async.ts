/** The reason an aborted signal carries, as an Error */
export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'))
}

/** A counting semaphore: at most `size` holders at once, the rest wait in order */
export class Slots {
  private free: number
  private waiting: (() => void)[] = []

  constructor(size: number) {
    this.free = Math.max(1, size)
  }

  /** Waits for a slot; the returned function gives it back */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    if (this.free > 0) {
      this.free--
      return Promise.resolve(this.releaser())
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(this.releaser())
      }
      const onAbort = () => {
        this.waiting = this.waiting.filter((waiter) => waiter !== grant)
        reject(abortReason(signal!))
      }
      this.waiting.push(grant)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private releaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiting.shift()
      if (next) next()
      else this.free++
    }
  }
}
