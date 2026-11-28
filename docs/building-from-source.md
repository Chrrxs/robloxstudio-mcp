# Building from source

Node.js 22 or newer is required.

```bash
npm install && cd studio-plugin && npm install && cd ..
npm run build                                            # node packages
cd studio-plugin && npm run build && cd ..               # plugin TS → Luau
node scripts/build-plugin.mjs                            # → MCPPlugin.rbxmx
node scripts/build-plugin.mjs --variant inspector        # → MCPInspectorPlugin.rbxmx
```

On WSL the `.rbxmx` is auto-installed into `/mnt/c/Users/<you>/AppData/Local/Roblox/Plugins/`, and the local build script removes the other plugin variant from that folder. Set `MCP_PLUGINS_DIR` to override. **Fully close and reopen Studio** after a plugin rebuild, and verify only the one variant you intend to test remains in the Plugins folder.

Do not leave both `MCPPlugin.rbxmx` and `MCPInspectorPlugin.rbxmx` in the Studio Plugins folder; Studio loads both and they can register duplicate runtime peers.

## Credential lock helper

Studio is stopped only while the server holds Studio's own sign-in locks, so a
Studio is never killed halfway through refreshing the sign-in that every Studio
on the host shares (see `packages/core/src/studio-credential-lock.ts`). On
Windows and WSL PowerShell takes the locks. Under Wine they live in the
prefix's wineserver, so the server runs
`packages/core/assets/studio-credential-lock.exe` through the Wine launcher.
That helper is built from `packages/core/native/studio-credential-lock.c` with
a pinned, checksum-verified Zig, byte for byte reproducibly, and the server
refuses to run a helper whose SHA-256 differs from
`CREDENTIAL_LOCK_HELPER_SHA256`:

```bash
npm run build:credential-lock   # rebuild after editing the C source, then update the pinned hash
npm run check:credential-lock   # verify the committed helper rebuilds identically
```

## Feature completion gate

A feature is not complete until the short live Studio gate passes:

```bash
npm run test:e2e
```

This checks representative edit-mode, playtest, server, and client behavior.
Before launching Studio, the gate recompiles and assembles
`studio-plugin/MCPPlugin.rbxmx` from the current worktree, then installs that
exact file into its isolated plugin directory. The artifact-only build does
not alter your normal Studio plugin folder, and the installer never falls back
to a published release.
Run the targeted E2E for any specialized subsystem the feature changes. The
auto-install, full functional, lifecycle, and parallel-isolation suites are
reserved for relevant changes and the release gate:

```bash
npm run test:e2e:full
```

See [`tests/README.md`](../tests/README.md) for the selection guide and
individual commands.

## Releasing

`npm run publish:all` publishes the exact tarballs that passed the release
gate, bound to a clean commit. It never edits versions or rebuilds:

```bash
npm run release:sync-versions -- <version>   # then commit
npm run test:e2e:full                        # writes release/release-record.json
npm run publish:all                          # verifies the record, publishes its tarballs
```

Missing, stale (over 7 days), failed, skipped, or mismatched evidence stops
publication. The explicit `--emergency-override --reason "..."` escape hatch
is logged to `release/overrides.jsonl`. See
[Publishing a release](../tests/README.md#publishing-a-release).
