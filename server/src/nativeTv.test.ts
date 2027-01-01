import { DatabaseSync } from "node:sqlite"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import { defined } from "./defined.js"
import { SCHEMA_SQL } from "./store/schema.generated.js"

const fixture = vi.hoisted(() => ({
  duringAuthorization: null as
    | (() => Promise<void> | void)
    | null,
  /** Every Plex client authorization wrapped in a guide row's read snapshot. */
  snapshots: [] as unknown[],
  db: null as unknown as DatabaseSync,
  queues: [
    {
      id: "watch",
      provider_kind: "plex",
      enabled: true,
      source: "queue",
    },
    {
      id: "read",
      provider_kind: "kavita",
      enabled: true,
      source: "queue",
    },
  ] as { id: string; [field: string]: unknown }[],
  members: new Map(),
  rosters: new Map(),
  minimums: new Map(),
  provider: {
    kind: "plex",
    profileBinding: vi.fn(),
    profileToken: vi.fn(),
    buckets: vi.fn(),
  },
  finalize: vi.fn(),
  reconcile: vi.fn(),
  timeline: vi.fn(),
  seasonalReset: vi.fn(async (..._args: unknown[]) => null),
  /** The queue's history write after a draw (`finished.applyQueueWriteSide`). */
  writeSide: vi.fn(async (..._args: unknown[]) => {}),
  listSet: vi.fn(
    async (
      ..._args: unknown[]
    ): Promise<Record<string, unknown>[]> => [],
  ),
  viewCount: 1,
  entries: [] as {
    key: string
    [field: string]: unknown
  }[],
  resolveMember: vi.fn(),
  ledger: new Map<
    string,
    {
      isCompleted: boolean
      positionMs: number
      durationMs: number
    }
  >(),
  markCompleted: vi.fn(),
  clearItem: vi.fn(),
  clearDone: vi.fn(),
  bumpGeneration: vi.fn(),
  addQueueItem: vi.fn(),
  handoffLeads: vi.fn(),
  recordLead: vi.fn(),
  /** Per-path metadata the profile's own grant reads; `null` is a title it cannot see. */
  metadata: {} as Record<
    string,
    Record<string, unknown> | null
  >,
  routing: {
    watch: {
      source: "queue",
      account_id: 1,
      enabled: true,
    },
  } as Record<string, Record<string, unknown>>,
  /** The settings file is absent or unreadable: the real loader then returns null. */
  isRoutingUnreadable: false,
  /** Which Home profile each mint was asked for (null = the owner). */
  scopeProof: vi.fn(async (uuid: string | null) =>
    uuid ? `fixture-switched-${uuid}` : "fixture-owner",
  ),
  /** Each minted proof's plex.tv language settings; the device's own proof has none here. */
  languages: vi.fn(async (proof: string) =>
    proof === "fixture-owner"
      ? {
          defaultAudioLanguage: "en",
          autoSelectAudio: true,
          defaultSubtitleLanguage: "en",
          autoSelectSubtitle: 1,
        }
      : proof.startsWith("fixture-switched-grace")
        ? {
            defaultAudioLanguage: "ja",
            autoSelectAudio: true,
            defaultSubtitleLanguage: "en",
            autoSelectSubtitle: 2,
          }
        : null,
  ),
}))
vi.mock("./store/db/open.js", async () => {
  const original = await vi.importActual<
    typeof import("./store/db/open.js")
  >("./store/db/open.js")
  return { ...original, bookOfRecord: () => fixture.db }
})
vi.mock("./store/db/people.js", () => ({
  listPeople: () => [
    { id: "ada", displayName: "Ada", bedtime: null },
    { id: "grace", displayName: "Grace", bedtime: "20:30" },
  ],
  rosterMembersByGroup: () => fixture.rosters,
  minPresentByGroup: () => fixture.minimums,
  getPerson: () => null,
}))
vi.mock("./store/db/queuePeople.js", () => ({
  membersByQueue: () => fixture.members,
}))
vi.mock("./sets.js", () => ({
  getRegistry: async () => ({ sets: fixture.queues }),
  getSet: async (id: string) =>
    fixture.queues.find((queue) => queue.id === id),
}))
vi.mock("./engine/routing.js", () => ({
  // Null routing: the file is absent or unreadable, which the real loader reports as null.
  loadSets: () =>
    fixture.isRoutingUnreadable
      ? null
      : { sets: fixture.routing },
  // A queue gated by `requires_profile` carries no account of its own until `profileBinding`
  // resolves the title; an ungated one is the owner's.
  bindingFor: (cfg?: { requires_profile?: string }) =>
    cfg?.requires_profile
      ? { user_uuid: null, account_id: null }
      : { user_uuid: null, account_id: 1 },
}))
vi.mock("./groups.js", () => ({
  storedGroups: () => [{ id: "friends", label: "Friends" }],
}))
vi.mock("./providers/index.js", () => ({
  providerFor: () => fixture.provider,
}))
vi.mock("./providers/blocks.js", () => ({
  providerIdForSet: () => "plex",
}))
vi.mock("./plex.js", () => ({
  homeUsers: async () => [
    {
      id: 1,
      uuid: null,
      admin: true,
      name: "Ada",
      username: "ada",
    },
    {
      id: 2,
      uuid: "grace-uuid",
      admin: false,
      name: "Grace",
    },
  ],
}))
vi.mock("./config.js", () => ({
  PLEX_TOKEN: "fixture-owner",
  PLEX_URL: "https://media.example.com",
  PLEX_CLIENT_IDENTIFIER: "fixture-client",
}))
vi.mock("./engine/plex-live.js", () => ({
  liveClient: () => ({
    container: async () => ({
      machineIdentifier: "fixture-home-server",
      Metadata: [
        {
          viewCount: fixture.viewCount,
          duration: 30000,
          viewOffset: 4000,
        },
      ],
    }),
  }),
}))
vi.mock("./providers/plex.js", () => ({
  plexProvider: () => fixture.provider,
}))
vi.mock("./nativePlex.js", () => ({
  nativeHomeUsers: async () => {
    // A test's hook into authorization's Plex calls, after it read the queue's settings.
    await fixture.duringAuthorization?.()
    return [
      {
        id: 1,
        uuid: null,
        admin: true,
        name: "Ada",
        username: "ada",
      },
      {
        id: 2,
        uuid: "grace-uuid",
        admin: false,
        name: "Grace",
      },
    ]
  },
  nativeVerifiedProfile: async (proof: string) => {
    if (!proof) throw new Error("Plex sign-in is required")
    // A Plex account outside the owner's Home, exactly as `nativeVerifiedProfile` refuses it.
    if (proof === "fixture-stranger")
      throw new Error(
        "This profile is not enrolled with this QueuePilot server",
      )
    return proof === "fixture-child" ||
      proof.startsWith("fixture-switched-grace")
      ? {
          id: 2,
          uuid: "grace-uuid",
          admin: false,
          name: "Grace",
        }
      : {
          id: 1,
          uuid: null,
          admin: true,
          name: "Ada",
          username: "ada",
        }
  },
  nativeScopeProof: (uuid: string | null) =>
    fixture.scopeProof(uuid),
  nativeLanguages: (proof: string) =>
    fixture.languages(proof),
  nativeGrant: async () => ({
    id: "fixture-home-server",
    baseUrl: "https://media.example.com",
    token: "fixture-server-token",
  }),
  nativeClient: () => ({
    container: async (path: string) => {
      const listed = fixture.metadata[path]
      if (listed === null) return { Metadata: [] }
      return {
        Metadata: [
          {
            viewCount: fixture.viewCount,
            duration: 30000,
            viewOffset: 4000,
            ...listed,
          },
        ],
      }
    },
  }),
  nativeTimeline: async (
    access: { baseUrl: string; token: string },
    query: URLSearchParams,
  ) =>
    fixture.timeline(
      access.baseUrl + "/:/timeline?" + query,
      {
        headers: { "X-Plex-Token": access.token },
      },
    ),
  verifiedFetch: (...args: Parameters<typeof fetch>) =>
    fetch(...args),
}))
vi.mock("./plexReadSnapshot.js", () => ({
  plexReadSnapshot: (client: unknown) => {
    fixture.snapshots.push(client)
    return client
  },
}))
vi.mock("./finished.js", () => ({
  applyQueueWriteSide: (...args: unknown[]) =>
    fixture.writeSide(...args),
  finalizeQueueProgress: fixture.finalize,
  reconcileQueue: fixture.reconcile,
}))
vi.mock("./watchedReset.js", () => ({
  applySeasonalReset: (...args: unknown[]) =>
    fixture.seasonalReset(...args),
}))
vi.mock("./promote.js", () => ({
  recordLead: (...args: unknown[]) =>
    fixture.recordLead(...args),
  recordHandoffLeads: (...args: unknown[]) =>
    fixture.handoffLeads(...args),
}))
vi.mock("./store/db/queueEntryHistory.js", () => ({
  progressFor: () => fixture.ledger,
  savePosition: () => {},
  markCompleted: fixture.markCompleted,
  clearItem: fixture.clearItem,
}))
vi.mock("./engine/resolve.js", () => ({
  loadEntries: () => fixture.entries,
  resolveMember: fixture.resolveMember,
  sectionOf: () => null,
  inProgress: (viewOffset?: number, viewCount?: number) =>
    Number(viewOffset) > 0 && Number(viewCount) < 1,
}))
vi.mock("./engine/select.js", () => ({
  watchedForSet: async () => new Set<string>(),
}))
vi.mock("./queues.js", () => ({
  clearDone: fixture.clearDone,
  listSet: (...args: unknown[]) => fixture.listSet(...args),
}))
vi.mock("./cache.js", () => ({
  bumpGeneration: fixture.bumpGeneration,
}))
vi.mock("./queueItemAdd.js", () => ({
  addQueueItem: fixture.addQueueItem,
  QueueAddError: class QueueAddError extends Error {
    constructor(
      message: string,
      readonly status: 400 | 403,
    ) {
      super(message)
    }
  },
}))

import { withDevice } from "./deviceScope.js"
import { drawRandom } from "./drawRandom.js"
import { profileKey } from "./nativeAccess.js"
import { clearLineupSeeds } from "./nativeLineup.js"
import { LOCKOUT_MS, resetLockState } from "./nativeLock.js"
import {
  _resetNativeNow,
  nativeNow,
} from "./nativeNowPlaying.js"
import { layoutFor } from "./nativeQueueDetail.js"
import {
  _resetLastRewatchPicks,
  _resetPlayerOfInstall,
  continueNativePlan,
  createNativePlan,
  type NativeEvent,
  nativeAddToQueue,
  nativeEvent,
  nativeFullQueue,
  nativeGuide,
  nativeGuideRow,
  nativeMarkWatched,
  nativeQueues,
  readNativePlan,
  safeAvatarUrl,
  validateNativeEvent,
} from "./nativeTv.js"
import {
  nativeTvRoutes,
  tvLockRoutes,
} from "./routes/nativeTvRoutes.js"
import {
  hasStartTicket,
  issueStartTicket,
} from "./tvAppStart.js"
import type { Device } from "./types.js"

