# A second provider of one kind is a second account

- **Status:** Accepted
- **Date:** 2026-12-27
- **Type:** data model / correctness / security
- **Supersedes:** in part, the token order in
  [provider tokens live in a separate config file](2026-08-12-provider-tokens-live-in-a-separate-config-file.md)
  (which environment names a provider may use)
- **Superseded by:** —

## Decision

Two people who read from one Kavita server are two provider definitions in `providers.yaml`:
the same `kind` and `base_url`, a different `id`, and a different API key. A queue names the
provider that is its reader. Three rules follow:

1. **A kind-wide environment key belongs to the built-in provider only**, the one whose id is
   its kind. `KAVITA_API_KEY` is the key of `kavita`, and `STEAM_WEB_API_KEY` is the key of
   `steam`. Every other provider uses `PROVIDER_TOKEN_<ID>`, then the secrets file. With
   neither, it is NOT CONFIGURED.
2. **Cached Kavita reads are keyed by provider id**, in `kavita_item` and in the memo in front
   of it. The cache schema goes from 5 to 6, so the cache is rebuilt once.
3. **The provider is the account, not the block's `profile`.** A Kavita API key is the user, so
   there is no profile to switch to.

## Context

The owner asked for a reading queue for a second person in the household, on that person's own
Kavita account. The definitions file already allowed a second provider, but two parts of the
app still assumed one Kavita user.

## Why

- **The wrong key gives no error.** The environment wins over the secrets file, and the
  kind-wide name was checked first. A second Kavita provider with its own stored token would
  have used the first person's key: their libraries, their progress, and reading lists that the
  second person cannot see. The provider would still have reported that it was configured.
- **Read progress is per account.** The cached payloads hold `pagesRead`. With one row per
  series, two queues that hold the same series showed whichever account was read first.

## Consequences

- An install that named its only Kavita or Steam provider something other than its kind, and
  relied on the kind-wide key, now reports NOT CONFIGURED. The error names the variable to set.
- The app has no sign-in. A queue for one person is a queue that reads with that person's
  account. It is not a limit on who can open or edit the queue.

## Evidence

- `e2e/provider-seam-test.ts`: the kind-wide key never reaches a second provider, and a second
  provider uses its own stored token while that key is set.
- `e2e/kavita-volumes-and-members-test.ts`: two providers that hold one series each keep their
  own unread count, from the memo and in the rows on disk.
