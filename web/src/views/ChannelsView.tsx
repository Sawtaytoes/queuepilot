import { Button } from "@charcuterie/ui"
import {
  ChevronDown,
  Play,
  RefreshCw,
  Settings,
} from "lucide-react"
import { useEffect, useEffectEvent, useState } from "react"
import {
  isPullSet,
  OpenQueueButton,
} from "../components/OpenQueueButton"
import { SelectListbox } from "../components/SelectListbox"
import { Tip } from "../components/Tip"
import { activeBinding } from "../lib/channels"
import type { RegistrySet } from "../lib/types"
import {
  resolveChannel,
  setChannelSelection,
  useChannelSelection,
} from "../state/channelSelection"
import {
  openDynModal,
  openPlayMenu,
} from "../state/overlays"
import { useStore } from "../state/store"
import { ChannelFilters } from "./ChannelFilters"
import { ChannelMembers } from "./ChannelMembers"
import { ChannelPool } from "./ChannelPool"

/**
 * CHANNELS — the rule-based rotations: a computed pool plus its filter knobs,
 * deliberately distinct from the hand-ordered queues (it is a filter, not a list).
 *
 * The `/queues` index lists every Rules queue. This view shows the one named by its route;
 * the only picker left here is the profile picker for a queue with several bindings.
 * (decision `2026-07-29-dynamic-channels-first-class-and-deletable`)
 *
 * `currentChannelKind` derives from the channel's `behavior` rather than from a
 * `sub`-view argument — that is what lets Shows & Shorts, Shows, Shorts and Movies
 * each be a first-class entry.
 */
/**
 * The profile to seed a channel on when it becomes the selection. A carried-over
 * in-session pick that still matches a binding wins (so browsing keeps your choice);
 * otherwise the channel's saved `default_profile`; otherwise its first binding.
 * (decision `2026-08-07-default-profile-per-channel`)
 */
function resolveInitialProfile(
  channel: RegistrySet,
  currentProfile: string | null,
): string | null {
  const bindings = channel.profiles || []
  const matches = (name: string | null) =>
    Boolean(name) &&
    bindings.some((binding) => binding.plex_user === name)

  if (matches(currentProfile)) return currentProfile
  if (matches(channel.default_profile ?? null))
    return channel.default_profile ?? null

  return activeBinding(channel, null).plex_user || null
}

