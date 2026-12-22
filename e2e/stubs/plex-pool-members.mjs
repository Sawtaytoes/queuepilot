// A stub Plex holding four shows, for a rule-based queue's MEMBER grid.
//
// It answers what that grid asks: the library list and the title search behind "Add a member",
// and each show's node and episodes behind its tile. Every show has three episodes and has
// watched none, so every tile reads "S1E1" once the server has resolved it.
//
// Every title is invented; the repo is public.
import { createServer } from "node:http"

/** Sorts first, and is NOT a member at the start: the show the gate searches for and adds. */
export const ADDED_RK = "703"

export const SHOWS = {
  701: "Copper Kettle Club",
  702: "Drift Harbor",
  [ADDED_RK]: "Amber Lane",
  704: "Early Lanterns",
}

const YEAR = 2020

const showNode = (rk) => ({
  ratingKey: rk,
  type: "show",
  title: SHOWS[rk],
  year: YEAR,
  updatedAt: 1_700_000_000,
  leafCount: 3,
  viewedLeafCount: 0,
  librarySectionID: 5,
})

const leaves = (rk) =>
  [1, 2, 3].map((index) => ({
    ratingKey: `${rk}${index}`,
    type: "episode",
    title: `Episode ${index}`,
    grandparentTitle: SHOWS[rk],
    parentIndex: 1,
    index,
    duration: 1_420_011,
  }))

/** The one collection, and its items in Plex's own order. */
export const COLLECTION = "Placeholder Collection"
const COLLECTION_RK = "900"
const COLLECTION_ITEMS = ["701", "702"]

/** Rule-based queues with no profile binding, so nothing asks plex.tv for a token. */
export const SETS_YAML = `sets:
  - id: pool
    label: Placeholder Pool
    kind: rules
    source: rotation
    sections: [5]
  - id: other
    label: Second Pool
    kind: rules
    source: rotation
    sections: [5]
    members: ["704"]
`

export function startStubPlex(port) {
  const server = createServer((req, res) => {
    const url = new URL(
      req.url || "/",
      `http://127.0.0.1:${port}`,
    )
    const send = (rows, extra = {}) => {
      res.writeHead(200, {
        "content-type": "application/json",
      })
      res.end(
        JSON.stringify({
          MediaContainer: {
            size: rows.length,
            totalSize: rows.length,
            Metadata: rows,
            ...extra,
          },
        }),
      )
    }

    if (url.pathname === "/library/sections")
      return send([], {
        Directory: [
          { key: "5", type: "show", title: "Shows" },
        ],
      })

    if (url.pathname === "/library/sections/5/collections")
      return send([
        {
          ratingKey: COLLECTION_RK,
          title: COLLECTION,
          type: "collection",
        },
      ])

    if (
      url.pathname ===
      `/library/collections/${COLLECTION_RK}/children`
    )
      return send(COLLECTION_ITEMS.map(showNode))

    if (url.pathname === "/library/sections/5/all") {
      const want = String(
        url.searchParams.get("title") || "",
      ).toLowerCase()

      return send(
        Object.keys(SHOWS)
          .filter((rk) =>
            SHOWS[rk].toLowerCase().includes(want),
          )
          .map(showNode),
      )
    }

    const item =
      /^\/library\/metadata\/(\d+)(\/allLeaves)?$/.exec(
        url.pathname,
      )
    if (item && SHOWS[item[1]])
      return send(
        item[2] ? leaves(item[1]) : [showNode(item[1])],
      )

    return send([])
  })

  return {
    ready: new Promise((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    ),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
