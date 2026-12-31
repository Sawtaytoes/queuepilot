import { Badge } from "@charcuterie/ui"
import { Eye } from "lucide-react"
import { Tip } from "./Tip"

/**
 * "Seen N×" read as a delete affordance — a Lucide eye icon +
 * "N watch(es)" instead, kept muted like the other badges.
 */
export function WatchesBadge({ count }: { count: number }) {
  const watchCount = Number(count) || 0

  return (
    <Tip
      label={`Watched ${watchCount} ${watchCount === 1 ? "time" : "times"}`}
    >
      <Badge
        appearance="outline"
        className="badge watches"
        icon={
          <Eye
            aria-hidden="true"
            size={12}
            strokeWidth={2}
          />
        }
        intent="neutral"
        size="sm"
      >
        {`${watchCount} ${watchCount === 1 ? "watch" : "watches"}`}
      </Badge>
    </Tip>
  )
}
