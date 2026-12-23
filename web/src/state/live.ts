import {
  api,
  apiConditional,
  forgetTag,
  isWriting,
  markRead,
  NOT_MODIFIED,
} from "../lib/api"
import type {
  NowState,
  QueuesResponse,
  RunningGameState,
  SetsResponse,
} from "../lib/types"
import { uiBusy } from "./busy"
import { refreshPeople } from "./people"
import {
  forgetServerTime,
  refreshRunningGame,
  showRunningGame,
} from "./runningGame"
import {
  getState,
  refreshHistoryButtons,
  setState,
  setStatus,
} from "./store"

/**
 * Live updates: the server pushes a ping whenever queues.yaml / sets.yaml change
 * (another tab, the Python prune after a scan, an SMB hand-edit) and the app
 * re-fetches itself — there is no Refresh button, and `queues-page-test` asserts
 * `#refresh` does not exist.
 *
 * Everything here is deferred while `uiBusy()`; see `state/busy.ts` for why.
 */

let isLivePending = false

/**
 * A forced refresh is still to come: it had to wait, or its answer was lost. The retry timer knows
 * only that something is pending, so without this it asks with the last tag, and the server says
 * "nothing changed" about a page that shows something else.
 */
let isFullReadOwed = false

/**
 * Leaves a refresh to the retry timer. Both flags are set in the same moment, because another
 * refresh can start between two moments, and it takes the flags that it finds.
 */
const askAgain = ({
  isFullRead,
}: {
  isFullRead: boolean
}) => {
  isLivePending = true
  isFullReadOwed ||= isFullRead
}

/** Background refresh — MUST go through the same guard as the SSE live updates. */
export function refreshData() {
  // A click / explicit refresh has to re-read Kavita. The ETag only covers YAML
  // + cache generation, so a conditional GET would 304 and leave "Ch 35" sitting
  // after you marked it read in Kavita.
  void liveRefresh({ isForced: true })
}

/**
 * Fetch one endpoint and commit it on its own.
 *
 * **The two endpoints are refreshed INDEPENDENTLY, and that is the point.** `/api/sets` is a
 * YAML read that answers in ~10 ms; `/api/queues` resolves every entry of every queue against
 * Plex and Kavita and takes 7–9 s even with a warm cache. They used to be joined in one
 * `Promise.all` whose result was committed together, which made both of these true:
 *
 *   * a settings change made in another tab (a renamed queue, a deleted profile binding) sat
 *     invisible here for the length of the SLOW half, so "syncing across tabs" looked broken
 *     when it was only late; and
 *   * if the slow half threw — Plex asleep, Kavita restarting, a dropped socket — the fast
 *     half was discarded with it and nothing was committed at all.
 *
 * Returns whether it committed, so the caller only re-reads the undo counters when something
 * actually moved.
 */
async function refreshOne<TResponse>(
  url: string,
  isFullRead: boolean,
  commit: (value: TResponse) => void,
): Promise<boolean> {
  try {
    const read = markRead()
    const value = isFullRead
      ? await api<TResponse>("GET", url)
      : await apiConditional<TResponse>(url)

    // A `304`: this endpoint genuinely has not moved. That is B8 layer 1 (conditional GET),
    // which is what makes an SSE storm nearly free — the common event is a `now-playing`
    // tick, which leaves both files untouched — and what fixes the optimistic-edit
    // clobbering race, where such a tick used to force a refetch that overwrote a rename
    // made a moment earlier.
    if (value === NOT_MODIFIED) return false

    // The fetch may have taken seconds — a gesture may have STARTED meanwhile, and
    // committing now would replace the DOM under the drag. Or this page has WRITTEN meanwhile,
    // and the answer does not know it: committing would put a moved tile back. Defer both to
    // the retry timer, which asks again.
    if (uiBusy() || read.isOutdated()) {
      forgetTag(url)
      askAgain({ isFullRead })

      return false
    }

    commit(value as TResponse)

    return true
  } catch {
    // A failed refresh is NOT self-healing on its own. `livePending` is cleared at the top
    // of `liveRefresh`, and the 2 s timer only retries while it is set — so without this
    // line one failed fetch left the tab stale until the next SSE event or a tab focus, and
    // a config edit produces exactly ONE `data` event. Hence: mark it pending and let the
    // timer come back for it.
    askAgain({ isFullRead })

    return false
  }
}

export async function liveRefresh({
  isForced = false,
}: {
  isForced?: boolean
} = {}) {
  // An answer asked for while this page writes cannot be used, so do not ask for it. The retry
  // timer comes back when the write has ended.
  if (uiBusy() || isWriting()) {
    askAgain({ isFullRead: isForced })

    return
  }

  const isFullRead = isForced || isFullReadOwed

  isLivePending = false
  isFullReadOwed = false

  // `force` is the other half of the conditional-GET story: Kavita has no webhook, so
  // marking a chapter read there never bumps the ETag. Tab-focus and an explicit refresh
  // must hit series-detail again, or the tile stays on the chapter you just finished.
  const committed = await Promise.all([
    // The registry FIRST in reading order because it is the one that returns immediately;
    // both are in flight at once, so this is documentation, not scheduling.
    refreshOne<SetsResponse>(
      "/api/sets",
      isFullRead,
      (reg) => setState({ reg }),
    ),
    refreshOne<QueuesResponse>(
      "/api/queues",
      isFullRead,
      (data) => setState({ data }),
    ),
    // Group audience data is still used by the queue trays and profile resolution. It lives
    // in the people slice now, so refresh it without restoring the retired Groups UI.
    refreshPeople(),
  ])

  if (!committed[2]) isLivePending = true
  if (committed.some(Boolean)) void refreshHistoryButtons()
}