const event = (sequence = 1): NativeEvent => ({
  id: `event-${sequence}-fixture`,
  sequence,
  index: 0,
  state: "playing",
  positionMs: 1000,
  durationMs: 30000,
})
beforeEach(() => {
  fixture.viewCount = 1
  fixture.isRoutingUnreadable = false
  fixture.db = new DatabaseSync(":memory:")
  fixture.db.exec(SCHEMA_SQL)
  fixture.members.clear()
  fixture.rosters.clear()
  fixture.minimums.clear()
  fixture.finalize.mockClear()
  fixture.reconcile.mockClear()
  fixture.provider.buckets.mockReset()
  fixture.provider.profileBinding.mockReset()
  fixture.provider.profileToken.mockReset()
  fixture.provider.profileBinding.mockImplementation(
    async (binding, title) =>
      title === "Grace"
        ? {
            ...binding,
            plex_user: "Grace",
            user_uuid: "grace-uuid",
            account_id: 2,
          }
        : binding,
  )
  fixture.scopeProof.mockClear()
  fixture.languages.mockClear()
  resetLockState()
  fixture.provider.profileToken.mockResolvedValue(
    "fixture-server-token",
  )
  fixture.provider.buckets.mockResolvedValue({
    play: [{ ratingKey: "102", title: "The signal" }],
    led: [],
  })
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url === "https://plex.tv/api/v2/user") {
        const token = (
          options?.headers as Record<string, string>
        )?.["X-Plex-Token"]
        return Response.json(
          token === "fixture-child"
            ? { id: 2, uuid: "grace-uuid" }
            : { id: 1, uuid: "ada-uuid" },
        )
      }
      if (url.includes("/:/timeline?")) {
        fixture.timeline(url, options)
        return new Response("", { status: 200 })
      }
      throw new Error("Unexpected request")
    }),
  )
  fixture.timeline.mockClear()
})
describe("native TV sessions", () => {
  test("each person carries their bedtime, and the catalog names the zone it is read in", async () => {
    // decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time: additive
    // fields, display only. Every person is listed whoever is picked, so the TV can name
    // whose bedtime a flag is.
    const catalog = await nativeQueues(["ada"])
    expect(
      catalog.people.map(({ id, bedtime }) => ({
        bedtime,
        id,
      })),
    ).toEqual([
      { bedtime: null, id: "ada" },
      { bedtime: "20:30", id: "grace" },
    ])
    expect(catalog.timeZone).toBe(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    )
  })
  test("filters by Plex and reuses required/optional/group people rules", async () => {
    fixture.members.set("watch", [
      {
        kind: "person",
        id: "ada",
        role: "required",
        position: 0,
      },
      {
        kind: "person",
        id: "grace",
        role: "optional",
        position: 1,
      },
    ])
    expect(
      ((await nativeQueues([])) as { queues: unknown[] })
        .queues,
    ).toHaveLength(1)
    expect(
      (
        (await nativeQueues(["grace"])) as {
          queues: unknown[]
        }
      ).queues,
    ).toHaveLength(0)
    expect(
      (
        (await nativeQueues(["ada", "grace"])) as {
          queues: unknown[]
        }
      ).queues,
    ).toHaveLength(1)
    fixture.members.set("watch", [
      {
        kind: "group",
        id: "friends",
        role: "required",
        position: 0,
      },
    ])
    fixture.rosters.set("friends", [
      { personId: "ada", role: "required" },
      { personId: "grace", role: "required" },
    ])
    fixture.minimums.set("friends", 1)
    expect(
      (
        (await nativeQueues(["grace"])) as {
          queues: unknown[]
        }
      ).queues,
    ).toHaveLength(1)
  })
  test("selects through the provider, hands over the queue profile's grant, and stores no credential", async () => {
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
    )
    expect(plan.items[0]?.resumeMs).toBe(4000)
    expect(fixture.provider.buckets).toHaveBeenCalledOnce()
    // The playback grant rides on the response only, so the TV streams as the queue's profile.
    expect(plan.grants).toEqual([
      {
        serverId: "fixture-home-server",
        baseUrl: "https://media.example.com",
        token: "fixture-server-token",
      },
    ])
    const { grants: _grants, ...rest } = plan
    expect(JSON.stringify(rest)).not.toContain(
      "fixture-server-token",
    )
    expect(JSON.stringify(plan)).not.toContain(
      "fixture-profile",
    )
    expect(
      JSON.stringify(
        fixture.db
          .prepare("SELECT data FROM native_tv_sessions")
          .all(),
      ),
    ).not.toContain("fixture-server-token")
    expect(
      JSON.stringify(
        readNativePlan(plan.id, plan.sessionKey),
      ),
    ).not.toContain("fixture-server-token")
    expect(() =>
      readNativePlan(plan.id, "wrong-key"),
    ).toThrow("authorization")
    expect(
      readNativePlan(plan.id, plan.sessionKey).setId,
    ).toBe("watch")
    // The database holds only the capability hash, so reopening does not need raw secrets.
    const row = fixture.db
      .prepare(
        "SELECT key_hash,data FROM native_tv_sessions",
      )
      .get()
    expect(JSON.stringify(row)).not.toContain(
      plan.sessionKey,
    )
  })
  test("plays a queue as its own profile for any household device, and refuses an outsider", async () => {
    // Signed in as a child, an owner queue plays as the owner: grants are minted for the
    // QUEUE'S profile, never taken from the device's own token.
    const plan = await createNativePlan(
      "watch",
      "fixture-child",
    )
    expect(plan.profileUuid).toBeNull()
    expect(fixture.scopeProof).toHaveBeenCalledWith(null)
    // Its language settings are the queue profile's too, never the device's.
    expect(plan.languages).toMatchObject({
      defaultAudioLanguage: "en",
      autoSelectSubtitle: 1,
    })
    expect(fixture.languages).toHaveBeenCalledWith(
      "fixture-owner",
    )
    expect(fixture.languages).not.toHaveBeenCalledWith(
      "fixture-child",
    )
    expect(fixture.scopeProof).not.toHaveBeenCalledWith(
      "grace-uuid",
    )
    fixture.provider.buckets.mockClear()
    // An account outside the Plex Home is refused before anything is selected or written.
    await expect(
      createNativePlan("watch", "fixture-stranger"),
    ).rejects.toThrow("not enrolled")
    expect(fixture.provider.buckets).not.toHaveBeenCalled()
    expect(fixture.timeline).not.toHaveBeenCalled()
  })
  test("plays a gated queue as the profile it names, whoever is signed in", async () => {
    fixture.queues = [
      ...fixture.queues,
      {
        id: "kids",
        provider_kind: "plex",
        enabled: true,
        source: "queue",
        requires_profile: "Grace",
      },
    ]
    fixture.routing = {
      ...fixture.routing,
      kids: {
        source: "queue",
        enabled: true,
        requires_profile: "Grace",
      },
    }
    try {
      const plan = await createNativePlan(
        "kids",
        "fixture-profile",
      )
      expect(plan).toMatchObject({
        profileUuid: "grace-uuid",
        profileName: "Grace",
      })
      expect(fixture.scopeProof).toHaveBeenCalledWith(
        "grace-uuid",
      )
      // The TV applies Grace's own languages when Plex selects no stream.
      expect(plan.languages).toEqual({
        defaultAudioLanguage: "ja",
        autoSelectAudio: true,
        defaultSubtitleLanguage: "en",
        autoSelectSubtitle: 2,
      })
      // Progress scrobbles through the queue profile's grant, never the device's.
      await nativeEvent(plan.id, plan.sessionKey, event())
      expect(fixture.timeline).toHaveBeenCalledOnce()
      // A profile the Plex Home no longer has is a stated refusal, never the owner's history.
      fixture.routing = {
        ...fixture.routing,
        kids: {
          source: "queue",
          enabled: true,
          requires_profile: "Nobody",
        },
      }
      await expect(
        createNativePlan("kids", "fixture-profile"),
      ).rejects.toThrow("not in this Plex Home")
    } finally {
      fixture.queues = fixture.queues.filter(
        (queue) => queue.id !== "kids",
      )
      delete fixture.routing.kids
    }
  })
  test("persists idempotent progress and never controls an external player", async () => {
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
    )
    const ev = event()
    expect(
      await nativeEvent(plan.id, plan.sessionKey, ev),
    ).toEqual({ ok: true, cursor: 0 })
    expect(
      await nativeEvent(plan.id, plan.sessionKey, ev),
    ).toEqual({
      ok: true,
      duplicate: true,
      cursor: 0,
    })
    expect(fixture.timeline).toHaveBeenCalledOnce()
    const [url, options] = defined(
      fixture.timeline.mock.calls[0],
    )
    expect(url).toContain("state=playing")
    expect(options.headers["X-Plex-Token"]).toBe(
      "fixture-server-token",
    )
    const ended = {
      ...event(2),
      state: "ended" as const,
      positionMs: 30000,
    }
    await nativeEvent(plan.id, plan.sessionKey, ended)
    expect(
      readNativePlan(plan.id, plan.sessionKey).cursor,
    ).toBe(1)
    expect(fixture.finalize).toHaveBeenCalledOnce()
    await expect(
      nativeEvent(plan.id, plan.sessionKey, event(3)),
    ).rejects.toThrow("out-of-order")
  })
  test("rejects malformed positions, stale events and invented section completion", async () => {
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
    )
    expect(() =>
      validateNativeEvent(plan, {
        ...event(),
        durationMs: -1,
      }),
    ).toThrow("Invalid")
    expect(() =>
      validateNativeEvent(plan, {
        ...event(),
        state: "section-end",
      }),
    ).toThrow("no section")
    expect(() =>
      validateNativeEvent(plan, { ...event(), index: 1 }),
    ).toThrow("out-of-order")
  })
  test("continues only after the current lineup finished and honors its finite length", async () => {
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
    )
    await expect(
      continueNativePlan(plan.id, plan.sessionKey),
    ).rejects.toThrow("has not finished")
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(),
      state: "ended",
      positionMs: 30000,
    })
    expect(
      await continueNativePlan(plan.id, plan.sessionKey),
    ).toEqual({ complete: true })
  })
  test("refuses private or credential-bearing avatar redirects", () => {
    expect(
      safeAvatarUrl("https://assets.plex.tv/avatar.jpg"),
    ).toBe(true)
    expect(
      safeAvatarUrl(
        "https://secure.gravatar.com/avatar/fixture",
      ),
    ).toBe(true)
    for (const target of [
      "http://plex.tv/avatar",
      "https://127.0.0.1/avatar",
      "https://user@assets.plex.tv/avatar",
      "https://plex.tv.evil.example/avatar",
    ])
      expect(safeAvatarUrl(target)).toBe(false)
  })
  test("preserves every leaf in an engine-selected episode batch", async () => {
    fixture.provider.buckets.mockResolvedValueOnce({
      play: [{ ratingKey: "102" }, { ratingKey: "103" }],
      led: [],
    })
    expect(
      (
        await createNativePlan("watch", "fixture-profile")
      ).items.map((item) => item.ratingKey),
    ).toEqual(["102", "103"])
  })
  test("captures a fresh baseline when the same file starts again in another entry", async () => {
    fixture.provider.buckets.mockResolvedValueOnce({
      play: [
        { ratingKey: "102", queueEntryKey: "entry-a" },
        { ratingKey: "102", queueEntryKey: "entry-b" },
      ],
      led: [],
    })
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
    )
    await nativeEvent(plan.id, plan.sessionKey, event())
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(2),
      state: "ended",
      positionMs: 30000,
    })
    fixture.viewCount = 2
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(3),
      index: 1,
    })
    const persisted = readNativePlan(
      plan.id,
      plan.sessionKey,
    )
    expect(persisted.items[0]?.queueProviderViewCount).toBe(
      1,
    )
    expect(persisted.items[1]?.queueProviderViewCount).toBe(
      2,
    )
  })
  test("requires authorization on plan creation and scoped session events", async () => {
    const app = nativeTvRoutes()
    const response = await app.request("/native/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setId: "watch" }),
    })
    expect(response.status).toBe(403)
    const created = await app.request("/native/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Plex-Profile-Token": "fixture-profile",
      },
      body: JSON.stringify({ setId: "watch" }),
    })
    expect(created.status).toBe(200)
    const plan = (await created.json()) as { id: string }
    const progress = await app.request(
      `/native/sessions/${plan.id}/events`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event()),
      },
    )
    expect(progress.status).toBe(403)
  })
  test("marks its own refusals of an event, and no failure that a retry can end", async () => {
    const app = nativeTvRoutes()
    const started = await app.request("/native/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Plex-Profile-Token": "fixture-profile",
      },
      body: JSON.stringify({ setId: "watch" }),
    })
    const plan = (await started.json()) as {
      id: string
      sessionKey: string
      hasSessionRefusalField?: boolean
    }
    expect(plan.hasSessionRefusalField).toBe(true)
    // The plan says what this server sends; the stored session does not keep the field.
    expect(
      readNativePlan(plan.id, plan.sessionKey),
    ).not.toHaveProperty("hasSessionRefusalField")
    const read = await app.request(
      `/native/sessions/${plan.id}`,
      {
        headers: {
          "X-Native-Session-Key": plan.sessionKey,
        },
      },
    )
    expect(await read.json()).toMatchObject({
      hasSessionRefusalField: true,
    })
    const send = async (
      body: object,
      key = plan.sessionKey,
      id = plan.id,
    ) => {
      const answer = await app.request(
        `/native/sessions/${id}/events`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Native-Session-Key": key,
          },
          body: JSON.stringify(body),
        },
      )
      return {
        status: answer.status,
        body: (await answer.json()) as Record<
          string,
          unknown
        >,
      }
    }
    for (const [refused, status] of [
      [send(event(), "wrong-key"), 403],
      [send(event(), plan.sessionKey, "unknown"), 403],
      [send({ ...event(), sequence: 0 }), 409],
      [send({ ...event(), state: "dancing" }), 400],
      [send({ ...event(), positionMs: -1 }), 400],
      [send({ ...event(), state: "section-end" }), 400],
    ] as const)
      expect(await refused).toMatchObject({
        status,
        body: {
          error: expect.any(String),
          isSessionRefusal: true,
        },
      })
    // A Plex authorization that fails for a moment keeps its status and is not a refusal.
    for (const [message, status] of [
      ["Plex could not verify this authorization", 403],
      ["Plex could not save playback progress", 503],
    ] as const) {
      fixture.timeline.mockRejectedValueOnce(
        new Error(message),
      )
      expect(await send(event())).toEqual({
        status,
        body: { error: message },
      })
    }
    // The same event is then accepted.
    expect(await send(event())).toMatchObject({
      status: 200,
      body: { ok: true },
    })
  })
})

describe("native TV queue titles", () => {
  // The registry the web Queues page would draw, in registry order. Nameless sets carry their
  // id as `label`, the way the registry makes a label printable, and no `has_explicit_label`.
  const plexQueue = (
    id: string,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    label: id,
    has_explicit_label: false,
    activity: "watching",
    provider_kind: "plex",
    enabled: true,
    source: "queue",
    ...extra,
  })
  const named = (label: string) => ({
    label,
    has_explicit_label: true,
  })
  const registry = [
    plexQueue("ada_named", named("Movies")),
    plexQueue("ada_first"),
    plexQueue("ada_reading", {
      activity: "reading",
      provider_kind: "kavita",
    }),
    plexQueue("ada_second"),
    // Written last, drawn under its parent — so it is the second card of its kind, not the third.
    plexQueue("ada_window", { filtered_from: "ada_first" }),
    plexQueue("grace_shorts", {
      source: "rotation",
      ...named("Shorts"),
    }),
    plexQueue("rules_one", { source: "rotation" }),
    plexQueue("rules_two", { source: "rotation" }),
    plexQueue("legacy_tier", {
      source: "rotation",
      superseded_by: "grace_shorts",
      ...named("Old Tier"),
    }),
  ]
  const original = fixture.queues
  const titles = async () =>
    Object.fromEntries(
      (
        (await nativeQueues([])) as {
          queues: { id: string; title: string }[]
        }
      ).queues.map((queue) => [queue.id, queue.title]),
    )
  beforeEach(() => {
    fixture.queues = registry
    const ada = [
      {
        kind: "person",
        id: "ada",
        role: "required",
        position: 0,
      },
    ]
    for (const id of [
      "ada_named",
      "ada_first",
      "ada_reading",
      "ada_second",
    ])
      fixture.members.set(id, ada)
  })
  afterEach(() => {
    fixture.queues = original
  })

  test("prints the title the web Queues page prints, for every Plex queue", async () => {
    expect(await titles()).toEqual({
      ada_named: "Movies",
      ada_first: "Movies & Shows",
      ada_window: "Movies & Shows 2",
      ada_second: "Movies & Shows 3",
      grace_shorts: "Shorts",
      rules_one: "Movies & Shows",
      rules_two: "Movies & Shows 2",
    })
  })

  test("offers no superseded legacy tier, the way no web picker does", async () => {
    const ids = (
      (await nativeQueues([])) as {
        queues: { id: string }[]
      }
    ).queues.map((queue) => queue.id)
    expect(ids).not.toContain("legacy_tier")
    expect(ids).toContain("grace_shorts")
  })

  test("gives every queue the chooser's poster path, so the TV and the chooser agree", async () => {
    const queues = (
      (await nativeQueues([])) as {
        queues: { id: string; artworkPath: string }[]
      }
    ).queues
    expect(queues.length).toBeGreaterThan(0)
    for (const queue of queues)
      expect(queue.artworkPath).toMatch(
        new RegExp(
          `^/api/chooser/poster/${queue.id}\\?v=[0-9a-f]{16}-`,
        ),
      )
  })

  test("keeps a queue's number when the people filter hides its siblings", async () => {
    // Numbered over the whole registry before the filter, like the web page: hiding Ada's
    // queues must not turn the second Rules queue into the first.
    fixture.members.set("rules_two", [
      {
        kind: "person",
        id: "grace",
        role: "required",
        position: 0,
      },
    ])
    fixture.members.set("rules_one", [
      {
        kind: "person",
        id: "grace",
        role: "required",
        position: 0,
      },
    ])
    const shown = (await nativeQueues(["grace"])) as {
      queues: { id: string; title: string }[]
    }
    expect(
      shown.queues.find((queue) => queue.id === "rules_two")
        ?.title,
    ).toBe("Movies & Shows 2")
  })
})

