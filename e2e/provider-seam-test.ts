// Offline gate for the PROVIDER CONFIG + BLOCK STORAGE layer.
//
// What it guards, in one line each:
//   * an unset token FAILS LOUDLY and by name — never '', never an unauthenticated request.
//     Two production outages came from a placeholder that looked like config, and both
//     looked identical from the couch: the card opened Plex and nothing played.
//   * env BEATS the secrets file, so a deploy-time override still wins over a UI-set token.
//   * the secrets file is written 0600 and holds NOTHING but id -> token.
//   * a token NEVER appears in any public/API view — not even masked.
//   * blocks are a LIST from day one, and a pre-blocks set reads as ONE implicit Plex block
//     without being migrated on read or rewritten on disk.
//   * a MIXED set THROWS rather than guessing which provider hands off. That question is
//     the owner's open decision; a passing test here would mean someone answered it silently.
//
// Runs with no token, no network and no /config: every path is redirected into a scratch dir
// BEFORE any server module is imported, because env.js snapshots these at module-eval.
//
// Run:  server/node_modules/.bin/tsx e2e/provider-seam-test.ts   (from the repo root; non-zero on failure)
import assert from "node:assert/strict"
import {
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
  existsSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { errMessage } from "../server/src/errors.js"
import { defined } from "../server/src/defined.js"

const SCRATCH = mkdtempSync(
  path.join(tmpdir(), "providers-"),
)
// Held in consts as well as on `process.env`: the assertions below read the files back, and
// `process.env.X` is `string | undefined` however recently it was assigned.
const PROVIDERS_PATH = path.join(SCRATCH, "providers.yaml")
const SECRETS_PATH = path.join(
  SCRATCH,
  "providers.secrets.yaml",
)
process.env.PROVIDERS_PATH = PROVIDERS_PATH
process.env.PROVIDERS_SECRETS_PATH = SECRETS_PATH
process.env.KAVITA_API_SERVER_URL = "https://kavita.invalid"
// Deliberately NOT set: KAVITA_API_KEY. The unconfigured path is the first thing under test.
delete process.env.KAVITA_API_KEY
delete process.env.PROVIDER_TOKEN_KAVITA
delete process.env.PROVIDER_TOKEN_KAVITA_ADA

writeFileSync(
  PROVIDERS_PATH,
  "providers:\n" +
    "  - id: kavita\n    kind: kavita\n    label: Kavita\n    base_url: https://kavita.invalid\n" +
    "  - id: kavita-ada\n    kind: kavita\n    label: Kavita (Ada)\n    base_url: https://kavita.invalid\n" +
    "  - id: weird\n    kind: nosuchbackend\n    label: Weird\n",
)

const FAILS: string[] = []
function ok(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.log(`FAIL ${name}  -- ${errMessage(error)}`)
    FAILS.push(name)
  }
}
async function okAsync(
  name: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.log(`FAIL ${name}  -- ${errMessage(error)}`)
    FAILS.push(name)
  }
}

const config = await import(
  "../server/src/providers/config.js"
)
const blocks = await import(
  "../server/src/providers/blocks.js"
)
const { providerFor } = await import(
  "../server/src/providers/index.js"
)

// --------------------------------------------------------------------------- //
// Fail loudly: an unset token is an ERROR, not a default
// --------------------------------------------------------------------------- //
ok("unconfigured provider reports NOT CONFIGURED", () => {
  assert.equal(
    config.isConfigured("kavita", "kavita"),
    false,
  )
})

ok(
  "an unset token resolves to null, NEVER an empty string",
  () => {
    const { token } = config.tokenFor("kavita", "kavita")
    assert.equal(token, null)
    assert.notEqual(token, "")
  },
)

ok(
  "requireToken throws, names the provider AND how to fix it",
  () => {
    assert.throws(
      () => config.requireToken("kavita", "kavita"),
      (error: unknown) => {
        const message = errMessage(error)
        assert.match(message, /NOT CONFIGURED/)
        assert.match(message, /kavita/)
        // Actionable: it must say which env var, and which file.
        assert.match(message, /KAVITA_API_KEY/)
        assert.match(message, /providers\.secrets\.yaml/)
        return true
      },
    )
  },
)

ok(
  "instantiating an unconfigured provider throws rather than half-working",
  () => {
    assert.throws(
      () => providerFor("kavita"),
      /NOT CONFIGURED/,
    )
  },
)

ok(
  "an unsupported kind is refused by name, not silently ignored",
  () => {
    assert.throws(
      () => providerFor("weird"),
      /unsupported kind 'nosuchbackend'/,
    )
  },
)

ok("an unknown provider id is refused", () => {
  assert.throws(
    () => providerFor("nope"),
    /unknown provider/,
  )
})

// --------------------------------------------------------------------------- //
// The secrets file
// --------------------------------------------------------------------------- //
await okAsync(
  "writeSecret creates the file 0600",
  async () => {
    await config.writeSecret("kavita", "s3cret-value")
    const mode = statSync(SECRETS_PATH).mode & 0o777
    assert.equal(
      mode,
      0o600,
      `mode was 0${mode.toString(8)}`,
    )
  },
)

