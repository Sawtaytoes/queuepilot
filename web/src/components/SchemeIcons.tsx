import type { ColorSchemeIcons } from "@charcuterie/ui"
import { Monitor, Moon, Sun } from "lucide-react"

/** Sun / moon / monitor Lucide glyphs for the colour-scheme switcher. */
export const schemeIcons: ColorSchemeIcons = {
  dark: (
    <Moon aria-hidden="true" size={18} strokeWidth={2} />
  ),
  light: (
    <Sun aria-hidden="true" size={18} strokeWidth={2} />
  ),
  system: (
    <Monitor aria-hidden="true" size={18} strokeWidth={2} />
  ),
}