describe("native TV full queue, item start, and watched marks", () => {
  // One queue-owned show (three episodes and an inline special) and one Plex-history film.
  const episode = (
    ratingKey: string,
    season: number,
    number: number,
    title: string,
  ) => ({
    ratingKey,
    title,
    show: "Signal Garden",
    season,
    episode: number,
    type: "episode",
    viewCount: 0,
  })
  const originalQueues = fixture.queues
  const originalRouting = fixture.routing
  beforeEach(() => {
    fixture.queues = [
      ...originalQueues,
      {
        id: "rules",
        provider_kind: "plex",
        enabled: true,
        source: "rotation",
      },
    ]
    fixture.routing = {
      ...originalRouting,
      rules: {
        source: "rotation",
        account_id: 1,
        enabled: true,
      },
    }
    fixture.entries = [
      {
        key: "signal-garden",
        title: "Signal Garden",
        watchHistory: "queue",
      },
      {
        key: "harbor-lights",
        title: "Harbor Lights",
        watchHistory: "provider",
      },
    ]
    fixture.ledger = new Map([
      [
        "201",
        { isCompleted: true, positionMs: 0, durationMs: 0 },
      ],
      [
        "202",
        {
          isCompleted: false,
          positionMs: 600000,
          durationMs: 1400000,
        },
      ],
    ])
    fixture.resolveMember.mockReset()
    fixture.resolveMember.mockImplementation(
      async (_client: unknown, desc: { key: string }) =>
        desc.key === "signal-garden"
          ? {
              type: "show",
              title: "Signal Garden",
              items: [
                episode("201", 1, 1, "Seedlings"),
                episode("202", 1, 2, "Static Bloom"),
                episode("203", 1, 3, "Night Watering"),
                episode("290", 0, 1, "Greenhouse Special"),
              ],
            }
          : {
              type: "movie",
              title: "Harbor Lights",
              ratingKey: "301",
              items: [
                {
                  ratingKey: "301",
                  title: "Harbor Lights",
                  viewCount: 0,
                },
              ],
            },
    )
    fixture.provider.buckets.mockResolvedValue({
      play: [
        {
          ratingKey: "202",
          queueEntryKey: "signal-garden",
          queueOwnHistory: true,
        },
        {
          ratingKey: "203",
          queueEntryKey: "signal-garden",
          queueOwnHistory: true,
        },
        {
          ratingKey: "301",
          queueEntryKey: "harbor-lights",
        },
      ],
      led: [],
    })
    fixture.markCompleted.mockClear()
    fixture.clearItem.mockClear()
    fixture.clearDone.mockClear()
    fixture.bumpGeneration.mockClear()
  })
  afterEach(() => {
    fixture.queues = originalQueues
    fixture.routing = originalRouting
    fixture.entries = []
    fixture.ledger = new Map()
    clearLineupSeeds()
  })

  test("lists every item with its state, the next item, and where the lineup ends", async () => {
    const full = await nativeFullQueue(
      "watch",
      "fixture-profile",
    )
    expect(full).toMatchObject({
      setId: "watch",
      kind: "picks",
      layout: "list",
      isWholeQueue: true,
      lineup: { count: 3, endPosition: 4 },
      isTruncated: false,
    })
    expect(
      full.entries.map((entry) => entry.entryKey),
    ).toEqual(["signal-garden", "harbor-lights"])
    const items = full.entries.flatMap(
      (entry) => entry.items,
    )
    expect(
      items.map(
        ({
          ratingKey,
          state,
          offsetMs,
          isNext,
          lineupIndex,
          isSpecial,
        }) => ({
          ratingKey,
          state,
          offsetMs,
          isNext,
          lineupIndex,
          isSpecial,
        }),
      ),
    ).toEqual([
      {
        ratingKey: "201",
        state: "watched",
        offsetMs: 0,
        isNext: false,
        lineupIndex: null,
        isSpecial: false,
      },
      {
        ratingKey: "202",
        state: "in_progress",
        offsetMs: 600000,
        isNext: true,
        lineupIndex: 0,
        isSpecial: false,
      },
      {
        ratingKey: "203",
        state: "unwatched",
        offsetMs: 0,
        isNext: false,
        lineupIndex: 1,
        isSpecial: false,
      },
      {
        ratingKey: "290",
        state: "unwatched",
        offsetMs: 0,
        isNext: false,
        lineupIndex: null,
        isSpecial: true,
      },
      {
        ratingKey: "301",
        state: "unwatched",
        offsetMs: 0,
        isNext: false,
        lineupIndex: 2,
        isSpecial: false,
      },
    ])
    expect(
      items.map((item) => item.canMarkWatched),
    ).toEqual([true, true, true, true, false])
    expect(
      items.every(
        (item) => item.serverId === "fixture-home-server",
      ),
    ).toBe(true)
  })

  // The engine reads its random order from drawRandom(); this fake engine does the same, so
  // the draw shows which seed (or Math.random) a call ran under.
  const drawnLineup = () => {
    const draws: number[] = []
    fixture.provider.buckets.mockImplementation(
      async () => {
        const draw = drawRandom()
        draws.push(draw)
        const harbor = {
          ratingKey: "301",
          queueEntryKey: "harbor-lights",
        }
        const signal = {
          ratingKey: "203",
          queueEntryKey: "signal-garden",
          queueOwnHistory: true,
        }
        return {
          play:
            draw < 0.5
              ? [signal, harbor]
              : [harbor, signal],
          led: [],
        }
      },
    )
    return draws
  }
  const tvA = { proof: "fixture-profile", deviceId: "tv-a" }
  const tvB = { proof: "fixture-profile", deviceId: "tv-b" }

  test("a plain start on the TV draws under the seed its full queue showed", async () => {
    const draws = drawnLineup()
    const full = await nativeFullQueue("watch", tvA)
    const shown = full.entries
      .flatMap((entry) => entry.items)
      .filter((item) => item.lineupIndex != null)
      .sort(
        (left, right) =>
          Number(left.lineupIndex) -
          Number(right.lineupIndex),
      )
      .map((item) => item.ratingKey)
    const plan = await createNativePlan("watch", tvA)
    expect(draws[1]).toBe(draws[0])
    expect(
      plan.items.map((item) => item.ratingKey),
    ).toEqual(shown)
    // Not used up: another plain start in the window draws the same way.
    await createNativePlan("watch", tvA)
    expect(draws[2]).toBe(draws[0])
  })

  test("the full queue runs a due seasonal reset before it draws, as a start does", async () => {
    const order: string[] = []
    fixture.seasonalReset.mockImplementationOnce(
      async () => {
        order.push("reset")
        return null
      },
    )
    fixture.provider.buckets.mockImplementationOnce(
      async () => {
        order.push("draw")
        return { play: [], led: [] }
      },
    )
    await nativeFullQueue("watch", tvA)
    expect(
      fixture.seasonalReset.mock.calls.at(-1)?.[0],
    ).toBe("watch")
    expect(order).toEqual(["reset", "draw"])
  })

  test("an exhausted queue that restarts says its next start begins a new round", async () => {
    const empty = { play: [], led: [] }
    fixture.listSet.mockResolvedValue([
      { key: "signal-garden", done: true },
      { key: "harbor-lights", done: false },
    ])
    fixture.provider.buckets.mockResolvedValueOnce({
      ...empty,
      newlyDone: ["harbor-lights"],
    })
    expect(
      (await nativeFullQueue("watch", tvA))
        .isRestartPending,
    ).toBe(false)
    fixture.routing = {
      ...fixture.routing,
      watch: {
        ...fixture.routing.watch,
        restart_when_exhausted: true,
      },
    }
    fixture.provider.buckets.mockResolvedValueOnce({
      ...empty,
      newlyDone: ["harbor-lights"],
    })
    expect(
      (await nativeFullQueue("watch", tvA))
        .isRestartPending,
    ).toBe(true)
    // An entry that is not done and that the start would not mark done keeps the queue going.
    fixture.provider.buckets.mockResolvedValueOnce(empty)
    expect(
      (await nativeFullQueue("watch", tvA))
        .isRestartPending,
    ).toBe(false)
    fixture.listSet.mockResolvedValue([])
  })

  test("a queue-owned entry is listed with its ledger, as the engine reads it", async () => {
    // Without the ledger, a shared-server listing drops an episode by its Plex play count.
    await nativeFullQueue("watch", tvA)
    const ledgerFor = (key: string) =>
      fixture.resolveMember.mock.calls.find(
        (call) => (call[1] as { key?: string }).key === key,
      )?.[8]
    expect(ledgerFor("signal-garden")).toBe(fixture.ledger)
    expect(ledgerFor("harbor-lights")).toBeNull()
  })

  test("a start from a chosen item draws under the seed too", async () => {
    const draws = drawnLineup()
    await nativeFullQueue("watch", tvA)
    await createNativePlan("watch", tvA, {
      entryKey: "signal-garden",
      ratingKey: "203",
      mode: "only",
    })
    expect(draws[1]).toBe(draws[0])
  })

  test("every TV draws the queue's one lineup, at any later time, until it plays", async () => {
    const draws = drawnLineup()
    await nativeFullQueue("watch", tvA)
    await nativeFullQueue("watch", tvB)
    expect(draws[1]).toBe(draws[0])
    // No clock: an hour later, the page still shows the same lineup.
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 60 * 60 * 1000)
    try {
      const plan = await createNativePlan("watch", tvB)
      expect(draws[2]).toBe(draws[0])
      // Backing out before anything plays keeps the lineup.
      await nativeFullQueue("watch", tvA)
      expect(draws[3]).toBe(draws[0])
      // The sitting plays: the next read draws a new order.
      await nativeEvent(plan.id, plan.sessionKey, event())
      await nativeFullQueue("watch", tvA)
      expect(draws[4]).not.toBe(draws[0])
      await createNativePlan("watch", tvA)
      expect(draws[5]).toBe(draws[4])
    } finally {
      now.mockRestore()
    }
  })

  test("a refill and a late start leave alone the lineup a TV shows now", async () => {
    const draws = drawnLineup()
    fixture.routing = {
      ...fixture.routing,
      watch: {
        ...fixture.routing.watch,
        length: 2,
        max_items: 1,
      },
    }
    const plan = await createNativePlan("watch", tvA)
    const late = await createNativePlan("watch", tvB)
    await nativeEvent(plan.id, plan.sessionKey, event())
    // The first sitting plays, so Home now shows a new lineup.
    await nativeFullQueue("watch", tvB)
    const shown = draws.at(-1)
    expect(shown).not.toBe(draws[0])
    // The other TV's start, drawn under the old seed, reports late.
    await nativeEvent(late.id, late.sessionKey, event())
    // The first sitting goes on to its second window.
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(2),
      state: "ended",
      positionMs: 30000,
    })
    const refill = await continueNativePlan(
      plan.id,
      plan.sessionKey,
    )
    if (!("sessionKey" in refill))
      throw new Error("the sitting did not refill")
    await nativeEvent(refill.id, refill.sessionKey, event())
    // The refill names no device, so it keeps the client of the sitting it continues.
    expect(
      new URL(
        String(fixture.timeline.mock.calls.at(-1)?.[0]),
      ).searchParams.get("X-Plex-Client-Identifier"),
    ).toBe("tv-a")
    await nativeFullQueue("watch", tvB)
    expect(draws.at(-1)).toBe(shown)
  })

  test("lays a queue out as a grid only when movies outnumber episodes", () => {
    const of = (movies: number, episodes: number) =>
      layoutFor([
        ...Array.from({ length: movies }, () => ({
          type: "movie",
        })),
        ...Array.from({ length: episodes }, () => ({
          type: "episode",
        })),
      ])
    expect(of(3, 2)).toBe("grid")
    expect(of(2, 2)).toBe("list")
    expect(of(1, 4)).toBe("list")
    expect(of(0, 0)).toBe("list")
  })

  test("reads the full queue for any household device, and for nobody else", async () => {
    await expect(
      nativeFullQueue("watch", "fixture-child"),
    ).resolves.toMatchObject({ setId: "watch" })
    await expect(
      nativeFullQueue("watch", "fixture-stranger"),
    ).rejects.toThrow("not enrolled")
    const response = await nativeTvRoutes().request(
      "/native/queues/watch/full",
    )
    expect(response.status).toBe(403)
  })

  test("answers a Rules queue with its lineup only", async () => {
    fixture.provider.buckets.mockResolvedValue({
      play: [
        {
          ratingKey: "301",
          title: "Harbor Lights",
          type: "movie",
        },
      ],
      led: [],
    })
    const full = await nativeFullQueue(
      "rules",
      "fixture-profile",
    )
    expect(full).toMatchObject({
      kind: "rules",
      isWholeQueue: false,
      layout: "grid",
    })
    expect(
      full.entries[0]?.items.map(
        (item) => item.canMarkWatched,
      ),
    ).toEqual([false])
  })

  test("starts at a picked item and leaves the earlier unwatched item in the queue", async () => {
    fixture.routing = {
      ...fixture.routing,
      watch: {
        ...fixture.routing.watch,
        length: "infinite",
      },
    }
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
      {
        entryKey: "signal-garden",
        ratingKey: "203",
        mode: "continue",
      },
    )
    // The pick, the rest of its entry, then the engine's lineup without the earlier episode.
    expect(
      plan.items.map((item) => item.ratingKey),
    ).toEqual(["203", "290", "301"])
    expect(plan.items[0]?.queueEntryKey).toBe(
      "signal-garden",
    )
    expect(plan.items[0]?.queueOwnHistory).toBe(true)
    expect(plan.refill).toBe(true)
    // Nothing was marked: 202 is still half-watched and comes up again.
    expect(fixture.markCompleted).not.toHaveBeenCalled()
    const full = await nativeFullQueue(
      "watch",
      "fixture-profile",
    )
    const earlier = full.entries[0]?.items.find(
      (item) => item.ratingKey === "202",
    )
    expect(earlier?.state).toBe("in_progress")
  })

  test("plays only the picked item and does not refill", async () => {
    // An endless queue would refill; "play only this" still stops after the one item.
    fixture.routing = {
      ...fixture.routing,
      watch: {
        ...fixture.routing.watch,
        length: "infinite",
      },
    }
    const plan = await createNativePlan(
      "watch",
      "fixture-profile",
      {
        entryKey: "harbor-lights",
        ratingKey: "301",
        mode: "only",
      },
    )
    expect(
      plan.items.map((item) => item.ratingKey),
    ).toEqual(["301"])
    expect(plan.refill).toBe(false)
  })

  test("refuses a start the queue cannot honor, with a stated status", async () => {
    const app = nativeTvRoutes()
    const post = (body: unknown) =>
      app.request("/native/sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plex-Profile-Token": "fixture-profile",
        },
        body: JSON.stringify(body),
      })
    expect(
      (
        await post({
          setId: "watch",
          start: { entryKey: "signal-garden" },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await post({
          setId: "watch",
          start: { entryKey: "nowhere", ratingKey: "203" },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await post({
          setId: "watch",
          start: {
            entryKey: "signal-garden",
            ratingKey: "999",
          },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await post({
          setId: "rules",
          start: {
            entryKey: "signal-garden",
            ratingKey: "203",
          },
        })
      ).status,
    ).toBe(409)
  })

  test("marks a queue-owned item watched and unwatched through the queue's ledger", async () => {
    expect(
      await nativeMarkWatched("watch", "fixture-profile", {
        entryKey: "signal-garden",
        ratingKey: "203",
        isWatched: true,
      }),
    ).toEqual({
      entryKey: "signal-garden",
      ratingKey: "203",
      state: "watched",
    })
    expect(fixture.markCompleted).toHaveBeenCalledWith(
      "watch",
      "signal-garden",
      "203",
    )
    expect(fixture.reconcile).toHaveBeenCalledOnce()
    expect(fixture.bumpGeneration).toHaveBeenCalledOnce()
    await nativeMarkWatched("watch", "fixture-profile", {
      entryKey: "signal-garden",
      ratingKey: "201",
      isWatched: false,
    })
    expect(fixture.clearItem).toHaveBeenCalledWith(
      "watch",
      "signal-garden",
      "201",
    )
    expect(fixture.clearDone).toHaveBeenCalledWith(
      "watch",
      ["signal-garden"],
    )
  })

  test("refuses a watched mark it cannot keep", async () => {
    const app = nativeTvRoutes()
    const mark = (
      body: unknown,
      proof = "fixture-profile",
    ) =>
      app.request("/native/queues/watch/watched", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plex-Profile-Token": proof,
        },
        body: JSON.stringify(body),
      })
    // Plex owns this film's watched state; QueuePilot never scrobbles to Plex.
    expect(
      (
        await mark({
          entryKey: "harbor-lights",
          ratingKey: "301",
          isWatched: true,
        })
      ).status,
    ).toBe(409)
    expect(
      (
        await mark({
          entryKey: "signal-garden",
          ratingKey: "999",
          isWatched: true,
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await mark({
          entryKey: "signal-garden",
          ratingKey: "203",
        })
      ).status,
    ).toBe(400)
    expect(
      // An account outside the Plex Home; a Home member may mark any queue now.
      (
        await mark(
          {
            entryKey: "signal-garden",
            ratingKey: "203",
            isWatched: true,
          },
          "fixture-stranger",
        )
      ).status,
    ).toBe(403)
    expect(fixture.markCompleted).not.toHaveBeenCalled()
  })
})

describe("native TV add to queue", () => {
  const originalQueues = fixture.queues
  const originalRouting = fixture.routing
  const add = (
    setId: string,
    body: unknown,
    proof = "fixture-profile",
  ) =>
    nativeTvRoutes().request(
      `/native/queues/${setId}/items`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plex-Profile-Token": proof,
        },
        body: JSON.stringify(body),
      },
    )
  beforeEach(() => {
    fixture.queues = [
      ...originalQueues,
      {
        id: "rules",
        provider_kind: "plex",
        enabled: true,
        source: "rotation",
      },
    ]
    fixture.routing = {
      ...originalRouting,
      rules: {
        source: "rotation",
        account_id: 1,
        enabled: true,
      },
    }
    fixture.metadata = {
      "/library/metadata/401": {
        type: "movie",
        title: "Glass City",
      },
      "/library/metadata/402": {
        type: "show",
        title: "Orbit Nine",
      },
      "/library/metadata/403": {
        type: "episode",
        title: "The Signal",
      },
      "/library/metadata/404": null,
    }
    fixture.addQueueItem.mockReset()
    fixture.addQueueItem.mockResolvedValue({
      added: true,
      key: "rk:401",
    })
  })
  afterEach(() => {
    fixture.queues = originalQueues
    fixture.routing = originalRouting
    fixture.metadata = {}
  })

  test("adds a home-server movie at the top with the title the profile's grant reads", async () => {
    await expect(
      nativeAddToQueue("watch", "fixture-profile", {
        ratingKey: "401",
      }),
    ).resolves.toEqual({
      added: true,
      key: "rk:401",
      title: "Glass City",
    })
    expect(fixture.addQueueItem).toHaveBeenCalledWith(
      "watch",
      { ratingKey: "401", title: "Glass City" },
      "top",
    )
  })

  test("treats the home server's own id as a home item and another id as a shared server", async () => {
    await nativeAddToQueue("watch", "fixture-profile", {
      ratingKey: "402",
      plexServer: "fixture-home-server",
    })
    expect(fixture.addQueueItem).toHaveBeenLastCalledWith(
      "watch",
      { ratingKey: "402", title: "Orbit Nine" },
      "top",
    )
    await nativeAddToQueue("watch", "fixture-profile", {
      ratingKey: "402",
      plexServer: "fixture-shared-server",
    })
    expect(fixture.addQueueItem).toHaveBeenLastCalledWith(
      "watch",
      {
        ratingKey: "402",
        title: "Orbit Nine",
        plex_server: "fixture-shared-server",
      },
      "top",
    )
  })

  test("answers a duplicate the way the web route does", async () => {
    fixture.addQueueItem.mockResolvedValue({
      added: false,
      key: "rk:401",
      duplicateOf: "rk:401",
    })
    const response = await add("watch", { ratingKey: 401 })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      added: false,
      key: "rk:401",
      duplicateOf: "rk:401",
      title: "Glass City",
    })
  })

  test("refuses what it cannot add, and writes nothing", async () => {
    // A Rules queue chooses its own titles.
    expect(
      (await add("rules", { ratingKey: "401" })).status,
    ).toBe(409)
    // Only a movie or a show is a queue entry.
    expect(
      (await add("watch", { ratingKey: "403" })).status,
    ).toBe(400)
    expect(
      (await add("watch", { ratingKey: "abc" })).status,
    ).toBe(400)
    expect((await add("watch", {})).status).toBe(400)
    // A title this profile's grant cannot read.
    expect(
      (await add("watch", { ratingKey: "404" })).status,
    ).toBe(404)
    // An account outside the Plex Home, and no proof at all.
    expect(
      (
        await add(
          "watch",
          { ratingKey: "401" },
          "fixture-stranger",
        )
      ).status,
    ).toBe(403)
    expect(
      (await add("watch", { ratingKey: "401" }, "")).status,
    ).toBe(403)
    expect(
      (await add("missing", { ratingKey: "401" })).status,
    ).toBe(403)
    expect(fixture.addQueueItem).not.toHaveBeenCalled()
  })
})