ok("the secrets file holds NOTHING but id -> token", () => {
  const text = readFileSync(SECRETS_PATH, "utf8")
  // No base_url, no label, no kind — those live in the plaintext definitions file, which is
  // what lets the definitions be diffed, screenshotted and backed up freely.
  assert.doesNotMatch(text, /base_url|label|kind/)
  assert.match(text, /kavita:/)
})

ok(
  "the token is then readable through the resolution order",
  () => {
    assert.equal(
      config.tokenFor("kavita", "kavita").source,
      "file",
    )
    assert.equal(
      config.tokenFor("kavita", "kavita").token,
      "s3cret-value",
    )
    assert.equal(
      config.isConfigured("kavita", "kavita"),
      true,
    )
  },
)

ok("env BEATS the secrets file", () => {
  process.env.KAVITA_API_KEY = "from-env"
  const resolution = config.tokenFor("kavita", "kavita")
  assert.equal(resolution.token, "from-env")
  assert.equal(resolution.source, "env:KAVITA_API_KEY")
  delete process.env.KAVITA_API_KEY
})

ok(
  "a generic PROVIDER_TOKEN_<ID> works for a runtime-added provider",
  () => {
    process.env.PROVIDER_TOKEN_KAVITA = "generic-env"
    assert.equal(
      config.tokenFor("kavita", "kavita").token,
      "generic-env",
    )
    delete process.env.PROVIDER_TOKEN_KAVITA
  },
)

// A second provider of one kind is a second ACCOUNT. The app-wide key belongs to the first.
ok(
  "the kind-wide env key never reaches a SECOND provider of that kind",
  () => {
    process.env.KAVITA_API_KEY = "first-account"
    try {
      assert.equal(
        config.tokenFor("kavita-ada", "kavita").token,
        null,
      )
      assert.equal(
        config.isConfigured("kavita-ada", "kavita"),
        false,
      )
      assert.throws(
        () => providerFor("kavita-ada"),
        /NOT CONFIGURED.*PROVIDER_TOKEN_KAVITA_ADA/,
      )
    } finally {
      delete process.env.KAVITA_API_KEY
    }
  },
)

await okAsync(
  "a second provider uses its OWN stored token while the kind-wide env key is set",
  async () => {
    process.env.KAVITA_API_KEY = "first-account"
    try {
      await config.writeSecret("kavita-ada", "ada-account")
      assert.deepEqual(
        config.tokenFor("kavita-ada", "kavita"),
        { token: "ada-account", source: "file" },
      )
      assert.equal(
        config.tokenFor("kavita", "kavita").token,
        "first-account",
      )
    } finally {
      delete process.env.KAVITA_API_KEY
      await config.deleteSecret("kavita-ada")
    }
  },
)

// --------------------------------------------------------------------------- //
// A token must never leave the process
// --------------------------------------------------------------------------- //
ok(
  "the public view exposes `configured` as a BOOLEAN and no token at all",
  () => {
    // The fixture defines `kavita`, so the lookup is non-null by construction.
    const view = defined(
      config
        .publicList()
        .find((provider) => provider.id === "kavita"),
    )
    assert.equal(view.configured, true)
    const serialized = JSON.stringify(config.publicList())
    // Not the value, and not a masked prefix either — a masked token is still a leak when the
    // secret is short.
    assert.doesNotMatch(serialized, /s3cret/)
    assert.doesNotMatch(serialized, /token/i)
  },
)

ok(
  "the secrets file is NOT one of the history-managed config files",
  async () => {
    // The undo/redo stack mirrors to .history.json beside queues.yaml. A credential copied
    // into an undo stack has escaped its file, so the secrets path must never be adjacent to
    // that machinery under the same name.
    const { HISTORY_PATH } = await import(
      "../server/src/config.js"
    )
    assert.notEqual(HISTORY_PATH, SECRETS_PATH)
    assert.equal(existsSync(`${SECRETS_PATH}.bak`), false)
  },
)

// --------------------------------------------------------------------------- //
// Block storage — a LIST from day one
// --------------------------------------------------------------------------- //
ok(
  "a pre-blocks set reads as exactly ONE implicit Plex block",
  () => {
    const cfg = {
      source: "queue",
      sections: [5, 15],
      requires_profile: "Younger Kids",
    }
    const providerBlocks = blocks.blocksForSet(cfg)
    // Every `defined(providerBlocks[0])` below asserts the length check on the line above it.
    assert.equal(providerBlocks.length, 1)
    assert.equal(
      defined(providerBlocks[0]).provider,
      "plex",
    )
    assert.equal(
      defined(providerBlocks[0]).profile,
      "Younger Kids",
    )
    assert.deepEqual(defined(providerBlocks[0]).libraries, [
      "5",
      "15",
    ])
    assert.equal(defined(providerBlocks[0]).implicit, true)
  },
)

