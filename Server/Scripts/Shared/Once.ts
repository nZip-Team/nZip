// A page loads one entry script, which carries the scripts it needs; a page that still loads one of them separately runs it once

declare global {
  interface Window {
    __nzip?: Set<string>
  }
}

/** True the first time a name is claimed on this page */
export function claim(name: string): boolean {
  const claimed = (window.__nzip ??= new Set())
  if (claimed.has(name)) return false
  claimed.add(name)
  return true
}