describe("native TV catalog: every queue, its audience, whom it plays as, and its lock", () => {
  const originalQueues = fixture.queues
  const originalRouting = fixture.routing
  beforeEach(() => {
    fixture.queues = [
      ...originalQueues,
      {
        id: "kids",
        provider_kind: "plex",
        enabled: true,
        source: "queue",
        requires_profile: "Grace",
        is_locked_on_tv: true,
      },
    ]
    fixture.routing = {
      ...originalRouting,
      kids: {
        source: "queue",
        enabled: true,
        requires_profile: "Grace",
      },
    }
    fixture.members.set("watch", [
      {
        kind: "person",
        id: "ada",
        role: "required",
        position: 0,
      },
      {
        kind: "group",
        id: "friends",
        role: "required",
        position: 1,
      },
      {
        kind: "person",
        id: "grace",
        role: "optional",
        position: 2,
      },
    ])
  })
  afterEach(() => {
    fixture.queues = originalQueues
    fixture.routing = originalRouting
  })
  const catalog = async () =>
    (
      (await nativeQueues([])) as {
        queues: {
          id: string
          audience: string
          playsAs: string | null
          isLocked: boolean
        }[]
      }
    ).queues

  test("lists every queue with its audience text and play-as profile, and no profile gate", async () => {
    const queues = await catalog()
    expect(queues.map((queue) => queue.id)).toEqual([
      "watch",
      "kids",
    ])
    expect(queues[0]).toMatchObject({
      audience: "Ada, Friends",
      playsAs: "Ada",
      isLocked: false,
    })
    expect(queues[1]).toMatchObject({
      audience: "Anybody",
      playsAs: "Grace",
    })
    // The 0.5.5 TV gated on this field; with it gone, an older TV plays every queue too.
    expect(queues[0]).not.toHaveProperty("requiredProfile")
  })

  test("reports a marked queue as locked only while a TV PIN exists", async () => {
    expect((await catalog())[1]?.isLocked).toBe(false)
    await tvLockRoutes().request("/tv-lock/pin", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "2468" }),
    })
    expect((await catalog())[1]?.isLocked).toBe(true)
    expect((await catalog())[0]?.isLocked).toBe(false)
  })
})

describe("native TV PIN lock", () => {
  const originalQueues = fixture.queues
  const device = "fixture-device-0001"
  const headers = (extra: Record<string, string> = {}) => ({
    "Content-Type": "application/json",
    "X-Plex-Profile-Token": "fixture-profile",
    "X-QueuePilot-Device": device,
    ...extra,
  })
  const app = () => nativeTvRoutes()
  const unlockWith = (
    pin: unknown,
    extra: Record<string, string> = {},
  ) =>
    app().request("/native/unlock", {
      method: "POST",
      headers: headers(extra),
      body: JSON.stringify({ pin }),
    })
  const setPinTo = (pin: unknown) =>
    tvLockRoutes().request("/tv-lock/pin", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    })
  beforeEach(async () => {
    fixture.queues = originalQueues.map((originalQueue) =>
      originalQueue.id === "watch"
        ? { ...originalQueue, is_locked_on_tv: true }
        : originalQueue,
    )
    expect((await setPinTo("2468")).status).toBe(200)
  })
  afterEach(() => {
    fixture.queues = originalQueues
    vi.useRealTimers()
  })

  test("stores only a salted scrypt hash, and validates the PIN's shape", async () => {
    const row = fixture.db
      .prepare("SELECT hash FROM native_tv_pin")
      .get() as { hash: string }
    expect(row.hash).toMatch(/^scrypt\$16384\$8\$1\$/)
    expect(row.hash).not.toContain("2468")
    for (const bad of [
      "123",
      "123456789",
      "12a4",
      1234,
      null,
    ])
      expect((await setPinTo(bad)).status).toBe(400)
    expect(
      await (
        await tvLockRoutes().request("/tv-lock")
      ).json(),
    ).toEqual({ hasPin: true })
  })

  test("a card's start keeps its ticket while the TV PIN is asked, so the unlocked retry plays", async () => {
    const ticket = issueStartTicket("watch")
    const locked = await app().request(
      "/native/remote-starts",
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ setId: "watch", ticket }),
      },
    )
    expect(locked.status).toBe(423)
    const { unlockToken } = (await (
      await unlockWith("2468")
    ).json()) as { unlockToken: string }
    const opened = await app().request(
      "/native/remote-starts",
      {
        method: "POST",
        headers: headers({
          "X-QueuePilot-Unlock": unlockToken,
        }),
        body: JSON.stringify({ setId: "watch", ticket }),
      },
    )
    expect(opened.status).toBe(200)
  })

  test("the web app shows a card's start on its player while the TV PIN is asked, then as it plays", async () => {
    _resetNativeNow()
    _resetPlayerOfInstall()
    const ticket = withDevice(
      { id: "tv-two" } as Device,
      () => issueStartTicket("watch"),
    )
    const start = (
      path: string,
      body: object,
      extra: Record<string, string> = {},
    ) =>
      app().request(path, {
        method: "POST",
        headers: headers(extra),
        body: JSON.stringify(body),
      })
    const shown = () => nativeNow("tv-two")
    expect(
      (
        await start("/native/remote-starts", {
          setId: "watch",
          ticket,
        })
      ).status,
    ).toBe(423)
    expect(shown()).toMatchObject({
      set: "watch",
      now: { state: "awaiting-pin", deviceId: "tv-two" },
    })
    const { unlockToken } = (await (
      await unlockWith("2468")
    ).json()) as { unlockToken: string }
    const unlocked = { "X-QueuePilot-Unlock": unlockToken }
    const plan = (await (
      await start(
        "/native/remote-starts",
        { setId: "watch", ticket },
        unlocked,
      )
    ).json()) as { id: string; sessionKey: string }
    expect(shown()?.now.state).toBe("starting")
    // Plex cannot take the report. The TV plays all the same.
    fixture.timeline.mockRejectedValueOnce(
      new Error("Plex could not save playback progress"),
    )
    await expect(
      nativeEvent(plan.id, plan.sessionKey, event()),
    ).rejects.toThrow()
    expect(shown()?.now).toMatchObject({
      state: "playing",
      position: 1,
      duration: 30,
    })
    // A refused report says nothing about the TV.
    await expect(
      nativeEvent(plan.id, plan.sessionKey, {
        ...event(),
        index: 5,
        state: "stopped",
      }),
    ).rejects.toThrow("Stale")
    expect(shown()?.now.state).toBe("playing")
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(2),
      state: "stopped",
    })
    expect(shown()).toBeNull()
    // The person starts a queue on that TV itself, after this server restarted: no ticket names
    // the player, and the TV's install does.
    _resetPlayerOfInstall()
    expect(
      (
        await start(
          "/native/sessions",
          { setId: "watch" },
          unlocked,
        )
      ).status,
    ).toBe(200)
    expect(shown()?.now.state).toBe("starting")
    _resetNativeNow()
  })

  test("a start stopped while the TV waits for its answer does not come back as a PIN wait", async () => {
    _resetNativeNow()
    let isStopped = false
    const ticket = withDevice(
      { id: "tv-two" } as Device,
      () =>
        issueStartTicket(
          "watch",
          () => false,
          () => {
            // The claim reads "not stopped". Stop is pressed right after it.
            const isStoppedBefore = isStopped
            isStopped = true
            return isStoppedBefore
          },
        ),
    )
    const answer = await app().request(
      "/native/remote-starts",
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ setId: "watch", ticket }),
      },
    )
    expect(answer.status).toBe(423)
    expect(nativeNow("tv-two")).toBeNull()
  })

  test("a sitting on a TV that no start names is shown for no player", async () => {
    _resetNativeNow()
    _resetPlayerOfInstall()
    fixture.queues = originalQueues
    const plan = await createNativePlan("watch", {
      proof: "fixture-profile",
      deviceId: "another-install-0001",
    })
    expect(plan).not.toHaveProperty("playerId")
    await nativeEvent(plan.id, plan.sessionKey, event())
    expect(nativeNow(null)).toBeNull()
  })

  test("a queue locked, or a PIN changed, while a card's start is made asks for the PIN", async () => {
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const sessionsBefore = sessions()
    const lockedQueues = fixture.queues
    const draw =
      fixture.provider.buckets.getMockImplementation()
    const remoteStart = (
      extra: Record<string, string> = {},
    ) =>
      app().request("/native/remote-starts", {
        method: "POST",
        headers: headers(extra),
        body: JSON.stringify({
          setId: "watch",
          ticket: issueStartTicket("watch"),
        }),
      })
    const lock = () => {
      fixture.queues = lockedQueues
    }
    const writes = () => ({
      resets: fixture.seasonalReset.mock.calls.length,
      history: fixture.writeSide.mock.calls.length,
    })
    try {
      // Unlocked when the request began, then marked Locked on TV: while authorization waits on
      // Plex (before the seasonal reset), while the draw does (before the history write), and
      // after the history write (before the session).
      for (const when of [
        "authorization",
        "draw",
        "history",
      ]) {
        fixture.queues = originalQueues
        const before = writes()
        if (when === "authorization")
          fixture.duringAuthorization = lock
        else if (when === "draw")
          fixture.provider.buckets.mockImplementationOnce(
            async (...args: unknown[]) => {
              lock()
              return draw?.(...args)
            },
          )
        else
          fixture.writeSide.mockImplementationOnce(
            async () => lock(),
          )
        const locked = await remoteStart()
        fixture.duringAuthorization = null
        expect(locked.status).toBe(423)
        expect(await locked.json()).toMatchObject({
          isLocked: true,
        })
        expect(writes()).toEqual(
          when === "authorization"
            ? before
            : when === "draw"
              ? { ...before, resets: before.resets + 1 }
              : {
                  resets: before.resets + 1,
                  history: before.history + 1,
                },
        )
      }
      // Unlocked by this TV, then the household PIN changes while the draw waits on Plex.
      fixture.queues = lockedQueues
      const { unlockToken } = (await (
        await unlockWith("2468")
      ).json()) as { unlockToken: string }
      const before = writes()
      fixture.provider.buckets.mockImplementationOnce(
        async (...args: unknown[]) => {
          expect((await setPinTo("1357")).status).toBe(200)
          return draw?.(...args)
        },
      )
      const revoked = await remoteStart({
        "X-QueuePilot-Unlock": unlockToken,
      })
      expect(revoked.status).toBe(423)
      expect(writes().history).toBe(before.history)
      expect(sessions()).toBe(sessionsBefore)
    } finally {
      fixture.queues = lockedQueues
      fixture.duringAuthorization = null
    }
  })

  test("refuses every route of a locked queue with 423 until the device unlocks it", async () => {
    const full = await app().request(
      "/native/queues/watch/full",
      { headers: headers() },
    )
    expect(full.status).toBe(423)
    expect(await full.json()).toMatchObject({
      isLocked: true,
    })
    const start = await app().request("/native/sessions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ setId: "watch" }),
    })
    expect(start.status).toBe(423)
    const watched = await app().request(
      "/native/queues/watch/watched",
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          entryKey: "x",
          ratingKey: "1",
          isWatched: true,
        }),
      },
    )
    expect(watched.status).toBe(423)
    const added = await app().request(
      "/native/queues/watch/items",
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ ratingKey: "401" }),
      },
    )
    expect(added.status).toBe(423)
    expect(fixture.provider.buckets).not.toHaveBeenCalled()

    const unlocked = await unlockWith("2468")
    expect(unlocked.status).toBe(200)
    const { unlockToken, expiresAt } =
      (await unlocked.json()) as {
        unlockToken: string
        expiresAt: number
      }
    expect(expiresAt - Date.now()).toBeGreaterThan(
      3.9 * 3600_000,
    )
    const opened = await app().request("/native/sessions", {
      method: "POST",
      headers: headers({
        "X-QueuePilot-Unlock": unlockToken,
      }),
      body: JSON.stringify({ setId: "watch" }),
    })
    expect(opened.status).toBe(200)

    // Bound to the device AND the account it was issued to.
    const otherDevice = await app().request(
      "/native/queues/watch/full",
      {
        headers: headers({
          "X-QueuePilot-Unlock": unlockToken,
          "X-QueuePilot-Device": "fixture-device-0002",
        }),
      },
    )
    expect(otherDevice.status).toBe(423)
    const otherAccount = await app().request(
      "/native/queues/watch/full",
      {
        headers: headers({
          "X-QueuePilot-Unlock": unlockToken,
          "X-Plex-Profile-Token": "fixture-child",
        }),
      },
    )
    expect(otherAccount.status).toBe(423)

    // Changing the PIN revokes every unlock.
    await setPinTo("1357")
    const revoked = await app().request(
      "/native/queues/watch/full",
      {
        headers: headers({
          "X-QueuePilot-Unlock": unlockToken,
        }),
      },
    )
    expect(revoked.status).toBe(423)
  })

  test("counts wrong PINs for the household and locks every attempt out after five", async () => {
    for (let left = 4; left >= 1; left--) {
      const wrong = await unlockWith("0000")
      expect(wrong.status).toBe(403)
      expect(await wrong.json()).toMatchObject({
        attemptsLeft: left,
      })
    }
    const fifth = await unlockWith("0000")
    expect(fifth.status).toBe(429)
    expect(fifth.headers.get("Retry-After")).toBe(
      String(LOCKOUT_MS / 1000),
    )
    // Even the right PIN, and from another device, waits out the lockout.
    expect(
      (
        await unlockWith("2468", {
          "X-QueuePilot-Device": "fixture-device-0002",
        })
      ).status,
    ).toBe(429)
    vi.useFakeTimers({
      now: Date.now() + LOCKOUT_MS + 1000,
      toFake: ["Date"],
    })
    expect((await unlockWith("2468")).status).toBe(200)
  })

  test("needs a device id and a household account, and answers 409 with no PIN set", async () => {
    expect(
      (
        await app().request("/native/unlock", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Plex-Profile-Token": "fixture-profile",
          },
          body: JSON.stringify({ pin: "2468" }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await unlockWith("2468", {
          "X-Plex-Profile-Token": "fixture-stranger",
        })
      ).status,
    ).toBe(403)
    await tvLockRoutes().request("/tv-lock/pin", {
      method: "DELETE",
    })
    expect((await unlockWith("2468")).status).toBe(409)
    // With no PIN, the marked queue opens like any other.
    const full = await app().request(
      "/native/queues/watch/full",
      { headers: headers() },
    )
    expect(full.status).not.toBe(423)
  })

  test("keeps a started sitting going without asking again", async () => {
    const { unlockToken } = (await (
      await unlockWith("2468")
    ).json()) as { unlockToken: string }
    const plan = await createNativePlan("watch", {
      proof: "fixture-profile",
      deviceId: device,
      unlockToken,
    })
    resetLockState()
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(1),
      state: "ended",
      positionMs: 30000,
    })
    // The session key authorizes the refill; the lock is not asked again mid-sitting.
    await expect(
      continueNativePlan(plan.id, plan.sessionKey),
    ).resolves.toBeDefined()
  })
})

