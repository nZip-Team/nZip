/** How far to scroll so a block's bottom edge is visible without pushing the anchor (the title) above the top margin; 0 when the block is already visible */
export function revealOffset(blockBottom: number, viewportHeight: number, anchorTop: number, margin = 16): number {
  const overflow = blockBottom - viewportHeight
  if (overflow <= 0) return 0
  return Math.max(0, Math.min(overflow, anchorTop - margin))
}
