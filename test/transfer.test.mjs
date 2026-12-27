import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPacer, withRateLimitRetry } from '../editor/transfer.js'

/** A clock that only moves when something sleeps. */
function fakeClock() {
  const clock = { time: 0, slept: [] }
  clock.now = () => clock.time
  clock.sleep = async (ms) => {
    clock.slept.push(ms)
    clock.time += ms
  }
  return clock
}

/** Orca's sliding window: at most `max` calls per `perMs`, refusals not counted. */
function orcaBudget(clock, max = 120, perMs = 10_000) {
  const times = []
  return () => {
    while (times.length && times[0] <= clock.time - perMs) times.shift()
    if (times.length >= max) {
      throw Object.assign(new Error('请求过多'), { code: 'rate_limited', retryAfterMs: times[0] + perMs - clock.time })
    }
    times.push(clock.time)
  }
}

test('a call refused for the rate limit waits as long as Orca asks, then goes through', async () => {
  const clock = fakeClock()
  const admit = orcaBudget(clock)
  const got = []
  for (let index = 0; index < 164; index += 1) {
    got.push(await withRateLimitRetry(async () => (admit(), index), clock))
  }
  assert.deepEqual(got, Array.from({ length: 164 }, (_, index) => index))
  assert.equal(clock.slept.length, 1)
  assert.ok(clock.time >= 10_000 && clock.time < 11_000)
})

test('without retryAfterMs the wait backs off, and it gives up in the end', async () => {
  const clock = fakeClock()
  const refused = Object.assign(new Error('too many'), { code: 'rate_limited' })
  await assert.rejects(withRateLimitRetry(async () => { throw refused }, { ...clock, maxWaitMs: 20_000 }), refused)
  assert.ok(clock.slept[1] > clock.slept[0])
  assert.ok(clock.time <= 20_000)
})

test('other errors are not retried', async () => {
  const clock = fakeClock()
  let calls = 0
  await assert.rejects(withRateLimitRetry(async () => { calls += 1; throw Object.assign(new Error('gone'), { code: 'conflict' }) }, clock))
  assert.equal(calls, 1)
})

test('a cancelled call is not sent again', async () => {
  const clock = fakeClock()
  let calls = 0
  const run = withRateLimitRetry(async () => { calls += 1; throw Object.assign(new Error('x'), { code: 'rate_limited' }) }, { ...clock, cancelled: () => calls > 0 })
  await assert.rejects(run)
  assert.equal(calls, 1)
})

test('the pacer leaves room in each window and does not delay a small PDF', async () => {
  const clock = fakeClock()
  const pace = createPacer({ max: 90, perMs: 10_000, ...clock })
  for (let i = 0; i < 90; i += 1) await pace()
  assert.equal(clock.time, 0)
  await pace()
  assert.equal(clock.time, 10_000)
})
