import { describe, expect, test } from "vitest"
import { parseUiNodes } from "./adbLegacy.js"
import { defined } from "./defined.js"
import {
  createModernPlexControl,
  isModernPlexActivity,
  isModernPlexOnboarding,
  modernSelectedProfile,
  PLEX_SETUP_REQUIRED,
} from "./plexControlModern.js"

const ACTIVITY =
  "com.plexapp.android/tv.plex.app.MainActivity"
type Node = Record<string, string>
const node = (
  id: string,
  isFocused = false,
  name = "",
): Node => ({
  "resource-id": id,
  focused: String(isFocused),
  "content-desc": name,
})
const picker = (
  names: string[],
  selected: number,
): Node[] =>
  names.map((name, index) =>
    node(
      `switch-user-item-${index}`,
      index === selected,
      name,
    ),
  )
const home = (): Node[] => [
  node("screen-home"),
  node("primary-navigation-home", true),
]

function harness(
  initial: Node[],
  onPress: (key: string, nodes: Node[]) => Node[] = (
    _key,
    nodes,
  ) => nodes,
  maxPresses = 4,
) {
  let nodes = initial
  let activity: string | null = ACTIVITY
  let isCancelled = false
  let isPlayerActive = false
  let offset = 1
  const keys: string[] = []
  const batches: { key: string; count: number }[] = []
  let dumps = 0
  let beforeDump: (() => void) | undefined
  const control = createModernPlexControl(
    {
      foreground: () => activity,
      dump: () => {
        dumps += 1
        beforeDump?.()
        return JSON.stringify(nodes)
      },
      parse: (xml) => JSON.parse(xml || "[]") as Node[],
      press: async (key, count = 1) => {
        batches.push({ key, count })
        for (
          let iteration = 0;
          iteration < count;
          iteration += 1
        ) {
          keys.push(key)
          nodes = onPress(key, nodes)
        }
        return true
      },
      sameProfile: async (current, target) =>
        current.toLowerCase() === target.toLowerCase() ||
        (current === "Bob Smith" && target === "bob"),
      offset: async () => offset,
      playerActive: () => isPlayerActive,
      sleep: async () => {},
    },
    { maxPresses, waitSeconds: 0.03 },
  )
  return {
    control,
    keys,
    batches,
    dumpCount: () => dumps,
    cancel: { isSet: () => isCancelled },
    setOffset: (next: number) => {
      offset = next
    },
    setNodes: (next: Node[]) => {
      nodes = next
    },
    setActivity: (next: string | null) => {
      activity = next
    },
    cancelNow: () => {
      isCancelled = true
    },
    setPlayerActive: (isActive: boolean) => {
      isPlayerActive = isActive
    },
    beforeDump: (hook: () => void) => {
      beforeDump = hook
    },
  }
}

