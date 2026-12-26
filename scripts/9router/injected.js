// @ts-check
/**
 * Code that runs inside 9router's pages: a patch writes each function there as text, so it may use nothing
 * from this file.
 */

/**
 * Tests keys ten at a time. It reports through the state of the page's own one-by-one run, so the summary,
 * the badges and the Stop button are the ones already there.
 *
 * @param {{ connections: { id: string }[], stop: { current: boolean }, setRunning: Function, setStopping: Function, setCurrent: Function, setResults: Function, setSummary: Function }} page
 */
export async function testTogether({ connections, stop, setRunning, setStopping, setCurrent, setResults, setSummary }) {
  const total = connections.length
  let next = 0
  let passed = 0
  let failed = 0
  const report = stopped => setSummary({ total, completed: passed + failed, passed, failed, stopped })
  const mark = (id, state, error = null) => setResults(results => ({ ...results, [id]: { state, error } }))
  const work = async () => {
    while (next < total && !stop.current) {
      const { id } = connections[next++]
      setCurrent(id)
      mark(id, 'testing')
      try {
        const answer = await (await fetch(`/api/providers/${id}/test`, { method: 'POST' })).json()
        answer.valid ? passed++ : failed++
        mark(id, answer.valid ? 'success' : 'failed', answer.valid ? null : answer.error || null)
      }
      catch (error) {
        failed++
        mark(id, 'failed', error.message || 'Test failed')
      }
      report(false)
    }
  }
  stop.current = false
  setRunning(true)
  setStopping(false)
  setResults(Object.fromEntries(connections.map(({ id }) => [id, { state: 'queued', error: null }])))
  report(false)
  await Promise.all(Array.from({ length: 10 }, work))
  report(passed + failed < total)
  setCurrent(null)
  setRunning(false)
  setStopping(false)
  stop.current = false
}