describe("a start sent by a card or the chooser", () => {
  const start = (
    body: Record<string, unknown>,
    device = "fixture-device-0001",
  ) =>
    nativeTvRoutes().request("/native/remote-starts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Plex-Profile-Token": "fixture-profile",
        ...(device
          ? { "X-QueuePilot-Device": device }
          : {}),
      },
      body: JSON.stringify(body),
    })
  test("plays with this server's ticket, once", async () => {
    const ticket = issueStartTicket("watch")
    expect(
      (await start({ setId: "watch", ticket })).status,
    ).toBe(200)
    // The intent is used: replaying it starts nothing.
    const again = await start({ setId: "watch", ticket })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({
      isForeignStart: true,
    })
  })
  test("passes the item the TV has on its screen, and ignores a malformed one or one from a TV with no id", async () => {
    _resetLastRewatchPicks()
    fixture.provider.buckets.mockImplementation(
      async ({
        lastMovieRk,
      }: {
        lastMovieRk?: string | null
      }) => ({
        play: [
          { ratingKey: "102", title: "The signal" },
          { ratingKey: "103", title: "The return" },
        ]
          .filter((item) => item.ratingKey !== lastMovieRk)
          .slice(0, 1),
        led: [],
        isRewatch: true,
      }),
    )
    const first = (await (
      await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
    ).json()) as { id: string }
    const onScreen = { sessionId: first.id, index: 0 }
    for (const [sent, device, lastMovieRk] of [
      [{ ...onScreen, index: -1 }, undefined, null],
      [onScreen, "", null],
      [onScreen, undefined, "102"],
    ] as const) {
      expect(
        (
          await start(
            {
              setId: "watch",
              ticket: issueStartTicket("watch"),
              onScreen: sent,
            },
            device,
          )
        ).status,
      ).toBe(200)
      expect(
        fixture.provider.buckets.mock.calls.at(-1)?.[0],
      ).toMatchObject({ lastMovieRk })
    }
  })
  test("Stop for this TV refuses its start, also while the session is being made", async () => {
    let isStopped = false
    const ticket = issueStartTicket(
      "watch",
      () => false,
      () => isStopped,
    )
    const draw =
      fixture.provider.buckets.getMockImplementation()
    fixture.provider.buckets.mockImplementationOnce(
      async (...args: unknown[]) => {
        // Stop is pressed in the web app while the server makes the TV's session.
        isStopped = true
        return draw?.(...args)
      },
    )
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const sessionsBefore = sessions()
    const writesBefore = fixture.writeSide.mock.calls.length
    const stopped = await start({ setId: "watch", ticket })
    expect(stopped.status).toBe(409)
    expect(await stopped.json()).not.toHaveProperty(
      "isForeignStart",
    )
    // Stopped while the draw waited on Plex: the queue's history and the sessions are untouched.
    expect(fixture.writeSide.mock.calls.length).toBe(
      writesBefore,
    )
    expect(sessions()).toBe(sessionsBefore)
    // Stopped after the history was written: that write stays, and no session is made.
    let isStoppedLate = false
    fixture.writeSide.mockImplementationOnce(async () => {
      isStoppedLate = true
    })
    const late = await start({
      setId: "watch",
      ticket: issueStartTicket(
        "watch",
        () => false,
        () => isStoppedLate,
      ),
    })
    expect(late.status).toBe(409)
    expect(fixture.writeSide.mock.calls.length).toBe(
      writesBefore + 1,
    )
    expect(sessions()).toBe(sessionsBefore)
    // Stop lands as the session is written: the start was handed over just before, and used its
    // ticket up, so the plan goes to the TV and no refused start leaves a session behind.
    let isStoppedAtWrite = false
    const prepare = fixture.db.prepare.bind(fixture.db)
    const watching = vi
      .spyOn(fixture.db, "prepare")
      .mockImplementation((sql: string) => {
        const statement = prepare(sql)
        if (
          !sql.startsWith("INSERT INTO native_tv_sessions")
        )
          return statement
        const run = statement.run.bind(statement)
        return Object.assign(statement, {
          run: (...args: Parameters<typeof run>) => {
            isStoppedAtWrite = true
            return run(...args)
          },
        })
      })
    const handedTicket = issueStartTicket(
      "watch",
      () => false,
      () => isStoppedAtWrite,
    )
    const handed = await start({
      setId: "watch",
      ticket: handedTicket,
    })
    watching.mockRestore()
    expect(isStoppedAtWrite).toBe(true)
    expect(handed.status).toBe(200)
    expect(sessions()).toBe(sessionsBefore + 1)
    // The ticket is used up, not merely claimed: posting it again starts nothing.
    expect(hasStartTicket(handedTicket, "watch")).toBe(
      false,
    )
    expect(
      (
        await start({
          setId: "watch",
          ticket: handedTicket,
        })
      ).status,
    ).toBe(409)
    expect(sessions()).toBe(sessionsBefore + 1)
    // A ticket from before a Stop is refused outright, a TV PIN retry among them.
    const later = issueStartTicket(
      "watch",
      () => false,
      () => true,
    )
    expect(
      (await start({ setId: "watch", ticket: later }))
        .status,
    ).toBe(409)
  })
  test("a start whose queue now plays as another profile than routing approved is not handed over", async () => {
    const plan = (await (
      await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
    ).json()) as {
      profileName: string
      profileUuid: string | null
    }
    const approved = profileKey(
      plan.profileUuid,
      plan.profileName,
    )
    const bound = (key: string) =>
      issueStartTicket(
        "watch",
        () => false,
        () => false,
        key,
      )
    const resetsBefore =
      fixture.seasonalReset.mock.calls.length
    expect(
      (
        await start({
          setId: "watch",
          ticket: bound(approved),
        })
      ).status,
    ).toBe(200)
    // An accepted start runs the queue's seasonal reset; the refused one below must not.
    expect(fixture.seasonalReset.mock.calls.length).toBe(
      resetsBefore + 1,
    )
    // Routing approved another profile; the queue was rebound before the TV posted.
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const sessionsBefore = sessions()
    const drawsBefore =
      fixture.provider.buckets.mock.calls.length
    const rebound = await start({
      setId: "watch",
      ticket: bound(
        profileKey(
          plan.profileUuid,
          `${plan.profileName}-before`,
        ),
      ),
    })
    expect(rebound.status).toBe(409)
    expect(await rebound.json()).toEqual({
      error:
        "This queue now plays as another profile. Start it again.",
    })
    // Another account took the approved profile's title: the same name, another account.
    const retitled = await start({
      setId: "watch",
      ticket: bound(
        profileKey(
          "another-account-uuid",
          plan.profileName,
        ),
      ),
    })
    expect(retitled.status).toBe(409)
    expect(await retitled.json()).toEqual({
      error:
        "This queue now plays as another profile. Start it again.",
    })
    // Withheld before anything is written: no draw (which reconciles the queue's history) and
    // no session.
    expect(fixture.provider.buckets.mock.calls.length).toBe(
      drawsBefore,
    )
    expect(sessions()).toBe(sessionsBefore)
    expect(fixture.seasonalReset.mock.calls.length).toBe(
      resetsBefore + 1,
    )
  })
  test("a queue rebound to another profile while the server waits on Plex is not handed over", async () => {
    const plan = (await (
      await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
    ).json()) as {
      profileName: string
      profileUuid: string | null
    }
    const saved = fixture.routing
    const rebound = {
      ...saved,
      watch: { ...saved.watch, requires_profile: "Grace" },
    }
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const sessionsBefore = sessions()
    const writesBefore = fixture.writeSide.mock.calls.length
    const draw =
      fixture.provider.buckets.getMockImplementation()
    try {
      // While authorization's Plex calls are pending, and while the draw waits on Plex.
      for (const isDuringDraw of [false, true]) {
        if (isDuringDraw)
          fixture.provider.buckets.mockImplementationOnce(
            async (...args: unknown[]) => {
              fixture.routing = rebound
              return draw?.(...args)
            },
          )
        else
          fixture.duringAuthorization = () => {
            fixture.routing = rebound
          }
        const refused = await start({
          setId: "watch",
          ticket: issueStartTicket(
            "watch",
            () => false,
            () => false,
            profileKey(plan.profileUuid, plan.profileName),
          ),
        })
        expect(refused.status).toBe(409)
        expect(await refused.json()).toEqual({
          error:
            "This queue now plays as another profile. Start it again.",
        })
        fixture.routing = saved
        fixture.duringAuthorization = null
      }
      expect(fixture.writeSide.mock.calls.length).toBe(
        writesBefore,
      )
      expect(sessions()).toBe(sessionsBefore)
    } finally {
      fixture.routing = saved
      fixture.duringAuthorization = null
    }
  })
  test("a queue deleted or disabled while its TV start was made plays nothing", async () => {
    const savedRouting = fixture.routing
    const savedQueues = fixture.queues
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const sessionsBefore = sessions()
    const writesBefore = fixture.writeSide.mock.calls.length
    const draw =
      fixture.provider.buckets.getMockImplementation()
    const disable = () => {
      fixture.queues = savedQueues.map((queue) =>
        queue.id === "watch"
          ? { ...queue, enabled: false }
          : queue,
      )
    }
    const remove = () => {
      const { watch: _removed, ...rest } = savedRouting
      fixture.routing = rest
    }
    try {
      // While the draw waits on Plex, and after the queue's history is written.
      for (const [change, isDuringDraw] of [
        [disable, true],
        [remove, true],
        [disable, false],
        [remove, false],
      ] as const) {
        if (isDuringDraw)
          fixture.provider.buckets.mockImplementationOnce(
            async (...args: unknown[]) => {
              change()
              return draw?.(...args)
            },
          )
        else
          fixture.writeSide.mockImplementationOnce(
            async () => {
              change()
            },
          )
        const refused = await start({
          setId: "watch",
          ticket: issueStartTicket("watch"),
        })
        expect(refused.status).toBe(403)
        expect(await refused.json()).toEqual({
          error: "This queue is unavailable",
        })
        fixture.routing = savedRouting
        fixture.queues = savedQueues
      }
      // Only the two refusals after the history write wrote it.
      expect(fixture.writeSide.mock.calls.length).toBe(
        writesBefore + 2,
      )
      expect(sessions()).toBe(sessionsBefore)
    } finally {
      fixture.routing = savedRouting
      fixture.queues = savedQueues
    }
  })
  test("a queue whose settings change while its TV start is made plays nothing", async () => {
    const saved = fixture.routing
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const sessionsBefore = sessions()
    const draw =
      fixture.provider.buckets.getMockImplementation()
    const writes = () => ({
      resets: fixture.seasonalReset.mock.calls.length,
      history: fixture.writeSide.mock.calls.length,
    })
    try {
      // A later profile binding row now names another account, while authorization waits on
      // Plex: the play-as stays the first row's, so only the whole settings tell.
      const rebinding = {
        ...saved,
        watch: {
          ...saved.watch,
          profiles: [
            { plex_user: "Ada", account_id: 1 },
            { plex_user: "ada", account_id: 7 },
          ],
        },
      }
      let before = writes()
      fixture.duringAuthorization = () => {
        fixture.routing = rebinding
      }
      const rebound = await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
      fixture.duringAuthorization = null
      fixture.routing = saved
      expect(rebound.status).toBe(409)
      expect(await rebound.json()).toEqual({
        error:
          "This queue's settings changed while it started. Start it again.",
      })
      expect(writes()).toEqual(before)
      // A rating limit narrows while the draw waits on Plex: the loader keeps it as a Set.
      fixture.routing = {
        ...saved,
        watch: {
          ...saved.watch,
          allowed_ratings: new Set(["TV-PG"]),
        },
      }
      const limited = fixture.routing
      before = writes()
      fixture.provider.buckets.mockImplementationOnce(
        async (...args: unknown[]) => {
          fixture.routing = {
            ...limited,
            watch: {
              ...limited.watch,
              allowed_ratings: new Set(["TV-Y"]),
            },
          }
          return draw?.(...args)
        },
      )
      const narrowed = await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
      fixture.routing = saved
      expect(narrowed.status).toBe(409)
      expect(writes().history).toBe(before.history)
      // The settings file cannot be read after authorization: nothing more is written.
      before = writes()
      fixture.duringAuthorization = () => {
        fixture.isRoutingUnreadable = true
      }
      const unreadable = await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
      fixture.duringAuthorization = null
      fixture.isRoutingUnreadable = false
      expect(unreadable.status).toBe(409)
      expect(await unreadable.json()).toEqual({
        error:
          "This queue's settings could not be read. Start it again.",
      })
      expect(writes()).toEqual(before)
      // The queue moves to another provider while the draw waits on Plex.
      before = writes()
      fixture.provider.buckets.mockImplementationOnce(
        async (...args: unknown[]) => {
          fixture.routing = {
            ...saved,
            watch: { ...saved.watch, provider: "kavita" },
          }
          return draw?.(...args)
        },
      )
      const moved = await start({
        setId: "watch",
        ticket: issueStartTicket("watch"),
      })
      fixture.routing = saved
      expect(moved.status).toBe(409)
      expect(writes()).toEqual({
        ...before,
        resets: before.resets + 1,
      })
      expect(sessions()).toBe(sessionsBefore)
    } finally {
      fixture.routing = saved
      fixture.duringAuthorization = null
    }
  })
  test("a queue set to play only in Plex while its TV start waited is not made in the TV", async () => {
    const saved = fixture.routing
    const sessions = () =>
      (
        fixture.db
          .prepare(
            "SELECT COUNT(*) AS n FROM native_tv_sessions",
          )
          .get() as { n: number }
      ).n
    const drawsBefore =
      fixture.provider.buckets.mock.calls.length
    const sessionsBefore = sessions()
    try {
      // Before the TV posts its ticket (a PIN wait), and while authorization's Plex calls are
      // pending, after it read the queue's settings.
      for (const isDuringAuthorization of [false, true]) {
        const changed = {
          ...saved,
          watch: {
            ...saved.watch,
            power_off_when_done: true,
          },
        }
        if (isDuringAuthorization)
          fixture.duringAuthorization = () => {
            fixture.routing = changed
          }
        else fixture.routing = changed
        const refused = await start({
          setId: "watch",
          ticket: issueStartTicket("watch"),
        })
        expect(refused.status).toBe(409)
        expect(await refused.json()).toEqual({
          error:
            "This queue now plays only in Plex. Start it again.",
        })
        fixture.routing = saved
        fixture.duringAuthorization = null
      }
      expect(
        fixture.provider.buckets.mock.calls.length,
      ).toBe(drawsBefore)
      expect(sessions()).toBe(sessionsBefore)
    } finally {
      fixture.routing = saved
      fixture.duringAuthorization = null
    }
  })
  test("two requests with one ticket start one session", async () => {
    const ticket = issueStartTicket("watch")
    const statuses = (
      await Promise.all([
        start({ setId: "watch", ticket }),
        start({ setId: "watch", ticket }),
      ])
    ).map((response) => response.status)
    expect(statuses.sort()).toEqual([200, 409])
    expect(fixture.provider.buckets).toHaveBeenCalledOnce()
  })
  test("refuses a ticket another QueuePilot server sent, one for another queue, or none", async () => {
    // Another server's card for a queue that has the same id here.
    expect(
      (
        await start({
          setId: "watch",
          ticket: "6f1c8a52-0d0e-4a43-9a51-3b7c2f0e9d11",
        })
      ).status,
    ).toBe(409)
    expect(
      (
        await start({
          setId: "watch",
          ticket: issueStartTicket("kids"),
        })
      ).status,
    ).toBe(409)
    expect((await start({ setId: "watch" })).status).toBe(
      409,
    )
    expect(fixture.provider.buckets).not.toHaveBeenCalled()
  })
  test("a person's own start on the TV needs no ticket", async () => {
    const own = await nativeTvRoutes().request(
      "/native/sessions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Plex-Profile-Token": "fixture-profile",
        },
        body: JSON.stringify({ setId: "watch" }),
      },
    )
    expect(own.status).toBe(200)
  })
})

