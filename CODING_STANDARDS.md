# Coding standards

Read this file before reviewing a PR or changing locking, storage, or adapter boundaries. Tool-enforced rules live in `tsconfig.json` and `test/lint-imports.test.ts` and are not repeated here.

## Filesystem locking and atomic state

- Publish lock and state files atomically. Write and close a private temp file, then publish it with `link()` for exclusive creation or `rename()` for replacement so no peer observes an empty or half-written file.
- Hold the lock across the full read-and-write critical section. For snapshots that append to a log, read the source snapshot inside the lock so concurrent writers cannot append stale state out of order.
- Serialize dead-lock verification and removal with every lock-path change, including acquisition. Verify inode, owner token, and PID liveness (`process.kill(pid, 0)`) instead of reclaiming a live writer by file age alone, but never rely on a separate inode or owner-token check before `unlink()` alone because another reclaimer and a new writer can interleave before the unlink runs.
- Keep retry timers referenced when a CLI process depends on them. Calling `timer.unref()` lets Node exit early while waiting on a lock.
- Derive dead PIDs in tests from an exited child process verified with `ESRCH`. Never hardcode a high PID literal that may exist on Linux CI.

## Local data permissions and log appends

- Create user-private directories under `AGENT_LEDGER_HOME` with mode `0o700` and files with mode `0o600`.
- Before appending NDJSON lines to an existing non-empty file, check the last byte and prepend `\n` if the file does not end with a newline.

## Boundaries and untrusted inputs

- Fail loudly when an explicit source or input path override (such as `AGENT_LEDGER_ORCA_DIR`) does not exist. Keep missing-default-directory handling and writable output roots (such as `AGENT_LEDGER_HOME`) separate from explicit input overrides.
- Check untrusted keys against lookup tables with `Object.hasOwn` or a `Set` or `Map`. Avoid the `in` operator on plain objects, which matches inherited `Object.prototype` keys such as `constructor`.
- Encode composite record IDs without delimiter ambiguity (for example a SHA-256 hash of `JSON.stringify([...parts])`) instead of joining raw strings with `:` or `/`.
- Keep distinct domain roles separate. When an optional role such as `coordinator_session` is missing, leave it `null` instead of falling back to another role such as `creator_session`.

## State-log deduplication

- Distinguish consecutive-replay suppression from global deduplication. Append-only state logs must suppress consecutive identical `(kind, id, hash)` entries per record key so `A -> B -> A` transitions preserve the final `A`. Reserve global deduplication for immutable event IDs.
