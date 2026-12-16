# Configuration

## Local HTTP bridge

The bridge binds to `127.0.0.1` by default and rejects cross-origin browser
requests unless their origin is explicitly allowed. The normal stdio MCP
transport is unaffected by HTTP authentication.

HTTP endpoints that can invoke tools (`/mcp`, `/mcp/<tool>`, `/proxy`,
`/topology`, and `/unregister-instance-id`) require a shared-secret token. The
server creates one at `~/.robloxstudio-mcp/auth-token` on first run and uses
mode `0600` on platforms that support POSIX permissions. HTTP MCP clients can
send the token as either:

```text
X-MCP-Auth: <token>
Authorization: Bearer <token>
```

Plugin registration (`/ready`) and disconnect (`/disconnect`) do not require the
local HTTP client token because Roblox Studio plugins cannot read that file.
Registration issues a per-transport token for the authenticated `/studio`
WebSocket upgrade. Commands, observed execution progress, responses, and
acknowledgements share that persistent socket; playtest client routes are
multiplexed through their play-server transport. These plugin endpoints cannot
directly invoke tools. The retired Studio `/events` stream and `/response`
posting routes return HTTP 426 (`studio_websocket_required`), not an SSE fallback.
This Studio transport is separate from MCP clients' HTTP subscription streams.
Passive health and status endpoints are also tokenless.

Setting `ROBLOX_STUDIO_HOST` to a non-loopback address exposes the bridge to
other machines. Only do this on a trusted network, retain token authentication,
and treat the token as a secret.

### Automatic Studio reconnection

While the plugin is enabled, connection failures retry automatically with
backoff of 0.5, 1, 2, 4, then 5 seconds (capped at 5 seconds, with no retry
limit). Duplicate-instance registration responses use a 1-second retry.
Registration (`/ready`, including metadata preparation) and WebSocket
creation/upgrade each have a 20-second deadline. A stalled phase is abandoned
and retried; late completions cannot replace the current connection. An open
socket with no valid incoming events for 20 seconds is also reconnected.

The server pings each Studio socket every 10 seconds and closes one that has
not answered for 30 seconds. A closed socket's peer is unregistered about 30
seconds after its last answer, even when the plugin never unregistered it.

When a playtest stops, the play server unregisters over its own WebSocket. The
server closes that socket at once; the plugin waits at most 2 seconds for that
before closing it itself. It does not use HTTP `/disconnect` here: Studio
runs at most five plugin HTTP requests at a time across the whole process, with
no time limit, so a request queued behind five that never finish would hold the
play server's shutdown until Studio's 30-second deadline.

A previously healthy registration may be revalidated once by reconnecting its
socket without HTTP, so transient drops can recover even when Studio's HTTP
quota is exhausted. If that socket cannot open, including a timeout or an
upgrade rejection without a numeric HTTP status, its cached credentials are
discarded and the next attempt registers again. Replacing the bridge does not
require toggling Disconnect/Connect.

The plugin panel shows the connection stage, attempt number, retry countdown,
and last failure. A live connection with no MCP client is shown separately from
a failed registration or socket. Metadata refreshes also have a 20-second
deadline, but their failure does not close a healthy socket or start an HTTP
retry loop. Explicit metadata changes received during reconnection or another
refresh are coalesced and sent when the transport is ready.

## Multiple connected places

Connect every open Studio place to the same MCP server URL. The server tracks
each connection; call `get_connected_instances` to receive compact standalone
and edit rows with IDs such as `instance:abc-1ef`. Each row's `peers` object
maps roles to typed Peer IDs such as `peer:abc-1ef`.

A `carbon stop --list` entry means the Carbon session was registered, not
that Studio is still connected. If a previously connected ID disappears,
call `manage_instance` with `action=status` and that `instance_id` or
`launch_id`. Check `state`, `process_running` and `failure_reason` before
reconnecting the plugin or relaunching. Do not substitute another worktree's ID.

Temporary multiplayer server and client processes are listed only inside their
`multiplayerGroups` entry. Its `instances` object maps role-suffixed IDs such as
`instance:def-234-server` and `instance:567-890-client-1` directly to Peer IDs.
Pass either a top-level row ID or one of these grouped runtime IDs as
`instance_id`; the server resolves it to the correct game scope. Per-place port
tabs such as `58742` are not the supported routing model.

