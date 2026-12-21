// Waits between reconnects: quick at first for a restart, then slow enough to stay under the server's upgrade limit
const STEPS_MS = [1000, 5000, 10_000, 20_000, 40_000, 60_000]

/** Close codes of a restart: 1012 and 1001 from the server, 1006 when the browser lost the connection without them (WebKit does) */
export const RESTART_CODES = [1012, 1001, 1006]

/** How long after such a close the page retries every second, enough for a normal restart */
export const QUICK_WINDOW_MS = 10_000
const QUICK_STEP_MS = 1000

/** Milliseconds to wait before reconnect number `attempt` (0 is the first), up to 25% longer so tabs spread out */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = STEPS_MS[Math.min(Math.max(attempt, 0), STEPS_MS.length - 1)]!
  return Math.round(base * (1 + random() * 0.25))
}

/** Milliseconds between the quick retries after a restart: a second, up to 10% longer */
export function quickDelay(random: () => number = Math.random): number {
  return Math.round(QUICK_STEP_MS * (1 + random() * 0.1))
}
