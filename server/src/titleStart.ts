// Start ONE title, a movie or a show, that need not be in any queue.
//
// `session/start` with a `rating_key` names a Plex item in place of a queue. This module checks
// that request and turns the item into a lineup; `session.ts` owns the start itself.
//
// The start names the profile too, and the title is read AND played as it. Nothing here can tell
// who is signed in on an idle player, and a guess files watch history under the wrong person.
// A title that profile cannot see is refused, and so is a profile Plex gives no token for: going
// on with the admin account would reach past a managed account's library limits.
// (decision 2026-12-22-a-start-can-name-one-title-instead-of-a-queue)
import { liveClient } from "./engine/plex-live.js"
import { orderedPlayableEpisodes } from "./episodeOrder.js"
import { isPlexError } from "./errors.js"
import { accountToken, profileUser } from "./plex.js"
import type {
  PlexMetadata,
  PlexPlayItem,
  SessionStartPayload,
} from "./types.js"

/** Episodes one show start queues. The viewer can start the show again for more. */
export const SHOW_EPISODES = 20

export interface TitleLineup {
  /** The movie's or show's own title, for messages and the log. */
  label: string
  items: PlexPlayItem[]
  /** Where the first item resumes, in milliseconds. */
  offsetMs: number
  userUuid: string | null
  accountId: number | null
}

export interface TitleRequest {
  ratingKey: string
  /** The Plex Home profile it plays as, by title or username. */
  profile: string
}

/**
 * The title a start names, `null` when it names none, or why the request is refused.
 *
 * Only digits pass, because the key becomes part of a Plex URL. A queue beside it is refused
 * rather than ignored, because the two ask for different things.
 */
export function titleRequest(
  payload: SessionStartPayload,
): TitleRequest | { error: string } | null {
  const { rating_key: value } = payload
  if (value === undefined || value === null) return null
  const ratingKey =
    typeof value === "string" || typeof value === "number"
      ? String(value)
      : ""
  if (!/^\d{1,12}$/.test(ratingKey))
    return {
      error: "That start did not name a Plex title.",
    }
  if (payload.set || payload.only)
    return {
      error:
        "That start named a title and a queue, so nothing was started.",
    }
  const profile =
    typeof payload.profile === "string"
      ? payload.profile.trim()
      : ""
  if (!profile)
    return {
      error:
        "That start named a title without a Plex profile, so nothing was started.",
    }
  return { ratingKey, profile }
}

function playItem(
  row: PlexMetadata,
  show?: string,
): PlexPlayItem {
  return {
    ratingKey: String(row.ratingKey),
    title: row.title || "",
    type: row.type || "",
    duration: Number(row.duration) || 0,
    viewOffset: Number(row.viewOffset) || 0,
    ...(row.type === "episode"
      ? {
          show: show ?? row.grandparentTitle ?? "",
          season: row.parentIndex ?? null,
          episode: row.index ?? null,
        }
      : {}),
  }
}

/** The show from its first unwatched episode, or from the beginning when all are watched. */
function showItems(
  episodes: readonly PlexMetadata[],
  show: string,
): { items: PlexPlayItem[]; offsetMs: number } {
  const ordered = orderedPlayableEpisodes(episodes)
  // Plex omits `viewCount` at 0, so a missing count is unwatched.
  const next = ordered.findIndex(
    (episode) => !episode.viewCount,
  )
  const items = ordered
    .slice(
      Math.max(0, next),
      Math.max(0, next) + SHOW_EPISODES,
    )
    .map((episode) => playItem(episode, show))
  return {
    items,
    offsetMs: next < 0 ? 0 : (items[0]?.viewOffset ?? 0),
  }
}

/** Read one title as `profileTitle`, and build what a start of it plays. */
export async function titleLineup(
  ratingKey: string,
  profileTitle: string,
): Promise<TitleLineup | { error: string }> {
  const user = await profileUser(profileTitle)
  if (!user)
    return {
      error: `Plex did not recognize the '${profileTitle}' profile, so nothing was started.`,
    }
  // Only the owner plays with the server's own token. Anybody else who got none is refused:
  // `null` here would read, and play, as the owner. Asked by the admin flag and not by a missing
  // uuid, which is also what an incomplete plex.tv row has. A row without an account id is
  // refused too, because the check after play compares that id.
  const token = await accountToken(user.uuid)
  if (!user.admin && (!token || !user.id))
    return {
      error: `Plex did not give access to the '${profileTitle}' profile, so nothing was started.`,
    }

  const plex = liveClient()
  let row: PlexMetadata | undefined
  let episodes: PlexMetadata[] = []
  try {
    row = (
      await plex.container(
        `/library/metadata/${ratingKey}`,
        token,
      )
    ).Metadata?.[0]
    if (row?.type === "show")
      episodes =
        (
          await plex.container(
            `/library/metadata/${ratingKey}/allLeaves`,
            token,
          )
        ).Metadata ?? []
  } catch (error) {
    if (!isPlexError(error) || error.plexStatus !== 404)
      return {
        error:
          "Plex did not answer, so nothing was started.",
      }
  }
  if (!row)
    return {
      error: `The '${profileTitle}' profile cannot find that title in Plex.`,
    }

  const label = row.title || "That title"
  const account = {
    label,
    userUuid: user.uuid,
    accountId: user.id,
  }
  if (row.type === "movie" || row.type === "episode") {
    const item = playItem(row)
    return {
      ...account,
      items: [item],
      offsetMs: item.viewOffset ?? 0,
    }
  }
  if (row.type !== "show")
    return {
      error: `'${label}' is not a movie, a show, or an episode.`,
    }
  const { items, offsetMs } = showItems(episodes, label)
  return items.length
    ? { ...account, items, offsetMs }
    : { error: `'${label}' has no episode to play.` }
}