## Closing Studio

`manage_instance` `close` ends the Studio process. First it waits, for up to 15
seconds, while that Studio is still signing in to Roblox. Roblox can replace the
stored sign-in during automatic sign-in, and ending Studio before it saves the
replacement signs the Windows account out of Studio. The wait reads only sign-in
event names and times from Studio's log. It does not count against the close
timeout.

A running Studio can refresh again after startup. On Windows and WSL the
server acquires both Studio credential locks before terminating a process and
holds them through exit. If either lock is unavailable or the wait times out,
the stop fails instead of interrupting a refresh. Leave Studio running and
retry the close after the refresh finishes.

Closing an edit Studio also closes the multiplayer test windows it started. A
test window is its own Studio process, and it keeps running after its edit
Studio is gone.

## Multiplayer test windows

Studio runs each window of a multiplayer playtest, the Server and every client,
as its own Studio process: the Server is a child of the edit Studio, and each
client is a child of the Server. On Windows and WSL, `multiplayer_playtest`
finds these windows by process, so it also sees a window whose MCP plugin is
still loading or never connected. It finds the edit Studio by its
`manage_instance` launch, or else by a window title that names exactly one
Studio:

- `end` closes every test window that is still running after the playtest ends,
  and reports `teardownConfirmed: true` only once none remains. It reports
  `closedTestWindows` when it had to close any. While Studio still reports the
  test starting, `end` keeps closing windows that Studio opens late.
- A `start` whose peers do not all register before `ready_timeout_s` is ended
  the same way, so a failed start leaves nothing running. A start whose peers
  registered but did not answer an eval stays running for inspection, as before.
- `start` refuses with `stale_test_windows` while test windows without a
  connected plugin are open: they may be left from an earlier start, opened in
  Studio, or another caller's start still loading. `end` closes them.
- `status` reports `testWindows`, and `unansweredTestWindows` when some of them
  have no connected plugin.

On other platforms, `end` cannot see a window whose plugin is not connected. It
then reports `teardownConfirmed: false` while Studio still reports the test as
running; close those windows in Studio. Set
`ROBLOX_STUDIO_TEST_WINDOW_CLEANUP=off` to never list or close test windows by
process.

## Version compatibility

The Studio plugin and MCP server must have the same version. `/ready` rejects a
mismatched plugin rather than keeping an unsupported protocol pair connected.
Rejections from the last 10 minutes are listed under `rejectedInstances` in
`get_connected_instances` and `versionRejections` in `/health`, and a
`manage_instance launch` that times out for this reason says so.

Restart the MCP server with `--auto-install-plugin`, then fully close and reopen
Studio to load the matching bundled plugin.

Studio connects only to the MCP server that owns the Studio port (58741 unless
`ROBLOX_STUDIO_PORT` is set). Every other session forwards to that server, so
only the port owner installs the plugin. After an upgrade, a new session that
starts while an older session still owns the port keeps using the older server
and its plugin, and logs `Port <port> is owned by MCP server v<old>`. Close
every MCP client that runs the older version: the new session then takes the
port and installs its plugin. `GET http://localhost:58741/health` reports the
port owner's `serverVersion`.

### When the MCP client goes away

MCP clients stop an idle stdio server by closing its stdin and then killing it
(omp does this after `mcp.idleStopMinutes`, 5 by default), but Carbon, the
`studio-mcp` CLI and running playtests reach the port owner over HTTP, which the
MCP client never sees. On Linux, macOS and WSL the process the client starts is
therefore a small stdio relay: the server runs in its own session behind it, so
the client's kill (including omp's process-group kill) ends only the relay.

When the port owner's stdin closes, it stops serving MCP over stdio but keeps
the Studio port while anything uses it: a connected Studio plugin, an HTTP
request in flight, a pending Studio request or tool call, or any HTTP client
request (`/health`, `/mcp/...`, proxied calls) in the last
`ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS` (10 minutes). Once nothing has used it for
that long it exits and frees the port; a server nobody used exits with its
client. `/health` reports `broker.mcpClient: "detached"` meanwhile, and its log
moves to `robloxstudio-mcp-broker-<port>.log` in the system temp directory.

