import {
  Button,
  formatTimecode,
  IconButton,
  Slider,
} from "@charcuterie/ui"
import {
  Pause,
  Play,
  Power,
  SkipForward,
  Square,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { api } from "../lib/api"
import {
  isNowLive,
  isNowWaiting,
  isOnQueuePilotTv,
  nowPlayingPositionMs,
  nowPlayingText,
} from "../lib/nowPlaying"
import { queueListNumbers, queueTitle } from "../lib/people"
import { usePeople } from "../state/people"
import { setStatus, useStore } from "../state/store"
import { Modal } from "./Modal"
import { Tip } from "./Tip"

/**
 * Transport controls for the session that is on screen, pinned under the
 * header while something is playing.
 *
 * Before this the app could START a queue and nothing else. `stop` and
 * `seek` existed in the server with no HTTP route on them, and `advance`
 * was reachable only as an MQTT command Home Assistant publishes — so a
 * queue, once started, ran to its end. The owner's words, 2026-08-22:
 * *"I don't have any media controls from here though. So I can't stop
 * it. Once a queue starts, it keeps going."*
 *
 * ## The position is interpolated, not polled
 *
 * `now-playing` arrives over MQTT from a Home Assistant automation that
 * fires on the Shield's `media_player` state, and Plex reports a
 * position only when something actually changes — so between two of
 * those the payload's `position` is a fixed number that is quietly
 * getting older. It carries `positionAt` (epoch seconds) alongside for
 * exactly that reason: the elapsed time since the reading is added
 * locally, and a 1 Hz tick repaints it.
 *
 * The alternative was polling Plex `/status/sessions` for as long as the
 * bar is open, which is a request per second per open tab to keep a
 * progress bar honest.
 *
 * The clock stops while paused, because `positionAt` does not advance
 * when nothing is playing and adding wall-clock to it would run the
 * scrubber off the end of a paused episode.
 *
 * ## A sitting in QueuePilot TV
 *
 * Its own reports fill the same payload, with `app: "queuepilot-tv"` (decision
 * `2026-12-22-the-now-playing-bar-shows-a-queuepilot-tv-sitting`). Pause, Stop, and Power Off
 * reach it. Next and the scrubber do not: the TV app moves between items and seeks from its own
 * controls. A start with nothing on screen yet, such as one that waits for the TV PIN, can only
 * be stopped.
 */

/**
 * `mm:ss`, or `hh:mm:ss` once there is an hour to show.
 *
 * `formatTimecode` from `@charcuterie/ui`, not the hand-rolled printer that used to sit here.
 * The library counted five of those across the fleet — two of them in this repo, this one and
 * `tileFace.clock` — each with its own answer to whether the hour is shown and whether the
 * minute is padded. The one visible difference is that the minute IS padded now, which is
 * what makes two readings of the same value the same picture.
 */
const toClock = (seconds: number): string =>
  formatTimecode(Math.max(0, seconds) * 1_000, {
    isHoursShown: seconds >= 3_600,
    millisecondDigits: 0,
  })

type ControlAction =
  | "next"
  | "pause"
  | "power_off"
  | "resume"
  | "seek"
  | "stop"

export function NowPlayingBar() {
  const { now, reg } = useStore()

  const people = usePeople()

  // Re-renders the interpolated position. Nothing else needs a clock, so
  // it is local rather than a store field.
  const [, setTick] = useState(0)

  // Held while a seek is in flight. Without it the slider snaps back to
  // the last MQTT position the moment the pointer is released and only
  // jumps forward when the next payload lands — a full second of the
  // thumb sitting where it was before the drag.
  //
  // Stamped with the payload it was made AGAINST rather than cleared by
  // an effect watching the payload. The effect version listed the two
  // payload fields as dependencies and never read them, which is a
  // "more dependencies than necessary" lint error and also one wasted
  // render per arriving payload — the signature compare below is the
  // same invalidation with neither.
  const [seek, setSeek] = useState<{
    against: string
    value: number
  } | null>(null)

  const [isBusy, setIsBusy] = useState(false)

  // Power-off asks first. Stop is recoverable in one tap — press ▶ again — and powering the
  // room down is not: it takes the TV and the receiver with it, and everyone in the room
  // finds out at once. It also sits next to Stop, which is exactly the kind of neighbour a
  // misfire lands on.
  const [isConfirmingOff, setIsConfirmingOff] =
    useState(false)

  const seekTimer = useRef<number | null>(null)

  const isLive = isNowLive(now)

  const isWaiting = isNowWaiting(now)

  const isOnTvApp = isOnQueuePilotTv(now)

  const payload = now.now

  const isPaused = payload?.state === "paused"

  useEffect(() => {
    if (!isLive || isPaused) return

    const id = window.setInterval(() => {
      setTick((previousTick) => previousTick + 1)
    }, 1_000)

    return () => {
      window.clearInterval(id)
    }
  }, [isLive, isPaused])

  useEffect(
    () => () => {
      if (seekTimer.current) {
        window.clearTimeout(seekTimer.current)
      }
    },
    [],
  )

  if (!(isLive || isWaiting) || !payload) return null

  // Seconds. `duration` is milliseconds on some payload shapes and
  // seconds on this one — HA's `media_duration` is seconds, which is
  // what the automation forwards.
  const duration = Number(payload.duration) || 0

  const reported = Number(payload.position) || 0

  // The extrapolation moved to `lib/nowPlaying.nowPlayingPositionMs` — the ONE client-side
  // converter from the payload's seconds to the milliseconds everything else here speaks.
  // The section editor's "Start here" / "End here" buttons ask the same question, and two
  // extrapolators that drift would put a mark somewhere this bar never showed.
  const live = (nowPlayingPositionMs(now) ?? 0) / 1_000

  // A new payload means the server has caught up, so the override is
  // spent: its signature no longer matches and it evaporates.
  const signature = `${payload.ratingKey ?? ""}:${reported}`

  const position =
    seek && seek.against === signature ? seek.value : live

  const control = async (
    action: ControlAction,
    offset?: number,
  ): Promise<void> => {
    setIsBusy(true)

    try {
      await api("POST", "/api/control", {
        action,
        offset,
        target: payload.deviceId,
      })
    } catch (error) {
      setStatus(
        `${action} failed: ${(error as Error).message}`,
        "err",
      )
    } finally {
      setIsBusy(false)
    }
  }

  const onSeekEnd = (next: number): void => {
    setSeek({ against: signature, value: next })

    // A safety net, not a debounce: the override is cleared by the next
    // payload, and if that payload never arrives — the Shield dropped
    // off, HA is down — the thumb would stay frozen at the requested
    // offset forever, which reads as a working seek that did nothing.
    if (seekTimer.current) {
      window.clearTimeout(seekTimer.current)
    }

    seekTimer.current = window.setTimeout(() => {
      setSeek(null)
    }, 10_000)

    void control("seek", Math.round(next * 1_000))
  }

  const queue = reg?.sets.find((set) => set.id === now.set)
  const what = nowPlayingText(
    now,
    queue
      ? queueTitle(
          queue,
          queueListNumbers(
            reg?.sets ?? [],
            people.byQueue,
          ).get(queue.id) ?? null,
        )
      : null,
  )

  return (
    // A named `<section>`, not a `role="group"` div: the name makes it a
    // region landmark, which is a real answer to "what is this bar", and
    // it needs no invented role.
    //
    // Deliberately NOT a live region. It would announce every one of the
    // 1 Hz ticks; the controls name themselves and the slider announces
    // its own value on focus, which is the whole of what there is to say.
    <section
      aria-label="Now playing"
      className={isWaiting ? "npbar is-waiting" : "npbar"}
    >
      <div className="npbar-what" title={what}>
        {what}
      </div>

      <div className="npbar-controls">
        <Tip label={isPaused ? "Resume" : "Pause"}>
          <IconButton
            appearance="solid"
            intent="accent"
            isDisabled={isBusy || isWaiting}
            label={isPaused ? "Resume" : "Pause"}
            onClick={() => {
              void control(isPaused ? "resume" : "pause")
            }}
          >
            {isPaused ? (
              <Play
                aria-hidden="true"
                fill="currentColor"
                size={16}
                strokeWidth={2}
              />
            ) : (
              <Pause
                aria-hidden="true"
                fill="currentColor"
                size={16}
                strokeWidth={2}
              />
            )}
          </IconButton>
        </Tip>

        <Tip label="Play the next entry">
          <IconButton
            appearance="outline"
            intent="neutral"
            isDisabled={isBusy || isOnTvApp}
            label="Play the next entry"
            onClick={() => {
              void control("next")
            }}
          >
            <SkipForward
              aria-hidden="true"
              size={16}
              strokeWidth={2}
            />
          </IconButton>
        </Tip>

        <Tip label="Stop the session">
          <IconButton
            appearance="outline"
            intent="danger"
            isDisabled={isBusy}
            label="Stop the session"
            onClick={() => {
              void control("stop")
            }}
          >
            <Square
              aria-hidden="true"
              size={16}
              strokeWidth={2}
            />
          </IconButton>
        </Tip>

        <Tip label="End the activity and power off">
          <IconButton
            appearance="solid"
            intent="danger"
            isDisabled={isBusy}
            label="End the activity and power off"
            onClick={() => {
              setIsConfirmingOff(true)
            }}
          >
            <Power
              aria-hidden="true"
              size={16}
              strokeWidth={2}
            />
          </IconButton>
        </Tip>
      </div>

      <div className="npbar-seek">
        <span className="npbar-time tabular-nums">
          {toClock(position)}
        </span>

        {/* A duration of 0 means the payload has not carried one yet —
            a Shield mid-launch, or a live stream. The scrubber is
            read-only rather than absent, so the row does not reflow
            under the pointer the moment the first real payload lands. */}
        <Slider
          intent="accent"
          isReadOnly={duration <= 0 || isOnTvApp}
          label="Position"
          max={duration || 1}
          onChangeEnd={onSeekEnd}
          size="sm"
          step={1}
          value={Math.min(position, duration || 1)}
          valueFormat={toClock}
        />

        <span className="npbar-time tabular-nums">
          {duration > 0 ? toClock(duration) : "--:--"}
        </span>
      </div>

      {/* Named for what it takes with it, not for the button that opened it. "Power off?"
          would be answerable without knowing the TV and the receiver are both in scope. */}
      <Modal
        footer={
          <>
            <span className="spacer" />
            <Button
              appearance="outline"
              id="poweroff-cancel"
              intent="neutral"
              onClick={() => {
                setIsConfirmingOff(false)
              }}
            >
              Cancel
            </Button>
            <Button
              id="poweroff-confirm"
              intent="danger"
              type="submit"
            >
              End and power off
            </Button>
          </>
        }
        id="poweroffmodal"
        isOpen={isConfirmingOff}
        onClose={() => {
          setIsConfirmingOff(false)
        }}
        onSubmit={() => {
          setIsConfirmingOff(false)
          void control("power_off")
        }}
        title="End the activity?"
        titleId="poweroffmodal-title"
      >
        <p className="subhint">
          {isWaiting ? "The start" : what} stops, and the
          room powers off — the TV and the receiver both.
        </p>
      </Modal>
    </section>
  )
}