describe("a rewatch queue started twice", () => {
  // A card, chooser, or remote start (POST /api/native/remote-starts) on one TV.
  const card = () =>
    createNativePlan(
      "watch",
      { proof: "fixture-profile", deviceId: "tv-a" },
      null,
      true,
    )
  // The TV reports that the sitting's first item plays.
  const plays = (plan: {
    id: string
    sessionKey: string
  }) => nativeEvent(plan.id, plan.sessionKey, event())
  const twoFilms = async ({
    lastMovieRk,
  }: {
    lastMovieRk?: string | null
  }) => ({
    play: [
      ["102", "The signal"],
      ["103", "The return"],
    ]
      .filter(([ratingKey]) => ratingKey !== lastMovieRk)
      .slice(0, 1)
      .map(([ratingKey, title]) => ({ ratingKey, title })),
    led: [],
    isRewatch: true,
  })
  beforeEach(() => {
    _resetLastRewatchPicks()
    fixture.provider.buckets.mockImplementation(twoFilms)
  })
  test("a second card scan does not draw the film that is playing", async () => {
    await plays(await card())
    expect(
      fixture.provider.buckets.mock.calls[0]?.[0],
    ).toMatchObject({ lastMovieRk: null })
    expect((await card()).items[0]?.ratingKey).toBe("103")
    expect(
      fixture.provider.buckets.mock.calls[1]?.[0],
    ).toMatchObject({ lastMovieRk: "102" })
  })
  test("a sitting that never played is not remembered", async () => {
    await card()
    await card()
    expect(
      fixture.provider.buckets.mock.calls[1]?.[0],
    ).toMatchObject({ lastMovieRk: null })
  })
  test("a start that arrives after the newer one, and never plays, never replaces its film", async () => {
    // The TV numbered the starts A then B and plays only B, but B's request arrived first.
    const newer = await card()
    expect(newer.items[0]?.ratingKey).toBe("102")
    await plays(newer)
    // A arrives late, draws 103, and the TV discards it.
    expect((await card()).items[0]?.ratingKey).toBe("103")
    await card()
    expect(
      fixture.provider.buckets.mock.calls.at(-1)?.[0],
    ).toMatchObject({ lastMovieRk: "102" })
  })
  test("a film skipped before it played is not the one remembered", async () => {
    fixture.provider.buckets.mockImplementation(
      async () => ({
        play: [
          { ratingKey: "102", title: "The signal" },
          { ratingKey: "103", title: "The return" },
        ],
        led: [],
        isRewatch: true,
      }),
    )
    const plan = await card()
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(1),
      state: "skip",
    })
    await nativeEvent(plan.id, plan.sessionKey, {
      ...event(2),
      index: 1,
    })
    await card()
    expect(
      fixture.provider.buckets.mock.calls.at(-1)?.[0],
    ).toMatchObject({ lastMovieRk: "103" })
  })
  test("the film counts as playing when Plex cannot take its timeline", async () => {
    const plan = await card()
    fixture.timeline.mockImplementationOnce(() => {
      throw new Error("Plex timed out")
    })
    await expect(plays(plan)).rejects.toThrow()
    await card()
    expect(
      fixture.provider.buckets.mock.calls.at(-1)?.[0],
    ).toMatchObject({ lastMovieRk: "102" })
  })
  test("a retried report of an older sitting never replaces the newer sitting's film", async () => {
    // TV A plays 102, but Plex cannot take the timeline, so A keeps the report to send again.
    const older = await card()
    fixture.timeline.mockImplementationOnce(() => {
      throw new Error("Plex timed out")
    })
    await expect(plays(older)).rejects.toThrow()
    // TV B's scan leaves out 102 and plays 103.
    const newer = await card()
    expect(newer.items[0]?.ratingKey).toBe("103")
    await plays(newer)
    // A's report arrives again, and the next scan still leaves out what B plays.
    await plays(older)
    await card()
    expect(
      fixture.provider.buckets.mock.calls.at(-1)?.[0],
    ).toMatchObject({ lastMovieRk: "103" })
  })
  test("another TV's late first report never replaces this TV's film", async () => {
    const onTv = (deviceId: string) =>
      createNativePlan(
        "watch",
        { proof: "fixture-profile", deviceId },
        null,
        true,
      )
    // TV A starts 102, but its "playing" waits in its outbox while it is offline.
    const onA = await onTv("tv-a")
    expect(onA.items[0]?.ratingKey).toBe("102")
    // TV B plays 102, and its next scan plays 103.
    await plays(await onTv("tv-b"))
    const onB = await onTv("tv-b")
    expect(onB.items[0]?.ratingKey).toBe("103")
    await plays(onB)
    // A's report of 102 arrives late; B's next scan still leaves out 103, which B plays.
    await plays(onA)
    await onTv("tv-b")
    expect(
      fixture.provider.buckets.mock.calls.at(-1)?.[0],
    ).toMatchObject({ lastMovieRk: "103" })
  })
  test("the film the TV has on its screen is left out even when its reports never arrive", async () => {
    const first = await card()
    expect(first.items[0]?.ratingKey).toBe("102")
    // No "playing" reaches the server; the TV names the sitting item it shows.
    const second = await createNativePlan(
      "watch",
      { proof: "fixture-profile", deviceId: "tv-a" },
      null,
      true,
      { sessionId: first.id, index: 0 },
    )
    expect(second.items[0]?.ratingKey).toBe("103")
  })
  test("an on-screen item of another TV, a TV with no id, a missing index, or no session names nothing", async () => {
    const first = await card()
    const tvA = {
      proof: "fixture-profile",
      deviceId: "tv-a",
    }
    for (const [caller, onScreen] of [
      [
        { proof: "fixture-profile", deviceId: "tv-b" },
        { sessionId: first.id, index: 0 },
      ],
      [
        "fixture-profile",
        { sessionId: first.id, index: 0 },
      ],
      [tvA, { sessionId: first.id, index: 5 }],
      [tvA, { sessionId: "no-such-session", index: 0 }],
    ] as const) {
      await createNativePlan(
        "watch",
        caller,
        null,
        true,
        onScreen,
      )
      expect(
        fixture.provider.buckets.mock.calls.at(-1)?.[0],
      ).toMatchObject({ lastMovieRk: null })
    }
  })
  test("TVs that send no device id share nothing, so their starts leave nothing out", async () => {
    const noId = () =>
      createNativePlan(
        "watch",
        "fixture-profile",
        null,
        true,
      )
    const first = await noId()
    await plays(first)
    await noId()
    // Nor does an on-screen item when the sitting and the start both lack an id.
    await createNativePlan(
      "watch",
      "fixture-profile",
      null,
      true,
      { sessionId: first.id, index: 0 },
    )
    for (const call of fixture.provider.buckets.mock.calls.slice(
      1,
    ))
      expect(call[0]).toMatchObject({ lastMovieRk: null })
  })
  test("a start the person makes on the TV draws as before", async () => {
    await plays(await card())
    // The Resume card on the same TV's Home starts the queue with POST /api/native/sessions.
    await createNativePlan("watch", {
      proof: "fixture-profile",
      deviceId: "tv-a",
    })
    expect(
      fixture.provider.buckets.mock.calls[1]?.[0],
    ).toMatchObject({ lastMovieRk: null })
  })
  test("a rewatch queue with one film plays it again rather than nothing", async () => {
    // The picker's rule: the excluded film is never drawn, so one film excluded leaves none.
    fixture.provider.buckets.mockImplementation(
      async ({
        lastMovieRk,
      }: {
        lastMovieRk?: string | null
      }) => ({
        play:
          lastMovieRk === "102"
            ? []
            : [{ ratingKey: "102", title: "The signal" }],
        led: [],
        isRewatch: true,
      }),
    )
    await plays(await card())
    expect(
      (await card()).items.map((item) => item.ratingKey),
    ).toEqual(["102"])
  })
  test("a start that fails keeps the film the last sitting that played began with", async () => {
    try {
      await plays(await card())
      // Plex cannot read the second film for a moment, so the second start fails.
      fixture.metadata = { "/library/metadata/103": null }
      await expect(card()).rejects.toThrow()
      fixture.metadata = {}
      const third = await card()
      expect(
        fixture.provider.buckets.mock.calls[2]?.[0],
      ).toMatchObject({ lastMovieRk: "102" })
      expect(third.items[0]?.ratingKey).toBe("103")
    } finally {
      fixture.metadata = {}
    }
  })
})