/**
 * Reconcile the now-playing tile after a gap in the SSE stream. A backgrounded tab
 * (a phone sleeping the browser) drops the EventSource and misses the `now` events
 * published while it was gone, so on return the tile shows the stale page-load value.
 * Re-fetching `/api/now` — the same shape the store hydrates from on first load —
 * pulls the current snapshot in one shot. Cosmetic on failure: the next `now` event
 * fills it in.
 */
async function resyncNow() {
  try {
    const nowState = await api<NowState>("GET", "/api/now")

    setState({
      now: {
        now: nowState.now || null,
        set: nowState.set || null,
      },
    })
  } catch {
    /* the next `now` SSE event fills it in */
  }
}

let source: EventSource | null = null

export function startLiveUpdates() {
  if (source) return () => {}

  source = new EventSource("/api/events")

  // A resumed/reconnected stream re-syncs both halves: `/api/now` for the playing tile
  // and `liveRefresh` (conditional GET — a 304 no-ops) for the queues/sets. `open` fires
  // on the initial connect AND on every automatic reconnect, so a dropped-then-restored
  // connection reconciles without a manual refresh. (The server also replays the current
  // `now` snapshot to a freshly-connected client; this covers the client-driven wake.)
  source.addEventListener("open", () => {
    forgetServerTime()
    void resyncNow()
    // Reconnect after a sleep has to re-read Kavita; a 304 would keep the
    // chapter you marked read in the other tab.
    void liveRefresh({ isForced: true })
  })

  source.addEventListener("data", () => void liveRefresh())

  // Live playback: repaint the active-queue pill + the playing-tile highlight.
  // Presentation only, so unlike liveRefresh it needs no refetch — but it still
  // re-renders, so a mid-drag repaint would fight the gesture. Defer on busy.
  source.addEventListener("now", (ev) => {
    let payload: { now?: unknown; set?: string } | null =
      null

    try {
      payload = JSON.parse((ev as MessageEvent).data)
    } catch {
      return
    }

    if (!payload) return

    const next = {
      now: (payload.now as never) || null,
      set: payload.set || null,
    }

    if (!getState().data || uiBusy()) {
      // Still record it — the next quiet render picks it up — but don't force one.
      setState({ now: next })

      return
    }

    setState({ now: next })
  })

  // The board game that is being timed. The server also sends it on every (re)connect.
  source.addEventListener("board-game", (ev) => {
    try {
      showRunningGame(
        JSON.parse(
          (ev as MessageEvent).data,
        ) as RunningGameState,
      )
    } catch {
      /* the next event fills it in */
    }
  })

  // Play results (published to plex-channels/state after a session start) toast
  // inline.
  source.addEventListener("state", (ev) => {
    let st: Record<string, never> | null = null

    try {
      st = JSON.parse((ev as MessageEvent).data)
    } catch {
      return
    }

    if (
      !st ||
      typeof st !== "object" ||
      !Object.keys(st).length
    )
      return

    const playStatus = st as {
      error?: string
      playback?: {
        client?: string
        // eslint-disable-next-line @typescript-eslint/naming-convention -- a field of an MQTT payload
        played?: boolean
        error?: string
        app?: "queuepilot-tv"
      }
      now?: { title?: string; show?: string }
    }

    if (playStatus.error) {
      setStatus(`Play: ${playStatus.error}`, "err")

      return
    }

    if (playStatus.playback) {
      const dev = playStatus.playback.client || "device"

      // A start handed to QueuePilot TV: the app plays it, or asks for the TV PIN, on its own
      // screen, so this says where it went and never that it is playing.
      if (playStatus.playback.app === "queuepilot-tv") {
        setStatus("Sent to QueuePilot TV", "ok")
      } else if (playStatus.playback.played) {
        setStatus(
          `Playing ${playStatus.now?.title || playStatus.now?.show || ""} on ${dev}`,
          "ok",
        )
      } else {
        setStatus(
          `Play failed on ${dev}: ${playStatus.playback.error || "unknown"}`,
          "err",
        )
      }
    }
  })

  // A tab returning to the foreground reconciles immediately rather than waiting for the
  // browser to notice the SSE socket died and reconnect (which is what fires `open` above).
  // Mobile Safari in particular can hold a zombie EventSource open across a long sleep, so
  // `visibilitychange` is the reliable signal that the user is looking again.
  const onVisible = () => {
    if (document.visibilityState !== "visible") return

    void resyncNow()
    void refreshRunningGame()
    void liveRefresh({ isForced: true })
  }
  document.addEventListener("visibilitychange", onVisible)

  const timer = setInterval(() => {
    if (isLivePending && !uiBusy()) void liveRefresh()
  }, 2000)

  return () => {
    clearInterval(timer)
    document.removeEventListener(
      "visibilitychange",
      onVisible,
    )
    source?.close()
    source = null
  }
}
