import { ArrowDown, ArrowUp } from "lucide-react"

/**
 * ↑ / ↓ — into the Priority queue, or back out to the Random pool.
 *
 * The arrow points the way the tile MOVES on screen: the Priority lane is drawn above the
 * pool, so up is a promote and down is a demote. It is the same write the drag across the
 * lane divider makes, for a pointer that would rather press a button than drag one
 * (owner, 2026-08-26).
 */
export const LaneGlyph = ({ isUp }: { isUp: boolean }) =>
  isUp ? (
    <ArrowUp aria-hidden="true" size={13} strokeWidth={2} />
  ) : (
    <ArrowDown
      aria-hidden="true"
      size={13}
      strokeWidth={2}
    />
  )