describe("modern Plex control adapter", () => {
  test("detects the new Plex component without matching a launcher or old Plex", () => {
    expect(isModernPlexActivity(ACTIVITY)).toBe(true)
    expect(
      isModernPlexActivity(
        "com.google.android.tvlauncher/.MainActivity",
      ),
    ).toBe(false)
    expect(
      isModernPlexActivity(
        "com.plexapp.android/.HomeActivityTV",
      ),
    ).toBe(false)
    expect(isModernPlexActivity(null)).toBe(false)
  })

  test("reads focused profile tiles, decodes XML, and ignores unrelated focus/selection", () => {
    const xml =
      '<hierarchy><node resource-id="switch-user-item-1" focused="true" selected="false" content-desc="Bob &amp; Alice"/><node resource-id="primary-navigation-account" focused="true" content-desc="Carol"/><node resource-id="switch-user-item-2" selected="true" focused="false" content-desc="Dave"/></hierarchy>'
    expect(modernSelectedProfile(parseUiNodes(xml))).toBe(
      "Bob & Alice",
    )
    expect(
      modernSelectedProfile(picker(["Bob", "Alice"], -1)),
    ).toBe(null)
    expect(
      modernSelectedProfile([
        node("switch-user-item-0", true, "Bob"),
        node("switch-user-item-1", true, "Alice"),
      ]),
    ).toBe(null)
  })

  test("opens the account submenu and profile picker by focused controls", async () => {
    const testHarness = harness(home(), (key, nodes) => {
      const focus = nodes.find(
        (node) => node.focused === "true",
      )?.["resource-id"]
      if (
        focus === "primary-navigation-home" &&
        key === "KEYCODE_DPAD_UP"
      )
        return [
          node("screen-home"),
          node("primary-navigation-account", true),
        ]
      if (
        focus === "primary-navigation-account" &&
        key === "KEYCODE_DPAD_RIGHT"
      )
        return [
          node(
            "secondary-navigation-account-switch-user",
            true,
          ),
        ]
      if (key === "KEYCODE_DPAD_CENTER")
        return picker(["Bob", "Alice"], 0)
      throw new Error(`unexpected press ${key}`)
    })
    expect(
      await testHarness.control.summonPicker(),
    ).toEqual(["Bob", true])
    expect(testHarness.keys).toEqual([
      "KEYCODE_DPAD_UP",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ])
  })

  test("checks onboarding and picker together with one screen dump", async () => {
    const testHarness = harness(picker(["Bob", "Alice"], 0))
    expect(
      await testHarness.control.profileScreen(),
    ).toEqual({
      onboarding: false,
      picker: true,
    })
    expect(testHarness.dumpCount()).toBe(1)
    testHarness.setNodes([
      node("whats-new-onboarding-welcome"),
    ])
    expect(
      await testHarness.control.profileScreen(),
    ).toEqual({
      onboarding: true,
      picker: false,
    })
    expect(testHarness.dumpCount()).toBe(2)
  })

  const rail = (selected: number): Node[] =>
    [
      "account",
      "watchlist",
      "search",
      "home",
      "libraries-test",
    ].map((id, index) => ({
      ...node(
        `primary-navigation-${id}`,
        index === selected,
      ),
      focusable: "true",
      enabled: "true",
      bounds: `[66,${66 + index * 80}][386,${130 + index * 80}]`,
    }))

  test("batches visible menu focus stops, ignoring non-focusable headings", async () => {
    let selected = 3
    const menu = () => [
      ...rail(selected),
      {
        ...node("primary-navigation-heading"),
        focusable: "false",
        bounds: "[66,250][386,270]",
      },
    ]
    const testHarness = harness(
      menu(),
      (key) => {
        if (key === "KEYCODE_DPAD_UP")
          return menuAfterMove()
        if (key === "KEYCODE_DPAD_RIGHT")
          return [
            node(
              "secondary-navigation-account-switch-user",
              true,
            ),
          ]
        if (key === "KEYCODE_DPAD_CENTER")
          return picker(["Bob"], 0)
        throw new Error(key)
      },
      8,
    )
    function menuAfterMove() {
      selected -= 1
      return menu()
    }
    expect(
      await testHarness.control.summonPicker(),
    ).toEqual(["Bob", true])
    expect(testHarness.batches).toEqual([
      { key: "KEYCODE_DPAD_UP", count: 3 },
      { key: "KEYCODE_DPAD_RIGHT", count: 1 },
      { key: "KEYCODE_DPAD_CENTER", count: 1 },
    ])
    // Six screen reads with one-arrow navigation, four with measured menu movement.
    expect(testHarness.dumpCount()).toBe(4)
  })

  test("replans menu navigation after a missed arrow and counts each arrow against its budget", async () => {
    let selected = 3
    const testHarness = harness(
      rail(selected),
      (key) => {
        if (key === "KEYCODE_DPAD_UP") {
          if (testHarness.keys.length !== 2) selected -= 1
          return rail(selected)
        }
        if (key === "KEYCODE_DPAD_RIGHT")
          return [
            node(
              "secondary-navigation-account-switch-user",
              true,
            ),
          ]
        return picker(["Bob"], 0)
      },
      8,
    )
    expect(
      await testHarness.control.summonPicker(),
    ).toEqual(["Bob", true])
    expect(testHarness.batches.slice(0, 2)).toEqual([
      { key: "KEYCODE_DPAD_UP", count: 3 },
      { key: "KEYCODE_DPAD_UP", count: 1 },
    ])
    const bounded = harness(rail(4), () => rail(3), 2)
    expect(await bounded.control.summonPicker()).toEqual([
      null,
      false,
    ])
    expect(bounded.batches).toEqual([
      { key: "KEYCODE_DPAD_UP", count: 2 },
    ])
  })

  test("uses single arrows when menu geometry is incomplete or ambiguous", async () => {
    for (const change of [
      (nodes: Node[]) => {
        delete nodes[0]?.bounds
      },
      (nodes: Node[]) => {
        defined(nodes[1]).bounds = defined(
          defined(nodes[0]).bounds,
        )
      },
    ]) {
      const nodes = rail(3)
      change(nodes)
      const testHarness = harness(nodes, () =>
        picker(["Bob"], 0),
      )
      expect(
        await testHarness.control.summonPicker(),
      ).toEqual(["Bob", true])
      expect(testHarness.batches).toEqual([
        { key: "KEYCODE_DPAD_UP", count: 1 },
      ])
    }
  })

  test("batches the measured visible distance, reads it back, and verifies before committing", async () => {
    let index = 0
    const names = ["Bob", "Carol", "Alice"]
    const testHarness = harness(
      picker(names, index),
      (key) => {
        if (key === "KEYCODE_DPAD_RIGHT")
          return picker(names, ++index)
        if (key === "KEYCODE_DPAD_CENTER") return home()
        throw new Error(key)
      },
    )
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(true)
    expect(testHarness.keys).toEqual([
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ])
    expect(testHarness.batches).toEqual([
      { key: "KEYCODE_DPAD_RIGHT", count: 2 },
      { key: "KEYCODE_DPAD_CENTER", count: 1 },
    ])
    // Previously ten costly dumps for the same two-slot switch; five retain the guards.
    expect(testHarness.dumpCount()).toBe(5)
  })

  test("batches leftward navigation and counts arrows against the budget", async () => {
    let index = 3
    const names = ["Bob", "Carol", "Dave", "Alice"]
    const testHarness = harness(
      picker(names, index),
      (key) =>
        key === "KEYCODE_DPAD_CENTER"
          ? home()
          : picker(names, --index),
    )
    expect(
      (await testHarness.control.switchTo("Bob"))[0],
    ).toBe(true)
    expect(testHarness.batches).toEqual([
      { key: "KEYCODE_DPAD_LEFT", count: 3 },
      { key: "KEYCODE_DPAD_CENTER", count: 1 },
    ])
    expect(testHarness.dumpCount()).toBe(5)

    let boundedIndex = 0
    const farNames = [
      "Bob",
      "Carol",
      "Dave",
      "Erin",
      "Grace",
      "Alice",
    ]
    const bounded = harness(picker(farNames, 0), () =>
      picker(farNames, ++boundedIndex),
    )
    expect(
      (await bounded.control.switchTo("Alice"))[0],
    ).toBe(false)
    expect(bounded.batches).toEqual([
      { key: "KEYCODE_DPAD_RIGHT", count: 4 },
    ])
    expect(bounded.keys).not.toContain(
      "KEYCODE_DPAD_CENTER",
    )
  })

  test("uses one arrow for an off-screen target even when the roster hints at several", async () => {
    const testHarness = harness(
      picker(["Bob"], 0),
      (key) =>
        key === "KEYCODE_DPAD_CENTER"
          ? home()
          : picker(["Alice"], 0),
    )
    testHarness.setOffset(3)
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(true)
    expect(testHarness.batches).toEqual([
      { key: "KEYCODE_DPAD_RIGHT", count: 1 },
      { key: "KEYCODE_DPAD_CENTER", count: 1 },
    ])
  })

  test("replans from the measured landing when a batch moves fewer slots", async () => {
    let index = 0
    const names = ["Bob", "Carol", "Alice"]
    const testHarness = harness(picker(names, 0), (key) => {
      if (key === "KEYCODE_DPAD_CENTER") return home()
      // The second event of the first batch is ignored by the UI.
      if (testHarness.keys.length !== 2) index += 1
      return picker(names, index)
    })
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(true)
    expect(testHarness.batches).toEqual([
      { key: "KEYCODE_DPAD_RIGHT", count: 2 },
      { key: "KEYCODE_DPAD_RIGHT", count: 1 },
      { key: "KEYCODE_DPAD_CENTER", count: 1 },
    ])
  })

  test("refuses a batch if the target tile changes during account lookup", async () => {
    const testHarness = harness(
      picker(["Bob", "Carol", "Alice"], 0),
    )
    testHarness.beforeDump(() => {
      if (testHarness.dumpCount() === 2)
        testHarness.setNodes(
          picker(["Bob", "Carol", "Dave"], 0),
        )
    })
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(false)
    expect(testHarness.keys).toEqual([])
  })

  test("refuses a batch if the focused account moves to a different index", async () => {
    const testHarness = harness(
      picker(["Bob", "Carol", "Alice"], 0),
    )
    testHarness.beforeDump(() => {
      if (testHarness.dumpCount() === 2)
        testHarness.setNodes(
          picker(["Carol", "Bob", "Alice"], 1),
        )
    })
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(false)
    expect(testHarness.keys).toEqual([])
  })

  test("sends no further arrows or CENTER when a batch leaves the picker", async () => {
    const testHarness = harness(
      picker(["Bob", "Alice"], 0),
      () => home(),
    )
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(false)
    expect(testHarness.keys).toEqual(["KEYCODE_DPAD_RIGHT"])
  })

  test("matches the owner display-name alias and verifies signed-in navigation", async () => {
    const testHarness = harness(
      picker(["Bob Smith"], 0),
      () => home(),
    )
    expect(
      (await testHarness.control.switchTo("bob"))[0],
    ).toBe(true)
    expect(testHarness.keys).toEqual([
      "KEYCODE_DPAD_CENTER",
    ])
  })

  test("acquires focus on a fresh picker before selecting a named profile", async () => {
    const testHarness = harness(
      picker(["Bob"], -1),
      (key) =>
        key === "KEYCODE_DPAD_LEFT"
          ? picker(["Bob"], 0)
          : home(),
    )
    expect(
      (await testHarness.control.switchTo("Bob"))[0],
    ).toBe(true)
    expect(testHarness.keys).toEqual([
      "KEYCODE_DPAD_LEFT",
      "KEYCODE_DPAD_CENTER",
    ])
  })

  test("recovers the collapsed navigation rail after leaving playback", async () => {
    const testHarness = harness(
      [
        node("screen-home"),
        { ...node("", true), bounds: "[0,20][20,1080]" },
      ],
      (key, nodes) => {
        if (
          key === "KEYCODE_DPAD_RIGHT" &&
          nodes.some((node) => node.bounds)
        )
          return [
            node("screen-home"),
            node("primary-navigation-account", true),
          ]
        if (key === "KEYCODE_DPAD_CENTER")
          return picker(["Bob"], 0)
        return [
          node(
            "secondary-navigation-account-switch-user",
            true,
          ),
        ]
      },
    )
    expect(
      await testHarness.control.summonPicker(),
    ).toEqual(["Bob", true])
    expect(testHarness.keys).toEqual([
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ])
  })

  // Both shapes seen on the TV: the focus is an unnamed child of the tile, or the tile itself.
  const deepRow = (isNamedFocus = false): Node[] => [
    node("screen-home"),
    node("row-scroller-0"),
    node("row-scroller-0-8", isNamedFocus),
    ...(isNamedFocus
      ? []
      : [
          {
            ...node("", true, "Episode 18"),
            bounds: "[127,576][367,928]",
          },
        ]),
  ]
  const toPicker = (key: string): Node[] => {
    if (key === "KEYCODE_DPAD_RIGHT")
      return [
        node(
          "secondary-navigation-account-switch-user",
          true,
        ),
      ]
    if (key === "KEYCODE_DPAD_CENTER")
      return picker(["Bob"], 0)
    throw new Error(`unexpected press ${key}`)
  }

  test.each([false, true])(
    "leaves a deep Home row with one Back instead of a Left per column (named focus: %s)",
    async (isNamedFocus) => {
      let selected = 3
      const testHarness = harness(
        deepRow(isNamedFocus),
        (key) => {
          if (key === "KEYCODE_BACK") return rail(selected)
          if (key === "KEYCODE_DPAD_UP")
            return rail(--selected)
          return toPicker(key)
        },
        12,
      )
      expect(
        await testHarness.control.summonPicker(),
      ).toEqual(["Bob", true])
      expect(testHarness.batches).toEqual([
        { key: "KEYCODE_BACK", count: 1 },
        { key: "KEYCODE_DPAD_UP", count: 3 },
        { key: "KEYCODE_DPAD_RIGHT", count: 1 },
        { key: "KEYCODE_DPAD_CENTER", count: 1 },
      ])
      // A LEFT per column from column 8 spent the 12-press budget before CENTER.
      expect(testHarness.dumpCount()).toBe(5)
    },
  )

  test("sends Back on Home only once, and acquires a missing focus with Left", async () => {
    const testHarness = harness(
      deepRow(),
      (key, nodes) => {
        if (key === "KEYCODE_BACK") return nodes
        if (key === "KEYCODE_DPAD_LEFT") return rail(0)
        return toPicker(key)
      },
      12,
    )
    expect(
      await testHarness.control.summonPicker(),
    ).toEqual(["Bob", true])
    expect(testHarness.keys).toEqual([
      "KEYCODE_BACK",
      "KEYCODE_DPAD_LEFT",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ])

    const unfocused = harness(
      [node("screen-home")],
      (key) =>
        key === "KEYCODE_DPAD_LEFT"
          ? rail(0)
          : toPicker(key),
    )
    expect(await unfocused.control.summonPicker()).toEqual([
      "Bob",
      true,
    ])
    expect(unfocused.keys).toEqual([
      "KEYCODE_DPAD_LEFT",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ])
  })

  test("leaves a protected Plex player before opening the profile picker", async () => {
    const testHarness = harness(
      [node("android:id/content")],
      (key) => {
        if (key === "KEYCODE_MEDIA_STOP")
          return [
            node("screen-home"),
            node("primary-navigation-account", true),
          ]
        if (key === "KEYCODE_DPAD_RIGHT")
          return [
            node(
              "secondary-navigation-account-switch-user",
              true,
            ),
          ]
        return picker(["Bob"], 0)
      },
    )
    testHarness.setPlayerActive(true)
    expect(
      await testHarness.control.summonPicker(),
    ).toEqual(["Bob", true])
    expect(testHarness.keys).toEqual([
      "KEYCODE_MEDIA_STOP",
      "KEYCODE_DPAD_RIGHT",
      "KEYCODE_DPAD_CENTER",
    ])
  })

  test("does not accept CENTER when a PIN screen or the picker remains", async () => {
    const pin = harness(picker(["Bob"], 0), () => [
      node("pin-entry", true),
    ])
    expect((await pin.control.switchTo("Bob"))[0]).toBe(
      false,
    )
    const stuck = harness(picker(["Bob"], 0))
    expect((await stuck.control.switchTo("Bob"))[0]).toBe(
      false,
    )
    expect(stuck.keys).toEqual(["KEYCODE_DPAD_CENTER"])
  })

  test("leaves per-profile onboarding untouched before and after selecting a profile", async () => {
    const onboarding = [
      node("screen-all-libraries"),
      node("", true, "Continue"),
    ]
    expect(isModernPlexOnboarding(onboarding)).toBe(true)
    expect(
      isModernPlexOnboarding([
        node("whats-new-onboarding-progress-button"),
      ]),
    ).toBe(true)
    expect(isModernPlexOnboarding(home())).toBe(false)
    const initial = harness(onboarding)
    expect(await initial.control.switchTo("Alice")).toEqual(
      [false, PLEX_SETUP_REQUIRED],
    )
    expect(initial.keys).toEqual([])
    const after = harness(
      picker(["Alice"], 0),
      () => onboarding,
    )
    expect(await after.control.switchTo("Alice")).toEqual([
      false,
      PLEX_SETUP_REQUIRED,
    ])
    expect(after.keys).toEqual(["KEYCODE_DPAD_CENTER"])
  })

  test("sends no input when cancelled or when the foreground changes during the dump", async () => {
    const cancelled = harness(picker(["Bob"], 0))
    cancelled.cancelNow()
    expect(
      (
        await cancelled.control.switchTo(
          "Bob",
          cancelled.cancel,
        )
      )[0],
    ).toBe(false)
    expect(cancelled.keys).toEqual([])
    const moved = harness(picker(["Bob"], 0))
    moved.beforeDump(() =>
      moved.setActivity(
        "com.example.launcher/.MainActivity",
      ),
    )
    expect((await moved.control.switchTo("Bob"))[0]).toBe(
      false,
    )
    expect(moved.keys).toEqual([])
  })

  test("rechecks cancellation after reading the screen and before a press", async () => {
    const testHarness = harness(picker(["Bob"], 0))
    let dumps = 0
    testHarness.beforeDump(() => {
      if (++dumps === 2) testHarness.cancelNow()
    })
    expect(
      (
        await testHarness.control.switchTo(
          "Bob",
          testHarness.cancel,
        )
      )[0],
    ).toBe(false)
    expect(testHarness.keys).toEqual([])
  })

  test("fails on an unknown screen and bounds navigation on a stuck menu", async () => {
    const unknown = harness([node("unknown-dialog", true)])
    expect((await unknown.control.switchTo("Bob"))[0]).toBe(
      false,
    )
    expect(unknown.keys).toEqual([])
    const stuck = harness(home())
    expect((await stuck.control.switchTo("Bob"))[0]).toBe(
      false,
    )
    expect(stuck.keys.length).toBe(4)
  })

  test("does not keep walking when a picker fails to move", async () => {
    const testHarness = harness(picker(["Bob", "Alice"], 0))
    expect(
      (await testHarness.control.switchTo("Alice"))[0],
    ).toBe(false)
    expect(testHarness.keys).toEqual(["KEYCODE_DPAD_RIGHT"])
  })
})
