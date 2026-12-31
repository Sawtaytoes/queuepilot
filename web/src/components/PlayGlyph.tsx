import { Play } from "lucide-react"

/** The play glyph, shared by the push button and the pull link so the two cannot drift apart. */
export const PlayGlyph = () => (
  <Play
    aria-hidden="true"
    fill="currentColor"
    size={14}
    strokeWidth={2}
  />
)