A server whose MCP client has gone never keeps the port from one that has a
client for long. A new session (such as omp restarting the server, which
rebuilds the dev checkout) asks it for the port. While it has work in progress
(an HTTP request, a Studio request or tool call still running, a playtest, or a
Studio launch waiting for Carbon to authorize or complete it) it refuses, and
the new session forwards to it and asks again every few seconds. Once idle it
agrees, finishes requests that arrived meanwhile for up to 10 seconds, and
exits; the new session takes the port and installs its plugin. Connected
Studios reconnect to the new owner with the same instance IDs, and managed
Studio launches carry over through the on-disk instance registry. A port owner
whose client is still attached never hands the port over, so sessions on the
same port do not take it from each other. `SIGTERM`, `SIGINT` and `SIGHUP` still
shut the server down at once.

Set `ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS=0` to end the server with its MCP client
as before. On Windows the server always does.

## Host window capture

`capture_screenshot` first asks Studio for the frame (StudioCaptureService, then
CaptureService + EditableImage). During a solo playtest those paths can come back
unusable on some Studio builds: StudioCaptureService reports
`CanCaptureScreenshot() == false` in the play client, and CaptureService hands
back a fully black frame (observed with the Vulkan renderer), regardless of
whether the Studio window is focused. When the frame is a single colour, or
Studio's capture errors outright, the server captures the Studio window through
the host OS and crops it to the viewport:

- The plugin briefly pins four magenta squares to the middle of the viewport's
  edges (not the corners, which rounded simulated device screens hide) so the
  crop is exact under any dock layout or DPI scale; they are removed before the
  final capture, and the located position is reused for 60 seconds.
- On Windows the capture uses `PrintWindow(PW_RENDERFULLCONTENT)` via
  PowerShell, which reads the composited window even when it is behind other
  windows. A minimized window cannot be captured; the tool says so.
  Initial capture rejects multiple matching windows rather than picking the first
  one. Local-file titles, which show the absolute path, are matched by basename.
  Clean and cached captures verify the selected window handle and process ID;
  a missing or changed identity fails instead of switching to another client.
- Under WSL, the server runs the same PowerShell helper through Windows interop
  (`/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`). It writes
  the frame to a Linux temp file through its `\\wsl.localhost` path. WSL counts
  as WSL with Windows interop when the kernel release names Microsoft/WSL and
  that `powershell.exe` exists.
- On macOS 14 or newer, ScreenCaptureKit captures only the selected Roblox Studio
  window. The MCP host must already have Screen Recording permission, and Xcode
  Command Line Tools must provide `xcrun swiftc`; when they are missing the tool
  reports it instead of opening the macOS installer dialog. The helper compiles once per
  server process before viewport markers are shown; it never prompts for
  permission or captures the desktop. Missing permission, ambiguous matching
  windows, or a changed window identity produce an error instead of capturing
  another window. Local-file window titles containing an absolute path are
  matched by basename; multiple matches are still rejected.
