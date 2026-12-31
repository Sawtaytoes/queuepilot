import { ButtonLink } from "@charcuterie/ui"
import {
  BookOpen,
  Dices,
  ExternalLink,
  Play,
} from "lucide-react"
import type { ReactNode } from "react"
import type { RegistrySet } from "../lib/types"
import { PLEX_WORDS } from "../lib/vocab"

function renderStartIcon(
  startIcon: string | undefined,
): ReactNode {
  if (startIcon === "📖") {
    return (
      <BookOpen
        aria-hidden="true"
        size={15}
        strokeWidth={2}
      />
    )
  }
  if (startIcon === "🎲") {
    return (
      <Dices aria-hidden="true" size={15} strokeWidth={2} />
    )
  }
  return (
    <Play
      aria-hidden="true"
      fill="currentColor"
      size={14}
      strokeWidth={2}
    />
  )
}

/**
 * The start affordance for a queue, chosen by how that queue actually starts.
 *
 * Plex is **push**: a lineup is sent at a device, so the button opens the device menu and
 * "Play on" is the honest label. Kavita is **pull** — it has no cast and no webhooks at
 * all, so there is no device to offer.
 *
 * For a pull queue the app hands back a URL instead: `/go/<id>` rebuilds the reading list
 * and 302s into the reader at the current chapter.
 *
 * Branches on `delivery`, never on the provider's name.
 */
export function OpenQueueButton({
  set,
}: {
  set: Pick<RegistrySet, "id" | "delivery" | "vocabulary">
}) {
  const words = set.vocabulary ?? PLEX_WORDS
  const verb = words.verb || PLEX_WORDS.verb
  const icon = words.startIcon || PLEX_WORDS.startIcon

  return (
    <ButtonLink
      className="playbtn"
      href={`/go/${encodeURIComponent(set.id)}`}
      iconEnd={
        <ExternalLink
          aria-hidden="true"
          size={14}
          strokeWidth={2}
        />
      }
      iconStart={renderStartIcon(icon)}
      id="qopen"
      intent="accent"
      isExternal
      title={`Rebuild the list and open it where you left off in ${words.name || PLEX_WORDS.name}`}
    >
      {verb}
    </ButtonLink>
  )
}

/**
 * True when this set starts by handing back a URL rather than by pushing at a device.
 *
 * A type guard, so a caller that branches on it holds a set, not a possible `undefined`.
 */
export const isPullSet = <
  QueueSet extends Pick<RegistrySet, "delivery">,
>(
  set: QueueSet | null | undefined,
): set is QueueSet & { delivery: "pull" } =>
  set?.delivery === "pull"
