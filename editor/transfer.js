// Orca admits a limited number of calls from a view (120 in 10 seconds) and refuses the rest with
// `rate_limited`. A refused call never ran, so it can be sent again.
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Runs `call`, and again after a rate-limit refusal: after `retryAfterMs` when Orca gives it, else
 * after a growing delay. Gives up, with Orca's error, once it would wait over `maxWaitMs` in all.
 */
export async function withRateLimitRetry(call, { maxWaitMs = 60_000, cancelled = () => false, sleep = defaultSleep } = {}) {
  let waited = 0
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call()
    } catch (error) {
      if (error?.code !== 'rate_limited') throw error
      // A little over what Orca asks: its window and this timer need not agree to the millisecond.
      const delay = Number.isFinite(error.retryAfterMs) ? Math.max(0, error.retryAfterMs) + 50 : Math.min(5000, 500 * 2 ** attempt)
      if (cancelled() || waited + delay > maxWaitMs) throw error
      await sleep(delay)
      waited += delay
      if (cancelled()) throw error
    }
  }
}

/** Returns a function to await before each call, so that at most `max` start in any `perMs`. */
export function createPacer({ max, perMs, now = Date.now, sleep = defaultSleep }) {
  const starts = []
  return async () => {
    for (;;) {
      const time = now()
      while (starts.length && starts[0] <= time - perMs) starts.shift()
      if (starts.length < max) {
        starts.push(time)
        return
      }
      await sleep(starts[0] + perMs - time)
    }
  }
}