- On native Linux, where Studio runs under Wine (see
  [Native Linux with Wine](#native-linux-with-wine)), the server grabs the
  Studio window from its X display. It reads `DISPLAY` and `XAUTHORITY` from the
  Studio process's environment, so the server needs no display of its own, and
  maps windows to Studio processes with `xprop` (package `x11-utils`). A small
  `python3` helper reads the window through `libX11`; with a compositor running
  it reads the window's own pixels through `libXcomposite`, so other windows on
  top do not matter, and without one it reads the visible part of the window.
  Because Studio's own capture of the play viewport fails or comes back black
  under Wine, the window grab comes first for a Studio this server launched,
  and Studio's capture is the fallback. A Studio that another server launched
  is grabbed when StudioCaptureService is unavailable, before CaptureService;
  every display that runs Studio is searched, and later captures of that Studio
  go to the window first. When several Studio windows share a display (a
  multiplayer test), the window that shows the viewport markers is used. Only
  the current user's Studio processes are considered. The Studio window must be
  visible: a minimized window or one on another workspace cannot be captured
  (without a compositor its on-screen part is read, so it must also not hang
  off the screen), and neither can a script or plugin tab in front of the
  place's viewport tab; the tool says so. When no Studio process exposes an X
  display (a container or remote server), Studio's own capture is used and the
  viewport markers are never shown. Studio started through a Flatpak-sandboxed
  launcher (for example Vinegar) is not supported: its Wine process runs in the
  sandbox, out of the server's reach.
- Other platforms report that host capture is unavailable and return Studio's
  original result or error.

The returned image keeps the `simulate_mouse_input` coordinate contract: it is
resampled to the viewport's logical size, so image pixels are viewport pixels.
The response includes the capture `source` and, when applicable, the reason the
Studio fast path was unavailable. An explicit multiplayer client `instance_id`
selects that client rather than the first client in its group. Use the exact ID
returned by `get_connected_instances`.

The tool message states when the host path was used. Set
`ROBLOX_STUDIO_HOST_CAPTURE=0` to disable the fallback.

For the native Swift helper regression test on macOS, run `npm run build` then
`node tests/macos-capture-helper.mjs`. This compiles the shipped helper and checks
title matching without capturing a window or requiring Screen Recording access.

For the Windows selector regression, run `npm run build -w packages/core` then
`node tests/windows-capture-helper.mjs` on Windows or WSL with PowerShell interop.
It exercises the shipped selector with synthetic window entries, without
enumerating or capturing any real windows.

## Video recording

Roblox has no engine API that gives a plugin the bytes of a video.
`CaptureService:StartVideoCaptureAsync` reports `Success` in a Studio
playtest, but it never begins a capture: `CaptureBegan` and the
`onCaptureReady` callback never fire, and no file is written
(`tests/capture-service-video-probe.mjs`). `VideoCapture.FilePath` is readable
only by Roblox's own scripts in any case. So `capture_video` records the Studio
window on the MCP host instead:

- It needs Windows, WSL with Windows interop, or native Linux with an X server,
  plus FFmpeg. On Windows use FFmpeg 8.0 or newer with the `gfxcapture` source
  (Windows Graphics Capture), for example `winget install Gyan.FFmpeg`. The
  server runs `ffmpeg` from `PATH`, or the executable named by
  `ROBLOX_STUDIO_FFMPEG`.
- Under WSL it runs the Windows `ffmpeg.exe` through interop, because a Linux
  ffmpeg cannot see Windows windows. It uses `ffmpeg.exe` from `PATH`, or
  asks Windows PowerShell where `ffmpeg.exe` is when the server's `PATH` lacks
  the Windows directories. Video paths are passed to it in their
  `\\wsl.localhost` form, so recordings still land at the Linux path in the
  result. It encodes H.264 with `libx264` when available, then
  falls back to `h264_mf` or `mpeg4`.
- When `gfxcapture` is missing or cannot open the window, recording falls back
  to `gdigrab`. For example, a process started through secondary logon has no
  per-user capture service and fails with `0x80070424`. `gdigrab` copies the
  same client area through GDI. The result's `video.source` names the path
  used.
- On native Linux, where Studio runs under Wine, it records with FFmpeg 5.1 or
  newer and its `x11grab` device (included in most distribution builds, for
  example `sudo apt install ffmpeg`; older builds lack the options the
  recording uses, and the tool says so). It records the Studio window on the X
  display that the screenshot path found in the Studio process, with that
  display's `XAUTHORITY`; with several Studio windows on one display (a
  multiplayer test), it records the one that shows the viewport markers.
  `x11grab` copies the window's area of the screen, so any window that covers
  Studio, or part of it, appears in the recording. Keep Studio uncovered, fully
  on-screen, not minimized and the same size while it records: when FFmpeg can
  no longer read the window, the recording stops early and the tool reports a
  failure.
- Before recording, it locates the viewport with the same edge markers as the
  `capture_screenshot` host fallback. It grabs those markers through the same
  capture source as the recording, then removes them before recording starts.
  The crop matches the recorded frames at any DPI scale. During a playtest it
  records the client viewport.
- Windows Graphics Capture reads the composited window, so recording continues
  while Studio is behind other windows, but not while it is minimized. Studio
  draws about 15 fps in the background, so bring it to the front for smooth
  video.
- A device-simulator viewport must use Fit to Window scaling (or simulation
  must be stopped). Other scaling modes move the viewport once the markers are
  removed.
- When no capture source shows the four markers, the error lists the
  marker-coloured blobs it found, and the frame is saved as a PNG under
  `<temp>/robloxstudio-mcp/capture-diagnostics` (newest 5 kept).
- `action=record` blocks for up to 30 seconds. `action=start` records until
  `action=stop` or 5 minutes. Recordings without `output_path` go to
  `<temp>/robloxstudio-mcp/videos`. Only the newest 20 there are kept.
- Each result returns one JPEG storyboard of evenly spaced frames. Agents can
  inspect motion without a video decoder. `action=storyboard` re-samples a span
  of a saved video and needs only `ffmpeg`, on any platform.

`capture_video` reads the Studio window, so `ROBLOX_STUDIO_HOST_CAPTURE=0` also
disables it. The live regression `tests/capture-video.mjs` runs through
`node scripts/studio-test-profile.mjs run -- tests/run-all.mjs --managed --test capture-video.mjs`.
It needs an FFmpeg the Studio test account can read. Use one on that account's
`PATH`, or pass `ROBLOX_STUDIO_FFMPEG=C:\...\ffmpeg.exe` to the profile
launcher. Set `RSMCP_CAPTURE_VIDEO_OUTPUT_DIR` to a directory that account can
write to keep the recordings. The snapshot is deleted after a passing run.
Under the test account, recording uses `gdigrab`.

## Native Linux with Wine

On native Linux (not WSL) the server can launch and manage the Windows Studio
build running under Wine. Set:

- `ROBLOX_STUDIO_WINE_LAUNCHER` to an executable launcher script. Without it,
  `/health` reports `processIdentity.supported: false` on native Linux.
- `ROBLOX_STUDIO_EXE` to `RobloxStudioBeta.exe` inside the Wine prefix, unless
  every launch passes `studio_executable`. The file must exist.

The server runs the launcher as
`<launcher> <unix path to RobloxStudioBeta.exe> <Studio arguments...>`. The
launcher prepares the Wine environment (`WINEPREFIX`, display, and so on) and
must `exec` Wine on the executable as its last step, so Studio keeps the
launcher's PID:

```sh
#!/bin/sh
export WINEPREFIX="${WINEPREFIX:-$HOME/.wine}"
exe="$1"; shift
exec wine "$exe" "$@"
```

Before it stops a Studio it launched, the server also runs the bundled
`studio-credential-lock.exe` through the same launcher, with the `WINEPREFIX`
of the running Studio, to hold Studio's sign-in locks until Studio has exited;
otherwise a Studio stopped while refreshing its sign-in signs out every Studio
in the prefix. If the helper cannot run or cannot acquire the locks, the stop
fails and leaves Studio running.

Wrappers that start Studio in a new process, such as `proton run`, do not keep
the PID and are rejected. The same applies to launchers that run Wine inside a
sandbox with its own PID namespace, such as Flatpak, bubblewrap, or the Steam
runtime (pressure-vessel): the server must see Studio's PID in its own `/proc`.

The launch is held stopped until it is authorized; after that the gated process
must become `RobloxStudioBeta.exe` within 60 seconds or it is killed. A cold
start can be slower (the first launch starts `wineserver` and may update the
prefix, and x86 emulation adds more), so raise
`ROBLOX_STUDIO_WINE_START_TIMEOUT_MS` if launches time out. If the broker exits
while a launch is still held, the next broker that uses the same registry kills
the held process; nothing Windows-side ran in it.

Absolute paths among the Studio arguments are passed as `Z:\...` paths, so the
prefix must keep Wine's default `Z:` drive mapped to `/`. A launch's
`process_environment` is applied to the launcher, so a caller can pick the
prefix with `WINEPREFIX`.

The launcher's stdout and stderr go to a per-launch log in `wine-launches/`
inside the managed-instance registry directory
(`~/.local/state/robloxstudio-mcp/managed-instances/v1/` unless
`ROBLOXSTUDIO_MCP_MANAGED_INSTANCE_REGISTRY_DIR` is set). The newest 10 logs are
kept, and a failed launch includes the end of its log in the error. Wine keeps
writing to the log while Studio runs; set `WINEDEBUG=-all` in the launcher to
keep it small.

Studio processes are identified by `/proc` PID and start time, and only the
current user's processes are listed. The start time is converted to a UTC time
using a boot-time reference saved for each boot in the registry directory, so
identities still match after a broker restart even if the system clock was
stepped. `close` sends SIGTERM to that exact process, then SIGKILL if it is still
running. Sign-in settling before close is not available under Wine. Host window
capture works (see [Host window capture](#host-window-capture)).

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ROBLOX_STUDIO_HOST` | `127.0.0.1` | HTTP bridge bind address. |
| `ROBLOX_STUDIO_PORT` | `58741` | HTTP bridge port. |
| `ROBLOX_STUDIO_AUTH_TOKEN` | Auto-generated token file | Explicit shared secret that overrides the token file. |
| `ROBLOX_STUDIO_NO_AUTH` | Unset | Set to `1` or `true` to disable HTTP tool authentication. This is not recommended. |
| `ROBLOX_STUDIO_ALLOWED_ORIGINS` | None | Comma-separated browser origins allowed to call the HTTP API cross-origin. |
| `ROBLOX_STUDIO_HOST_CAPTURE` | Unset | Set to `0`, `false`, or `off` to disable the host window capture fallback for `capture_screenshot` and `capture_video`. |
| `ROBLOX_STUDIO_TEST_WINDOW_CLEANUP` | Unset | Set to `0`, `false`, or `off` to stop `multiplayer_playtest` and `manage_instance` `close` from finding and closing multiplayer test windows by process. See [Multiplayer test windows](#multiplayer-test-windows). |
| `ROBLOX_STUDIO_FFMPEG` | `ffmpeg` on `PATH` | FFmpeg executable used by `capture_video` (8.0+ on Windows, 5.1+ with `x11grab` on native Linux). See [Video recording](#video-recording). |
| `ROBLOX_OPEN_CLOUD_API_KEY` | None | Roblox Open Cloud key used by features such as audio preview, place version access, monetization, and experience settings. Required permissions depend on the tool. |
| `MCP_PLUGINS_DIR` | Platform Studio Plugins folder | Override the destination used by plugin installation. |
| `ROBLOX_STUDIO_EXE` | Auto-discovered on Windows, WSL, and macOS | Studio executable to launch. Required on native Linux with a Wine launcher, where it must be an existing `RobloxStudioBeta.exe` in the Wine prefix. |
| `ROBLOX_STUDIO_WINE_LAUNCHER` | Unset | Native Linux only: executable that `exec`s Wine on Studio. See [Native Linux with Wine](#native-linux-with-wine). |
| `ROBLOX_STUDIO_WINE_START_TIMEOUT_MS` | `60000` | Native Linux with Wine only: how long an authorized launch may take to become `RobloxStudioBeta.exe`, from 1 to 150000 ms. |
| `ROBLOX_STUDIO_MCP_RESPONSE_BUDGET_MS` | `25000` | Longest a playtest lifecycle call, `wait_until`, or runtime eval with explicit `timeout_s` waits before returning `state: "pending"` with a `requestId` for `get_request_status`. Range: 1000 to 3600000 ms. It also caps each `get_request_status` `wait_ms`, including bridge operations and `generate_model` jobs; a capped status reports `waitCappedMs`. Raise it if your MCP client allows longer calls. |
| `ROBLOX_STUDIO_BROKER_IDLE_EXIT_MS` | `600000` | How long the port owner keeps the Studio port unused after its MCP client goes away. `0` ends the server with its MCP client. See [When the MCP client goes away](#when-the-mcp-client-goes-away). |

Creator Store audio preview requires the `legacy-asset:manage` scope (Legacy
Assets → manage in the API key settings); `asset:read` alone returns 403. See
[Creator Store assets](creator-store-assets.md) for its download and validation
behavior.

`manage_monetization` needs `developer-product:read` and `developer-product:write`
for developer products, or `game-pass:read` and `game-pass:write` for game passes,
with the experience added to the key. Listing and reading need only the read
scope. Create and update need both: create first checks for an existing name,
and update reads the item back.

`manage_experience` needs the experience added to the key. Changing the title,
description, or server size needs `universe.place:write`. Changing voice chat,
private servers, devices, or social links needs `universe:write`. It cannot make
an experience public or private; change visibility in Creator Hub.