describe("native TV guide: each queue's sitting in one call", () => {
  const originalQueues = fixture.queues
  const originalRouting = fixture.routing
  const tvA = { proof: "fixture-profile", deviceId: "tv-a" }
  const episode = (ratingKey: string, number: number) => ({
    ratingKey,
    title: `Chapter ${number}`,
    show: "Signal Garden",
    season: 1,
    episode: number,
    type: "episode",
    duration: 1400000,
    lineupEntryKey: "signal-garden",
  })
  /** One Plex queue in the registry and the settings, with the cfg a test gives it. */
  const useQueue = (
    id: string,
    cfg: Record<string, unknown>,
  ) => {
    fixture.queues = [
      ...fixture.queues.filter((queue) => queue.id !== id),
      {
        id,
        provider_kind: "plex",
        enabled: true,
        source: cfg.source,
      },
    ]
    fixture.routing = {
      ...fixture.routing,
      [id]: { account_id: 1, enabled: true, ...cfg },
    }
  }
  const rowOf = async (id: string) => {
    const guide = await nativeGuide([], tvA)
    const queue = defined(
      guide.queues.find((entry) => entry.id === id),
    )
    expect(queue.error).toBeNull()
    return defined(queue.guide)
  }
  beforeEach(() => {
    fixture.queues = originalQueues.filter(
      (queue) => queue.provider_kind !== "plex",
    )
    fixture.routing = {}
    fixture.entries = [
      {
        key: "signal-garden",
        title: "Signal Garden",
        watchHistory: "queue",
      },
    ]
    fixture.ledger = new Map([
      [
        "201",
        { isCompleted: true, positionMs: 0, durationMs: 0 },
      ],
    ])
    fixture.resolveMember.mockReset()
    fixture.seasonalReset.mockClear()
  })
  afterEach(() => {
    fixture.queues = originalQueues
    fixture.routing = originalRouting
    fixture.entries = []
    fixture.ledger = new Map()
    fixture.metadata = {}
    fixture.duringAuthorization = null
    clearLineupSeeds()
  })

  test("a Playback Length 1 movie queue stops after its one movie, with its year and art", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [
        {
          ratingKey: "501",
          title: "Harbor Lights",
          type: "movie",
          lineupEntryKey: "harbor-lights",
        },
      ],
      remaining: 4,
      led: [],
    })
    fixture.metadata["/library/metadata/501"] = {
      ratingKey: "501",
      year: 1999,
      duration: 5400000,
      thumb: "/library/metadata/501/thumb/1",
      art: "/library/metadata/501/art/1",
    }
    const row = await rowOf("films")
    expect(row).toMatchObject({
      kind: "picks",
      isLineupShuffled: false,
      isRestartPending: false,
      sitting: {
        playbackLength: 1,
        unit: "entries",
        count: 1,
        end: "length",
      },
    })
    expect(row.items).toEqual([
      expect.objectContaining({
        ratingKey: "501",
        serverId: "fixture-home-server",
        title: "Harbor Lights",
        type: "movie",
        year: 1999,
        durationMs: 5400000,
        position: 0,
        lineupIndex: 0,
        isNext: true,
        entryKey: "harbor-lights",
        artwork: {
          thumb: "/library/metadata/501/thumb/1",
          parentThumb: null,
          grandparentThumb: null,
          art: "/library/metadata/501/art/1",
        },
      }),
    ])
    // A long lineup is never expanded: only a short one asks whether the queue has more.
    expect(fixture.resolveMember).not.toHaveBeenCalled()
  })

  test("an N-episode queue stops after N episodes", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 3,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [
        episode("202", 2),
        episode("203", 3),
        episode("204", 4),
      ],
      remaining: 1,
      led: [],
    })
    const row = await rowOf("anime")
    expect(row.sitting).toEqual({
      playbackLength: 3,
      unit: "items",
      count: 3,
      end: "length",
    })
    expect(row.isLineupShuffled).toBe(true)
    expect(
      row.items.map((item) => [
        item.show,
        item.season,
        item.episode,
        item.title,
        item.isNext,
      ]),
    ).toEqual([
      ["Signal Garden", 1, 2, "Chapter 2", true],
      ["Signal Garden", 1, 3, "Chapter 3", false],
      ["Signal Garden", 1, 4, "Chapter 4", false],
    ])
  })

  test("a sitting longer than the rest of the queue ends with the queue", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 12,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2), episode("203", 3)],
      remaining: 1,
      unresolved: [],
      led: [],
    })
    // The entry's only other episode is one the queue has already played.
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [
        episode("201", 1),
        episode("202", 2),
        episode("203", 3),
      ],
    })
    expect((await rowOf("anime")).sitting).toEqual({
      playbackLength: 12,
      unit: "items",
      count: 2,
      end: "queue",
    })
  })

  test("a short draw from an entry that holds more says QueuePilot adds more", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 12,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2), episode("203", 3)],
      remaining: 1,
      unresolved: [],
      led: [],
    })
    // One unwatched episode past the draw: a later draw in the sitting plays it.
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [
        episode("201", 1),
        episode("202", 2),
        episode("203", 3),
        episode("204", 4),
      ],
    })
    expect((await rowOf("anime")).sitting.end).toBe("more")
    // Another unfinished entry gave nothing to the draw: more, with no listing read.
    fixture.resolveMember.mockClear()
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2)],
      remaining: 2,
      unresolved: [],
      led: [],
    })
    expect((await rowOf("anime")).sitting.end).toBe("more")
    expect(fixture.resolveMember).not.toHaveBeenCalled()
    // An entry Plex cannot find this read is not something left to play.
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [episode("201", 1), episode("202", 2)],
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2)],
      remaining: 2,
      unresolved: ["missing-entry"],
      led: [],
    })
    expect((await rowOf("anime")).sitting.end).toBe("queue")
  })

  test("an entry whose items another entry already gave is not something left to play", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 12,
    })
    fixture.entries = [
      {
        key: "signal-garden",
        title: "Signal Garden",
        watchHistory: "provider",
      },
      {
        key: "garden-collection",
        title: "Garden Collection",
        watchHistory: "provider",
      },
    ]
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2)],
      remaining: 2,
      unresolved: [],
      shadowed: ["garden-collection"],
      led: [],
    })
    const listing = (
      ...items: ReturnType<typeof episode>[]
    ) => ({ type: "show", title: "Signal Garden", items })
    fixture.resolveMember.mockResolvedValue(
      listing(episode("202", 2)),
    )
    expect((await rowOf("anime")).sitting.end).toBe("queue")
    // The Collection holds one more item: a later draw in the sitting plays it.
    fixture.resolveMember.mockImplementation(
      async (...args: unknown[]) =>
        (args[1] as { key?: string }).key ===
        "garden-collection"
          ? listing(episode("202", 2), episode("204", 4))
          : listing(episode("202", 2)),
    )
    expect((await rowOf("anime")).sitting.end).toBe("more")
  })

  test("a queue-owned entry still owes an item another entry plays, so it holds a restart back", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 12,
      restart_when_exhausted: true,
    })
    const owned = {
      key: "signal-garden",
      title: "Signal Garden",
      watchHistory: "queue",
    }
    fixture.entries = [
      owned,
      { ...owned, key: "garden-collection" },
    ]
    // 201 is watched in the ledger, so a new round would bring it back.
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [episode("201", 1), episode("202", 2)],
    })
    const draw = {
      play: [episode("202", 2)],
      unresolved: [],
      led: [],
    }
    fixture.provider.buckets.mockResolvedValue({
      ...draw,
      remaining: 2,
      shadowed: ["garden-collection"],
    })
    expect((await rowOf("anime")).sitting.end).toBe("queue")
    // Partly covered: the Collection gives its own 204, and still owes 202.
    fixture.provider.buckets.mockResolvedValue({
      ...draw,
      play: [
        episode("202", 2),
        {
          ...episode("204", 4),
          lineupEntryKey: "garden-collection",
        },
      ],
      remaining: 2,
      shadowed: [],
    })
    fixture.resolveMember.mockImplementation(
      async (...args: unknown[]) => ({
        type: "show",
        title: "Signal Garden",
        items:
          (args[1] as { key?: string }).key ===
          "garden-collection"
            ? [
                episode("201", 1),
                episode("202", 2),
                episode("204", 4),
              ]
            : [episode("201", 1), episode("202", 2)],
      }),
    )
    expect((await rowOf("anime")).sitting.end).toBe("queue")
    // Nothing else owes the item: the round restarts.
    fixture.provider.buckets.mockResolvedValue({
      ...draw,
      remaining: 1,
      shadowed: [],
    })
    expect((await rowOf("anime")).sitting.end).toBe("more")
  })

  test("a queue that counts its own profile's plays owes no shared item, so it restarts", async () => {
    const endWith = async (
      profiles: string[],
      collection: Record<string, unknown> = {},
      played: Record<string, unknown> = {},
    ) => {
      useQueue("anime", {
        source: "queue",
        add_as: "random",
        length: 12,
        restart_when_exhausted: true,
        watch_history_profiles: profiles,
      })
      fixture.entries = [
        {
          key: "signal-garden",
          title: "Signal Garden",
          ratingKey: "200",
          watchHistory: "queue",
        },
        {
          key: "garden-collection",
          title: "Garden Collection",
          collection: "Garden Collection",
          watchHistory: "queue",
          ...collection,
        },
      ]
      fixture.resolveMember.mockResolvedValue({
        type: "show",
        title: "Signal Garden",
        items: [episode("201", 1), episode("202", 2)],
      })
      fixture.provider.buckets.mockResolvedValue({
        play: [{ ...episode("202", 2), ...played }],
        remaining: 2,
        unresolved: [],
        shadowed: ["garden-collection"],
        led: [],
      })
      return (await rowOf("anime")).sitting.end
    }
    expect(await endWith(["ada"])).toBe("more")
    // Somebody else's plays say nothing about this sitting.
    expect(await endWith(["Grace"])).toBe("queue")
    // An entry the count cannot reach still owes the item.
    expect(
      await endWith(["ada"], { collection: undefined }),
    ).toBe("queue")
    // Plex records no finished play for an item that stops at a section end.
    expect(
      await endWith(["ada"], {}, { sectionEndMs: 60_000 }),
    ).toBe("queue")
  })

  test("an infinite queue keeps playing until the viewer stops", async () => {
    useQueue("shorts", {
      source: "rotation",
      length: "infinite",
    })
    const twelve = Array.from(
      { length: 12 },
      (_, index) => ({
        ratingKey: String(601 + index),
        title: `Short ${index + 1}`,
        type: "movie",
      }),
    )
    fixture.provider.buckets.mockResolvedValue({
      play: twelve,
      led: [],
    })
    const row = await rowOf("shorts")
    expect(row).toMatchObject({
      kind: "rules",
      isLineupShuffled: true,
      sitting: {
        playbackLength: null,
        unit: "items",
        count: 12,
        end: "infinite",
      },
    })
    expect(
      row.items.every((item) => item.entryKey === null),
    ).toBe(true)
    // The legacy `refill: true` spelling is infinite too.
    useQueue("shorts", { source: "rotation", refill: true })
    expect((await rowOf("shorts")).sitting.end).toBe(
      "infinite",
    )
  })

  test("a Rules pool that draws fewer than its length has nothing more", async () => {
    useQueue("rewatch", {
      source: "rotation",
      behavior: "rewatch",
      length: 3,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [{ ratingKey: "701", title: "Lantern Bay" }],
      isRewatch: true,
    })
    expect((await rowOf("rewatch")).sitting).toEqual({
      playbackLength: 3,
      unit: "items",
      count: 1,
      end: "queue",
    })
    expect(fixture.resolveMember).not.toHaveBeenCalled()
  })

  test("a Rules draw that fills its window, or that max_items cuts, has more to play", async () => {
    const draw = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ratingKey: String(801 + index),
        title: `Short ${index + 1}`,
        type: "movie",
      }))
    // A Custom length above the window: the provider draws one window, a start tops up.
    useQueue("pool", { source: "rotation", length: 30 })
    fixture.provider.buckets.mockResolvedValue({
      play: draw(12),
    })
    expect((await rowOf("pool")).sitting).toEqual({
      playbackLength: 30,
      unit: "items",
      count: 12,
      end: "more",
    })
    const plan = await createNativePlan("pool", tvA)
    expect(plan.refill).toBe(true)
    // The same length with a pool that ran out before the window filled.
    fixture.provider.buckets.mockResolvedValue({
      play: draw(5),
    })
    expect((await rowOf("pool")).sitting.end).toBe("queue")
    // max_items cuts a full draw: the session hands the rest over in later windows.
    useQueue("pool", {
      source: "rotation",
      length: 12,
      max_items: 4,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: draw(12),
    })
    expect((await rowOf("pool")).sitting).toMatchObject({
      count: 4,
      end: "more",
    })
  })

  test("an ordered queue whose last entry fills the length says the queue ends", async () => {
    useQueue("ordered", {
      source: "queue",
      add_as: "priority",
      length: 3,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [
        episode("202", 2),
        episode("203", 3),
        episode("204", 4),
      ],
      remaining: 1,
      unresolved: [],
      led: [],
    })
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [
        episode("201", 1),
        episode("202", 2),
        episode("203", 3),
        episode("204", 4),
      ],
    })
    // One entry, three episodes: the start stops, and nothing is left after it.
    expect((await rowOf("ordered")).sitting).toEqual({
      playbackLength: 3,
      unit: "entries",
      count: 3,
      end: "queue",
    })
    // The same entry with an episode after the draw: the length stops it, not the queue.
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [
        episode("202", 2),
        episode("203", 3),
        episode("204", 4),
        episode("205", 5),
      ],
    })
    expect((await rowOf("ordered")).sitting.end).toBe(
      "length",
    )
  })

  test("a queue that restarts when it runs out keeps playing into a new round", async () => {
    useQueue("ordered", {
      source: "queue",
      add_as: "priority",
      length: 3,
      restart_when_exhausted: true,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2)],
      remaining: 1,
      unresolved: [],
      led: [],
    })
    // Episode 201 is watched in the queue's ledger; the restart clears it, so it plays again.
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [episode("201", 1), episode("202", 2)],
    })
    expect((await rowOf("ordered")).sitting).toMatchObject({
      count: 1,
      end: "more",
    })
    // A Plex-history entry stays watched in Plex after a restart, so the queue ends.
    fixture.entries = [
      {
        key: "signal-garden",
        title: "Signal Garden",
        watchHistory: "provider",
      },
    ]
    fixture.resolveMember.mockResolvedValue({
      type: "show",
      title: "Signal Garden",
      items: [episode("202", 2)],
    })
    expect((await rowOf("ordered")).sitting.end).toBe(
      "queue",
    )
    // Another finished queue-owned entry comes back too.
    fixture.entries = [
      {
        key: "signal-garden",
        title: "Signal Garden",
        watchHistory: "provider",
      },
      {
        key: "harbor-lights",
        title: "Harbor Lights",
        watchHistory: "queue",
      },
    ]
    expect((await rowOf("ordered")).sitting.end).toBe(
      "more",
    )
    // An entry Plex cannot find is not done, so the queue does not restart.
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2)],
      remaining: 2,
      unresolved: ["Gone Film"],
      led: [],
    })
    expect((await rowOf("ordered")).sitting.end).toBe(
      "queue",
    )
    fixture.provider.buckets.mockResolvedValue({
      play: [episode("202", 2)],
      remaining: 1,
      unresolved: [],
      led: [],
    })
    // Without the restart, a finished queue-owned entry stays finished.
    useQueue("ordered", {
      source: "queue",
      add_as: "priority",
      length: 3,
    })
    expect((await rowOf("ordered")).sitting.end).toBe(
      "queue",
    )
  })

  test("a queue-owned item shows the queue's own resume point, as a start resumes it", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 2,
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [
        {
          ...episode("202", 2),
          viewOffset: 0,
          queueEntryKey: "signal-garden",
          queueOwnHistory: true,
          queueResumeOffset: 600000,
        },
        { ...episode("203", 3), viewOffset: 9000 },
      ],
      led: [],
    })
    const [owned, plexItem] = (await rowOf("anime")).items
    expect(owned).toMatchObject({
      state: "in_progress",
      offsetMs: 600000,
      canMarkWatched: true,
    })
    // A Plex-history item keeps Plex's own offset and no watched mark.
    expect(plexItem).toMatchObject({
      offsetMs: 9000,
      canMarkWatched: false,
    })
  })

  test("an empty queue that restarts says its next start begins a new round", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
      restart_when_exhausted: true,
    })
    fixture.listSet.mockResolvedValue([
      { key: "harbor-lights", done: true },
    ])
    fixture.provider.buckets.mockResolvedValue({
      play: [],
      led: [],
    })
    const row = await rowOf("films")
    expect(row.isRestartPending).toBe(true)
    expect(row.sitting).toMatchObject({
      count: 0,
      end: "queue",
    })
    expect(row.items).toEqual([])
    fixture.listSet.mockResolvedValue([])
  })

  test("lists the same queues as the catalog for the same people, and runs a due seasonal reset first", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    useQueue("shorts", {
      source: "rotation",
      length: "infinite",
    })
    fixture.members.set("films", [
      { kind: "person", id: "ada", role: "required" },
    ])
    fixture.members.set("shorts", [
      { kind: "person", id: "grace", role: "required" },
    ])
    for (const people of [[], ["ada"], ["grace"]]) {
      const guide = await nativeGuide(people, tvA)
      const catalog = await nativeQueues(people)
      expect(guide.queues.map((queue) => queue.id)).toEqual(
        catalog.queues.map((queue) => queue.id),
      )
      expect(guide.people).toEqual(catalog.people)
      expect(guide.timeZone).toBe(catalog.timeZone)
    }
    fixture.seasonalReset.mockClear()
    await nativeGuide(["ada"], tvA)
    expect(
      fixture.seasonalReset.mock.calls.map(
        (call) => call[0],
      ),
    ).toEqual(["films"])
  })

  test("a plain start on the TV plays the lineup its guide row showed", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 2,
    })
    const draws: number[] = []
    fixture.provider.buckets.mockImplementation(
      async () => {
        const draw = drawRandom()
        draws.push(draw)
        return {
          play:
            draw < 0.5
              ? [episode("202", 2), episode("203", 3)]
              : [episode("203", 3), episode("202", 2)],
          led: [],
        }
      },
    )
    const shown = (await rowOf("anime")).items.map(
      (item) => item.ratingKey,
    )
    const plan = await createNativePlan("anime", tvA)
    expect(draws[1]).toBe(draws[0])
    expect(
      plan.items.map((item) => item.ratingKey),
    ).toEqual(shown)
  })

  test("one queue that cannot be read keeps the other rows", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    useQueue("gated", {
      source: "queue",
      requires_profile: "Nobody Here",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [{ ratingKey: "501", title: "Harbor Lights" }],
      led: [],
    })
    const guide = await nativeGuide([], tvA)
    const gated = defined(
      guide.queues.find((queue) => queue.id === "gated"),
    )
    expect(gated.guide).toBeNull()
    expect(gated.error).toMatch(/not in this Plex Home/)
    expect(
      guide.queues.find((queue) => queue.id === "films")
        ?.guide?.sitting.end,
    ).toBe("length")
  })

  test("the route answers a household device and refuses anybody else", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [{ ratingKey: "501", title: "Harbor Lights" }],
      led: [],
    })
    const app = nativeTvRoutes()
    const ok = await app.request("/native/guide?people=", {
      headers: {
        "X-Plex-Profile-Token": "fixture-profile",
        "X-QueuePilot-Device": "tv-a",
      },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toBe("no-store")
    const body = (await ok.json()) as {
      queues: { id: string; guide: { items: unknown[] } }[]
    }
    expect(body.queues.map((queue) => queue.id)).toEqual([
      "films",
    ])
    const refused = await app.request("/native/guide", {
      headers: {
        "X-Plex-Profile-Token": "fixture-stranger",
      },
    })
    expect(refused.status).toBe(403)
    const unsigned = await app.request("/native/guide")
    expect(unsigned.status).toBe(403)
  })

  test("one queue's row alone is the row the whole guide gives it", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [
        {
          ratingKey: "501",
          title: "Harbor Lights",
          type: "movie",
          lineupEntryKey: "harbor-lights",
        },
      ],
      remaining: 4,
      led: [],
    })
    fixture.metadata["/library/metadata/501"] = {
      ratingKey: "501",
      year: 1999,
      duration: 5400000,
    }
    const whole = defined(
      (await nativeGuide([], tvA)).queues.find(
        (queue) => queue.id === "films",
      ),
    )
    const alone = await nativeGuideRow("films", tvA)
    expect(alone).toEqual({
      id: "films",
      guide: whole.guide,
      error: null,
    })
    expect(alone.guide?.items[0]).toMatchObject({
      ratingKey: "501",
      year: 1999,
    })
  })

  test("a plain start on the TV plays the lineup its own row showed", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 2,
    })
    const draws: number[] = []
    fixture.provider.buckets.mockImplementation(
      async () => {
        const draw = drawRandom()
        draws.push(draw)
        return {
          play:
            draw < 0.5
              ? [episode("202", 2), episode("203", 3)]
              : [episode("203", 3), episode("202", 2)],
          led: [],
        }
      },
    )
    const shown = defined(
      (await nativeGuideRow("anime", tvA)).guide,
    ).items.map((item) => item.ratingKey)
    // Opening the queue's page draws the row's lineup, not a new one.
    await nativeFullQueue("anime", tvA)
    expect(draws[1]).toBe(draws[0])
    const plan = await createNativePlan("anime", tvA)
    expect(draws[2]).toBe(draws[0])
    expect(
      plan.items.map((item) => item.ratingKey),
    ).toEqual(shown)
  })

  test("a row read before and after another row draws the same lineup", async () => {
    useQueue("anime", {
      source: "queue",
      add_as: "random",
      length: 2,
    })
    const draws: number[] = []
    fixture.provider.buckets.mockImplementation(
      async () => {
        const draw = drawRandom()
        draws.push(draw)
        return {
          play:
            draw < 0.5
              ? [episode("202", 2), episode("203", 3)]
              : [episode("203", 3), episode("202", 2)],
          led: [],
        }
      },
    )
    // The older request is still authorizing when the newer one arrives and finishes.
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let isHeld = false
    fixture.duringAuthorization = () => {
      if (isHeld) return
      isHeld = true
      return held
    }
    const older = nativeGuideRow("anime", tvA)
    await vi.waitFor(() => expect(isHeld).toBe(true))
    const newer = await nativeGuideRow("anime", tvA)
    release()
    await older
    fixture.duringAuthorization = null
    // Both rows drew under the queue's one seed, whichever finished first.
    expect(draws).toHaveLength(2)
    expect(draws[1]).toBe(draws[0])
    await createNativePlan("anime", tvA)
    expect(draws.at(-1)).toBe(draws[0])
    expect(newer.error).toBeNull()
  })

  test("a row that cannot be read gives its reason, as the whole guide does", async () => {
    useQueue("gated", {
      source: "queue",
      requires_profile: "Nobody Here",
    })
    const row = await nativeGuideRow("gated", tvA)
    expect(row).toEqual({
      id: "gated",
      guide: null,
      error: expect.stringMatching(/not in this Plex Home/),
    })
    expect(
      await nativeGuideRow("no-such-queue", tvA),
    ).toEqual({
      id: "no-such-queue",
      guide: null,
      error: "This queue is unavailable",
    })
  })

  test("a guide row reads Plex through a snapshot, and a start does not", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [{ ratingKey: "501", title: "Harbor Lights" }],
      led: [],
    })
    fixture.snapshots = []
    await nativeGuideRow("films", tvA)
    expect(fixture.snapshots.length).toBeGreaterThan(0)
    fixture.snapshots = []
    await nativeGuide([], tvA)
    expect(fixture.snapshots.length).toBeGreaterThan(0)
    fixture.snapshots = []
    await createNativePlan("films", tvA)
    expect(fixture.snapshots).toEqual([])
  })

  test("the row route answers a household device and refuses anybody else", async () => {
    useQueue("films", {
      source: "queue",
      add_as: "priority",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [{ ratingKey: "501", title: "Harbor Lights" }],
      led: [],
    })
    const app = nativeTvRoutes()
    const ok = await app.request("/native/guide/films", {
      headers: {
        "X-Plex-Profile-Token": "fixture-profile",
        "X-QueuePilot-Device": "tv-a",
      },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Cache-Control")).toBe("no-store")
    const body = (await ok.json()) as {
      id: string
      guide: { items: { ratingKey: string }[] } | null
      error: string | null
    }
    expect(body.id).toBe("films")
    expect(body.error).toBeNull()
    expect(
      body.guide?.items.map((item) => item.ratingKey),
    ).toEqual(["501"])
    const refused = await app.request(
      "/native/guide/films",
      {
        headers: {
          "X-Plex-Profile-Token": "fixture-stranger",
        },
      },
    )
    expect(refused.status).toBe(403)
    const unsigned = await app.request(
      "/native/guide/films",
    )
    expect(unsigned.status).toBe(403)
  })

  test("native TV records a pending lead only for each Priority entry that starts playing", async () => {
    useQueue("watch", {
      source: "queue",
      add_as: "random",
    })
    fixture.handoffLeads.mockClear()
    fixture.recordLead.mockClear()
    fixture.provider.buckets.mockResolvedValueOnce({
      play: [
        {
          ratingKey: "501",
          title: "Harbor Watch Ep 1",
          queueEntryKey: "rk:100",
        },
        {
          ratingKey: "502",
          title: "Pine Ridge Ep 1",
          queueEntryKey: "rk:200",
        },
      ],
      led: ["rk:100", "rk:200"],
      ledItems: {
        "rk:100": ["501"],
        "rk:200": ["502"],
      },
    })
    const plan = await createNativePlan("watch", tvA)
    expect(plan.led).toEqual(["rk:100", "rk:200"])
    expect(plan.ledItems).toEqual({
      "rk:100": ["501"],
      "rk:200": ["502"],
    })
    expect(fixture.handoffLeads).not.toHaveBeenCalled()
    expect(fixture.recordLead).not.toHaveBeenCalled()

    // Starting item 0 records a pending lead for rk:100 only, never rk:200, and never calls recordLead directly.
    await nativeEvent(plan.id, plan.sessionKey, {
      id: "lead-play-1",
      sequence: 1,
      index: 0,
      state: "playing",
      positionMs: 1_000,
      durationMs: 1_300_000,
    })
    expect(fixture.recordLead).not.toHaveBeenCalled()
    expect(fixture.handoffLeads).toHaveBeenCalledTimes(1)
    expect(fixture.handoffLeads).toHaveBeenCalledWith(
      "watch",
      ["rk:100"],
      { "rk:100": ["501"], "rk:200": ["502"] },
      expect.any(Date),
    )

    // Stopping at 11 s or resuming item 0 again does not duplicate the pending lead or touch rk:200.
    await nativeEvent(plan.id, plan.sessionKey, {
      id: "lead-play-1b",
      sequence: 2,
      index: 0,
      state: "playing",
      positionMs: 11_000,
      durationMs: 1_300_000,
    })
    await nativeEvent(plan.id, plan.sessionKey, {
      id: "lead-stop-1",
      sequence: 3,
      index: 0,
      state: "stopped",
      positionMs: 11_000,
      durationMs: 1_300_000,
    })
    expect(fixture.handoffLeads).toHaveBeenCalledTimes(1)
    expect(fixture.recordLead).not.toHaveBeenCalled()

    // When playback later reaches item 1 (rk:200), rk:200 gets its own pending lead.
    await nativeEvent(plan.id, plan.sessionKey, {
      id: "lead-end-1",
      sequence: 4,
      index: 0,
      state: "ended",
      positionMs: 1_300_000,
      durationMs: 1_300_000,
    })
    await nativeEvent(plan.id, plan.sessionKey, {
      id: "lead-play-2",
      sequence: 5,
      index: 1,
      state: "playing",
      positionMs: 1_000,
      durationMs: 1_300_000,
    })
    expect(fixture.handoffLeads).toHaveBeenCalledTimes(2)
    expect(fixture.handoffLeads).toHaveBeenLastCalledWith(
      "watch",
      ["rk:200"],
      { "rk:100": ["501"], "rk:200": ["502"] },
      expect.any(Date),
    )
    expect(fixture.recordLead).not.toHaveBeenCalled()
  })

  test("tells Plex each TV is one client, sitting after sitting", async () => {
    useQueue("watch", { source: "queue", add_as: "random" })
    const clientOf = async (
      device: Parameters<typeof createNativePlan>[1],
    ) => {
      fixture.timeline.mockClear()
      const plan = await createNativePlan("watch", device)
      await nativeEvent(plan.id, plan.sessionKey, event())
      return {
        plan,
        client: new URL(
          String(fixture.timeline.mock.calls[0]?.[0]),
        ).searchParams.get("X-Plex-Client-Identifier"),
      }
    }
    expect((await clientOf(tvA)).client).toBe("tv-a")
    expect((await clientOf(tvA)).client).toBe("tv-a")
    expect(
      (await clientOf({ ...tvA, deviceId: "tv-b" })).client,
    ).toBe("tv-b")
    // An app that sends no identifier keeps one for the sitting.
    const unnamed = await clientOf("fixture-profile")
    expect(unnamed.client).toBe(
      `queuepilot-native-${unnamed.plan.id}`,
    )
  })

  test("clamps Plex /:/timeline time to duration when ExoPlayer ends slightly past container duration", async () => {
    useQueue("watch", {
      source: "queue",
      add_as: "random",
    })
    fixture.provider.buckets.mockResolvedValue({
      play: [
        {
          ratingKey: "501",
          title: "Harbor Watch Ep 1",
          duration: 1_312_077,
        },
        {
          ratingKey: "502",
          title: "Pine Ridge Ep 1",
          duration: 1_370_002,
        },
      ],
      led: [],
    })
    const plan = await createNativePlan("watch", tvA)
    const ended = await nativeEvent(
      plan.id,
      plan.sessionKey,
      {
        id: "clamp-end-1",
        sequence: 1,
        index: 0,
        state: "ended",
        positionMs: 1_312_082,
        durationMs: 1_312_077,
      },
    )
    expect(ended.cursor).toBe(1)
    const firstUrl = new URL(
      String(fixture.timeline.mock.calls[0]?.[0]),
    )
    expect(firstUrl.searchParams.get("state")).toBe(
      "stopped",
    )
    expect(firstUrl.searchParams.get("time")).toBe(
      "1312077",
    )
    expect(firstUrl.searchParams.get("duration")).toBe(
      "1312077",
    )

    // When event.durationMs is 0, fall back to item.duration and clamp time to it as well.
    await nativeEvent(plan.id, plan.sessionKey, {
      id: "clamp-play-2",
      sequence: 2,
      index: 1,
      state: "playing",
      positionMs: 1_370_050,
      durationMs: 0,
    })
    const secondUrl = new URL(
      String(fixture.timeline.mock.calls[1]?.[0]),
    )
    expect(secondUrl.searchParams.get("time")).toBe(
      "1370002",
    )
    expect(secondUrl.searchParams.get("duration")).toBe(
      "1370002",
    )
  })
})
