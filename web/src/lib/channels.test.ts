import {
  afterEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"

import {
  channelAccountLabel,
  fetchRatings,
  fetchScopedRatings,
  librariesToSave,
  libSelection,
  toggleLibrary,
} from "./channels"
import type { Binding, Library, RegistrySet } from "./types"

afterEach(() => {
  vi.restoreAllMocks()
})

/** The cast is the landing fixture's — anonymized, never captured from the house. */
const binding = (
  plexUser: string | null,
  userUuid: string | null = null,
): Binding => ({
  account_id: null,
  allowed_ratings: [],
  movie_ratings: [],
  plex_user: plexUser,
  user_uuid: userUuid,
})

const channel = (
  patch: Partial<RegistrySet>,
): RegistrySet =>
  ({
    id: "shows",
    kind: "rules",
    label: "Shows",
    sections: [5],
    source: "rotation",
    ...patch,
  }) as RegistrySet

describe("a rules row says which account it plays as", () => {
  test("names the one account the pool is bound to", () => {
    expect(
      channelAccountLabel(
        channel({
          has_explicit_profiles: true,
          profiles: [binding("Younger Kids")],
        }),
      ),
    ).toBe("Younger Kids")
  })

  test("names every binding a hand-edit left behind", () => {
    expect(
      channelAccountLabel(
        channel({
          has_explicit_profiles: true,
          profiles: [
            binding("Younger Kids"),
            binding("Older Kids"),
          ],
        }),
      ),
    ).toBe("Younger Kids, Older Kids")
  })

  test("counts past three, so the chip cannot push the row into a wrap", () => {
    expect(
      channelAccountLabel(
        channel({
          has_explicit_profiles: true,
          profiles: [
            binding("Ada"),
            binding("Grace"),
            binding("Linus"),
            binding("Bob"),
            binding("Carol"),
          ],
        }),
      ),
    ).toBe("Ada, Grace, Linus +2")
  })

  /**
   * THE ONE THAT MATTERS, and the reason the gate is the LABEL rather than
   * `has_explicit_profiles`. The failure being avoided is a row that says itself twice —
   * which happens when a pool is NAMED after the account it plays as, and is true of two
   * sets in the live file.
   */
  test("says nothing when the account is already the row's own name", () => {
    expect(
      channelAccountLabel(
        channel({
          has_explicit_profiles: true,
          label: "Younger Kids",
          profiles: [binding("younger kids")],
        }),
      ),
    ).toBeNull()
  })

  /**
   * The half the old gate got wrong. A legacy flat set (`plex_user:` at the top level, no
   * `profiles:`) has ONE synthesized binding, and the server fills it with the real account —
   * measured on `/api/sets`: `younger | Shows & Shorts | explicit: false | ["Younger Kids"]`.
   * Refusing it on the flag dropped the account from every legacy pool, which is most of them.
   */
  test("names the account of a LEGACY flat set, whose binding is synthesized", () => {
    expect(
      channelAccountLabel(
        channel({
          has_explicit_profiles: false,
          label: "Shows & Shorts",
          profiles: [binding("Younger Kids")],
        }),
      ),
    ).toBe("Younger Kids")
  })

  test("says nothing rather than an empty chip", () => {
    expect(
      channelAccountLabel(
        channel({
          has_explicit_profiles: true,
          profiles: [binding(null), binding("  ")],
        }),
      ),
    ).toBeNull()
    expect(
      channelAccountLabel(
        channel({ has_explicit_profiles: true }),
      ),
    ).toBeNull()
    expect(
      channelAccountLabel(channel({ profiles: [] })),
    ).toBeNull()
    expect(channelAccountLabel(null)).toBeNull()
  })
})

describe("a rules profile gets its complete ratings vocabulary", () => {
  test("does not limit an explicit profile to the queue's libraries", async () => {
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({
        ok: true,
        json: async () => ({ ratings: ["G", "TV-Y7"] }),
      } as Response)

    const ratings = await fetchRatings(
      channel({
        id: "profile-wide-ratings",
        has_explicit_profiles: true,
        item_sections: [1],
        profiles: [binding("Example Kids", "profile-uuid")],
      }),
      undefined,
    )

    expect(ratings).toEqual(["G", "TV-Y7"])
    expect(request.mock.calls[0]?.[0]).toBe(
      "/api/ratings?uuid=profile-uuid",
    )
    expect(request.mock.calls[0]?.[0]).not.toContain(
      "sections=",
    )
  })

  test("uses the same complete profile view after a profile is picked", async () => {
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({
        ok: true,
        json: async () => ({ ratings: ["PG", "TV-Y7"] }),
      } as Response)

    await fetchScopedRatings("profile-uuid-picked")

    expect(request.mock.calls[0]?.[0]).toBe(
      "/api/ratings?uuid=profile-uuid-picked",
    )
  })
})

describe("librariesToSave", () => {
  const libraries: Pick<Library, "id" | "type">[] = [
    { id: 1, type: "movie" },
    { id: 11, type: "show" },
    { id: 14, type: "movie" },
  ]
  const queue = (
    behavior: string,
    sections: number[],
    itemSections: number[],
  ) =>
    ({
      behavior,
      item_sections: itemSections,
      sections,
    }) as unknown as RegistrySet

  test("a movies queue saves each library in one field, whichever field it was in", () => {
    const saved = queue("rewatch", [1], [11, 14])

    expect(
      librariesToSave(
        libSelection(saved),
        libraries,
        saved,
      ),
    ).toEqual({ item_sections: [1, 14], sections: [11] })
  })

  test("a library that was unchecked is in neither field, also after Plex stopped answering", () => {
    const saved = queue("rewatch", [1], [])
    const checked = toggleLibrary(
      toggleLibrary(libSelection(saved), "item", 14, true),
      "item",
      1,
      false,
    )

    for (const listed of [libraries, []])
      expect(
        librariesToSave(checked, listed, saved),
      ).toEqual({ item_sections: [14], sections: [] })
  })

  test("a new queue keeps what was checked when Plex stops answering", () => {
    expect(
      librariesToSave({ item: [1], show: [11] }, [], null),
    ).toEqual({ item_sections: [1], sections: [11] })
  })

  test("a library that is not listed is kept when the queue has moved it meanwhile", () => {
    const saved = queue("progress", [], [99])

    expect(
      librariesToSave(
        { item: [], show: [99] },
        libraries,
        saved,
      ),
    ).toEqual({ item_sections: [], sections: [99] })
  })

  test("a box that is checked moves its library to the box's own field", () => {
    const cases = [
      ["item", 1, queue("progress", [1], [])],
      ["show", 11, queue("progress", [], [11])],
    ] as const

    for (const [group, id, saved] of cases)
      for (const listed of [libraries, []])
        expect(
          librariesToSave(
            toggleLibrary(
              libSelection(saved),
              group,
              id,
              true,
            ),
            listed,
            saved,
          ),
        ).toEqual({
          item_sections: group === "item" ? [id] : [],
          sections: group === "show" ? [id] : [],
        })
  })

  test("a box that is unchecked and checked again saves its library once", () => {
    const saved = queue("rewatch", [1], [])
    const checked = toggleLibrary(
      toggleLibrary(libSelection(saved), "item", 1, false),
      "item",
      1,
      true,
    )

    for (const listed of [libraries, []])
      expect(
        librariesToSave(checked, listed, saved),
      ).toEqual({ item_sections: [1], sections: [] })
  })

  test("while Plex does not answer, every library stays where it was", () => {
    const saved = queue("rewatch", [11, 99], [1])

    expect(
      librariesToSave(libSelection(saved), [], saved),
    ).toEqual({ item_sections: [1], sections: [11, 99] })
  })

  test("a movie library in the shows field has no checked box, so it is not saved", () => {
    const saved = queue("progress", [1, 11], [])

    expect(
      librariesToSave(
        libSelection(saved),
        libraries,
        saved,
      ),
    ).toEqual({ item_sections: [], sections: [11] })
  })
})