export function ChannelsView({
  routeId,
}: {
  routeId: string | null
}) {
  const { reg } = useStore()
  const {
    channelId: currentChannel,
    profile: currentProfile,
  } = useChannelSelection()
  const [resampleToken, setResampleToken] = useState(0)
  // Distinct from `resampleToken`: a blocklist / exclude write moves the pool but
  // must NOT trigger a `fresh=1` reshuffle — it re-reads the (already
  // blocklist-filtered) preview in place. `PATCH /api/sets/:id` busts the server
  // preview cache, so this cheap re-read returns the excluded show already gone.
  const [reloadToken, setReloadToken] = useState(0)

  const channel = resolveChannel(
    reg,
    routeId,
    currentChannel,
  )
  const isMovies = channel?.behavior === "rewatch"

  // Re-derive only when the selected channel changes. The channel row and the profile are
  // read when it does, and a change to either alone does not re-derive.
  const selectChannel = useEffectEvent(
    (selectedId: string | undefined) => {
      if (!channel || selectedId === undefined) return

      setChannelSelection(
        selectedId,
        channel.has_explicit_profiles
          ? resolveInitialProfile(channel, currentProfile)
          : null,
      )
    },
  )
  const channelId = channel?.id

  useEffect(() => {
    selectChannel(channelId)
  }, [channelId])

  if (!channel) {
    return <div className="view" id="channels" />
  }

  const binding = activeBinding(channel, currentProfile)
  const profileOptions = channel.has_explicit_profiles
    ? (channel.profiles || []).map((profileBinding) => ({
        label: profileBinding.plex_user || channel.label,
        value: `${channel.id}::${profileBinding.plex_user || ""}`,
      }))
    : [{ label: channel.label, value: channel.id }]
  const profileValueNow = channel.has_explicit_profiles
    ? `${channel.id}::${binding.plex_user || ""}`
    : channel.id
  /**
   * A pool is locked to ONE account, so there is normally nothing to pick here either.
   *
   * Same rule the Play landing row got on 2026-08-17, and it has to be the same rule: this
   * page and that row are two views of one pool, and a chevron on one but not the other says
   * they disagree about whether the account is a choice. It is not — it is a fact.
   *
   * WHERE that fact prints moved on 2026-08-26. It was a "Plays as <account>" sentence beside
   * this control; it is now a chip on every row of the control itself, which is the same fact
   * in one place instead of two. The picker below only appears for a pool a hand-edit left
   * carrying several bindings.
   * (decision `2026-08-17-a-filtered-pool-is-locked-to-one-account`)
   */
  const hasProfileChoice = profileOptions.length > 1

  return (
    <div
      className="view"
      // The pool editor wears its provider's accent, exactly as the queue grid does — this
      // page was the ONE view that forgot to, so a Plex pool's "▶ Play on ▾" came out in the
      // app's neutral violet while the same pool's row on the Play landing (and its own grid
      // at `/q/<id>`) came out Plex-amber. One page, two colours, same provider.
      // (decision `2026-08-15-a-queue-wears-its-providers-colour`)
      data-provider={channel.provider_kind || undefined}
      id="channels"
    >
      <div className="chhead">
        {hasProfileChoice ? (
          <label>
            Profile
            <SelectListbox
              id="chprofile"
              key={channel.id}
              label="Profile"
              onChange={(selectedProfile) => {
                const separatorIndex =
                  selectedProfile.indexOf("::")

                if (separatorIndex >= 0)
                  setChannelSelection(
                    selectedProfile.slice(
                      0,
                      separatorIndex,
                    ),
                    selectedProfile.slice(
                      separatorIndex + 2,
                    ) || null,
                  )
                else
                  setChannelSelection(selectedProfile, null)
              }}
              options={profileOptions}
              value={profileValueNow}
            />
          </label>
        ) : null}
        {/* "Plays as <account>" stood here from 2026-08-17 until 2026-08-26. It said the
            account a SECOND time, one control apart: the picker beside it now carries the
            account on every row, so its trigger reads "Shows & Shorts · Younger Kids" and the
            sentence repeated the two words already on screen.
            (decision `2026-08-17-a-filtered-pool-is-locked-to-one-account`, narrowed by
            `2026-08-26-a-picks-queue-lives-on-the-picks-screen-whichever-lane-it-defaults-to`)

            ⚠️ The RULE that record set is untouched, and must stay: the account is a FACT
            about this pool, not a choice, so it must never wear a chevron of its own. It has
            not gained one — the chevron here changes the POOL, and each row names the account
            it comes with. What changed is only where the fact is printed. */}
        {isPullSet(channel) ? (
          <OpenQueueButton set={channel} />
        ) : (
          <>
            {/* A Charcuterie `Button`. `.playbtn` was a SOLID accent skin — background, on-solid
            text, no border, 600 weight — which is the component's default `appearance` with
            `intent="accent"`.

            ⚠️ THE CLASS STAYS, and it is a DOM HANDLE now, not a skin. `PlayMenu`'s
            outside-click handler asks `t.closest(".playbtn")` so that pressing a play button
            does not immediately close the menu it just opened; drop the class and every one
            of these opens a menu that shuts on the same click. `.playcard .playbtn`'s
            `flex-shrink: 0` is the other survivor, and that is app layout.
            (decision `2026-08-21-a-component-configured-by-props-not-a-borrowed-class`) */}
            <Button
              className="playbtn"
              iconEnd={
                <ChevronDown
                  aria-hidden="true"
                  size={14}
                  strokeWidth={2}
                />
              }
              iconStart={
                <Play
                  aria-hidden="true"
                  fill="currentColor"
                  size={14}
                  strokeWidth={2}
                />
              }
              id="chplay"
              intent="accent"
              onClick={(event) =>
                openPlayMenu({
                  anchor:
                    event.currentTarget.getBoundingClientRect(),
                  profile: currentProfile || undefined,
                  setId: channel.id,
                })
              }
            >
              Play on
            </Button>
          </>
        )}
        {/* Four Charcuterie `Button`s, configured by PROPS. They were raw `<button>`s
            wearing `ghost` (which paints) and `accent` (which did NOT — its only rules
            are `#tools button.accent` and `.playlinks button.accent`, and this row is
            neither, so the two pool-creation buttons had never once shown the accent
            treatment their class asked for).
            (decision `2026-08-21-a-component-configured-by-props-not-a-borrowed-class`)

            The intents are the row's meaning, not decoration: Resample and Configure act
            on the pool you are already looking at, so they are `neutral`; the two `＋`
            buttons MAKE something, which is what `accent` was reaching for and what
            `＋ New queue` gets in the Home toolbar. `outline` throughout, because the
            row already has one solid control (`▶ Play on`) and a second would stop it
            reading as the thing to press. */}
        <Button
          appearance="outline"
          iconStart={
            <RefreshCw
              aria-hidden="true"
              size={15}
              strokeWidth={2}
            />
          }
          id="chresample"
          intent="neutral"
          onClick={() =>
            setResampleToken(
              (previousToken) => previousToken + 1,
            )
          }
        >
          Resample
        </Button>
        <Tip label="Full queue configuration">
          <Button
            appearance="outline"
            iconStart={
              <Settings
                aria-hidden="true"
                size={15}
                strokeWidth={2}
              />
            }
            id="chconfigure"
            intent="neutral"
            onClick={() => openDynModal(channel.id)}
          >
            Configure
          </Button>
        </Tip>
        {/* ＋ Picks queue used to stand here too, seeded `random`, because a random-lane
            Picks queue was LISTED here. It is not any more, so a page that cannot show you
            what you just made must not offer to make it: Picks are created from the Play
            landing (`#newqueue-play`) and from the Picks toolbar (`#newqueue`), and the lane
            default is the modal's own Type control either way. */}
        <span className="chnote">
          A sample of what could play — the real rotation
          re-draws fresh every scan.
        </span>
      </div>
      <div id="chbody">
        <ChannelMembers
          channel={channel}
          currentProfile={currentProfile}
          // Its own prefix: the pool below is a sibling and already uses the bare id.
          key={`members::${channel.id}`}
        />
        <ChannelPool
          channel={channel}
          currentProfile={currentProfile}
          key={channel.id}
          onChanged={() =>
            setReloadToken(
              (previousToken) => previousToken + 1,
            )
          }
          reloadToken={reloadToken}
          resampleToken={resampleToken}
        />
        <ChannelFilters
          channel={channel}
          currentProfile={currentProfile}
          isMovies={isMovies}
          key={`${channel.id}::${currentProfile ?? ""}`}
          onChanged={() =>
            setReloadToken(
              (previousToken) => previousToken + 1,
            )
          }
        />
      </div>
    </div>
  )
}
