import { Pencil } from "lucide-react"

/**
 * Pencil — the Edit affordance in the badge row (QueueView). Exported so the
 * outline pill and this shell cannot drift to different glyphs.
 */
export const PencilGlyph = () => (
  <Pencil aria-hidden="true" size={12} strokeWidth={2} />
)
