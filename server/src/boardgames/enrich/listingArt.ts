import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { cacheDirectory } from "./cache.js"
import {
  fetchGeekdoItem,
  parseGeekdoItem,
} from "./geekdo.js"
import { storeSquareImage } from "./images.js"

/**
 * The picture of one listing, stored beside the others. Returns its path, or `null` when the
 * listing has none.
 *
 * It shares the item cache with the nightly enrichment, so a listing that pass has already read
 * costs no request here.
 */
export const fetchListingArt = async (
  bggId: number,
): Promise<string | null> => {
  const cachePath = join(
    cacheDirectory("geekdo"),
    `${bggId}.json`,
  )
  const isCached = existsSync(cachePath)
  const payload: unknown = isCached
    ? JSON.parse(await readFile(cachePath, "utf8"))
    : await fetchGeekdoItem(bggId)
  if (!isCached)
    await writeFile(cachePath, JSON.stringify(payload))

  const imageUrl = parseGeekdoItem(payload)?.imageUrl
  return imageUrl
    ? (await storeSquareImage(imageUrl)).path
    : null
}