ok(
  "reading a legacy set does NOT mutate it — no migration on read",
  () => {
    const cfg = { source: "queue", sections: [5] }
    const before = JSON.stringify(cfg)
    blocks.blocksForSet(cfg)
    assert.equal(JSON.stringify(cfg), before)
    assert.equal("providers" in cfg, false)
  },
)

ok("an explicit single block round-trips", () => {
  const cfg = {
    providers: [
      {
        provider: "kavita",
        profile: "Sawtaytoes",
        libraries: [5, 2],
      },
    ],
  }
  const providerBlocks = blocks.blocksForSet(cfg)
  assert.equal(providerBlocks.length, 1)
  assert.equal(
    defined(providerBlocks[0]).provider,
    "kavita",
  )
  assert.deepEqual(defined(providerBlocks[0]).libraries, [
    "5",
    "2",
  ])
  assert.equal(blocks.providerIdForSet(cfg), "kavita")
})

ok(
  "N blocks are stored faithfully — the whole block repeats",
  () => {
    const cfg = {
      providers: [
        {
          provider: "plex",
          profile: "Younger Kids",
          libraries: [5],
        },
        {
          provider: "kavita",
          profile: "Sawtaytoes",
          libraries: [5, 2],
        },
        {
          provider: "plex",
          profile: "Older Kids",
          libraries: [15],
        },
      ],
    }
    const providerBlocks = blocks.blocksForSet(cfg)
    assert.equal(providerBlocks.length, 3)
    assert.deepEqual(
      providerBlocks.map((block) => block.provider),
      ["plex", "kavita", "plex"],
    )
    // Each block carries its OWN profile: the profile field is provider-scoped, and means a
    // different thing per provider (a Plex Home profile vs which Kavita user owns the list).
    assert.deepEqual(
      providerBlocks.map((block) => block.profile),
      ["Younger Kids", "Sawtaytoes", "Older Kids"],
    )
  },
)

ok(
  "library ids stay bare — provider identity is NEVER encoded into them",
  () => {
    const cfg = {
      providers: [
        { provider: "kavita", libraries: [5, 2] },
      ],
    }
    const providerBlocks = blocks.blocksForSet(cfg)
    for (const id of defined(providerBlocks[0]).libraries) {
      assert.doesNotMatch(
        id,
        /:/,
        `library id '${id}' carries a provider prefix`,
      )
    }
  },
)

ok("a MIXED set is detected", () => {
  const cfg = {
    providers: [
      { provider: "plex", libraries: [5] },
      { provider: "kavita", libraries: [2] },
    ],
  }
  assert.equal(blocks.isMixed(cfg), true)
})

ok(
  "a mixed set THROWS rather than silently picking a provider",
  () => {
    // If this test ever starts passing by returning a provider, someone answered the owner's
    // open question in code. What a mixed queue hands off — a push target or a pull URL — is
    // his decision, not the implementation's.
    const cfg = {
      providers: [
        { provider: "plex", libraries: [5] },
        { provider: "kavita", libraries: [2] },
      ],
    }
    assert.throws(
      () => blocks.providerIdForSet(cfg),
      /open decision/,
    )
  },
)

ok(
  "N blocks on ONE provider is not mixed and resolves fine",
  () => {
    const cfg = {
      providers: [
        { provider: "plex", profile: "A", libraries: [5] },
        { provider: "plex", profile: "B", libraries: [15] },
      ],
    }
    assert.equal(blocks.isMixed(cfg), false)
    assert.equal(blocks.providerIdForSet(cfg), "plex")
  },
)

ok(
  "validateBlocks REFUSES a mixed queue on the way in",
  () => {
    // Not merely unplayable: a stored mixed queue reports delivery `push` and then behaves as
    // Plex everywhere, silently ignoring the other provider's libraries. The live
    // "Manga & Webtoons" channel held a Kavita block nothing ever read because of this.
    const validation = blocks.validateBlocks([
      { provider: "plex", libraries: ["11"] },
      { provider: "kavita", libraries: ["2", "5"] },
    ])
    assert.equal(validation.isOk, false)
    assert.match(validation.errors.join(" "), /one app/)
  },
)

ok(
  "N blocks on the SAME provider are still accepted",
  () => {
    // Two profiles of one app is not mixing, and is the reason blocks stay a list at all.
    const validation = blocks.validateBlocks([
      { provider: "plex", profile: "A", libraries: ["1"] },
      { provider: "plex", profile: "B", libraries: ["5"] },
    ])
    assert.equal(
      validation.isOk,
      true,
      validation.errors.join("; "),
    )
  },
)

ok(
  "validateBlocks rejects an unknown provider by name",
  () => {
    const validation = blocks.validateBlocks([
      { provider: "ghost", libraries: [1] },
    ])
    assert.equal(validation.isOk, false)
    assert.match(
      defined(validation.errors[0]),
      /unknown provider 'ghost'/,
    )
  },
)

console.log(
  FAILS.length
    ? `\n${FAILS.length} FAILED`
    : "\nprovider seam OK",
)
process.exit(FAILS.length ? 1 : 0)
