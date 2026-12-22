import { describe, expect, test } from 'bun:test'

import { revealOffset } from '../Server/Scripts/Shared/Scroll'

describe('revealOffset', () => {
  test('no scroll when the block is already visible', () => {
    expect(revealOffset(600, 700, 100)).toBe(0)
    expect(revealOffset(700, 700, 100)).toBe(0)
  })

  test('scrolls by the overflow when the title stays below the margin', () => {
    expect(revealOffset(800, 700, 300)).toBe(100)
  })

  test('stops where the title sits 16px from the top', () => {
    expect(revealOffset(1200, 700, 100)).toBe(84)
  })

  test('never scrolls when the title is already at or above the margin', () => {
    expect(revealOffset(1200, 700, 16)).toBe(0)
    expect(revealOffset(1200, 700, -93)).toBe(0)
  })
})
