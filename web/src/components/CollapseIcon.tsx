import { ChevronLeft, ChevronRight } from "lucide-react"

export function CollapseIcon({
  isCollapsed,
}: {
  isCollapsed: boolean
}) {
  return isCollapsed ? (
    <ChevronRight
      aria-hidden="true"
      size={20}
      strokeWidth={2}
    />
  ) : (
    <ChevronLeft
      aria-hidden="true"
      size={20}
      strokeWidth={2}
    />
  )
}
