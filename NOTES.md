# Build notes

How to use Secondo is in README.md. This file is for whoever changes it next.

## Name and look
- In music for four hands, the secondo is the second player at the same piano. The program was called Harness until version 0.4.0 (December 25, 2026).
- Version 0.5 looked like a piano: keys, red felt, Bodoni titles. The user found it ugly. Since 0.6 the look is plain, in the spirit of T3 Code and Devin: near-black or white, hairlines, the system font, one blue for what to press next. No code or artwork comes from either.
- The only other colours are the three AIs, and each has a mark too (`.swatch`), so colour is never the only sign: the real logos of Claude and Codex (`web/claude.svg`, `web/codex.svg`) and a purple diamond for a local model. The logos belong to Anthropic and OpenAI, and keep their own colours. They were checked for contrast and for colour-blind viewers on both themes. Amber and red are kept for warnings.
- The icon is two bars, the second a little lower. `mac/art.swift` draws it for the app and the disk image; `web/icon.svg` is the same for the page.
- The bundle id is `dev.secondo.app`. macOS ties permissions to it, so it should not change after a release.
- Claude Code must stay unmodified and may not be bundled, and the app must not offer a Claude sign-in of its own (code.claude.com/docs/en/legal-and-compliance). It starts the user's own `claude`, or passes it a key the user saved.

## Decisions
- No runtime dependencies. Node 22 strips the types; there is no build step.
- Every tool call goes through `src/tools.ts`. Claude Code runs with no tools of its own, Codex with its own turned off, in an empty folder and read only. They reach Secondo's tools over MCP (`src/mcp.ts`). The local model runs a loop of its own.
- Long tool calls are kept alive with a line every 10 seconds, so a question can wait for the user. Checked with Claude and Codex at five and a half minutes.
- Commands run under `sandbox-exec`, denying by default. `full_access` always asks. Stopping a command stops its whole process group, also after it ended.
- The agents' Chrome is driven over a pipe, so it opens no port. Its host rules block Secondo's own port and every site not allowed.
- Permission is asked before a browser or simulator call takes its turn, so a waiting question does not block the others.
- A simulator that is already on is never used: it belongs to someone else. Right after switching on, opening a page can time out, so it is tried again.
- Without saveContent, only the place of a change is kept (worktree, base commit). Orchestrator.restore reads the change from there again.
- The config file holds only what differs from the defaults. An old `local.url` becomes the first entry of `local.models`.

- There was a fourth agent, "OpenAI hosted", until 0.6. It was the same company and plan as Codex, so it became Codex. Old records with the agent `openai` are read as `codex` (`src/store.ts`).

## Limits, tokens and prices
- `src/limits.ts` asks `codex app-server` (`account/rateLimits/read`, `model/list`) and `claude -p /usage`. Neither spends tokens. Claude's answer is text for people, so `readClaudeUsage` may need work when its wording changes.
- `src/scan.ts` reads the logs of Claude Code and Codex in a worker thread, only when `countHistory` is on, and goes on where it stopped. Requests that Secondo made itself are in no log (Claude Code runs without saving its session, Codex with `--ephemeral`), so nothing counts twice.
- `src/prices.ts` is a list made by hand, with its date and sources. Check it when a model comes out. An unknown model gets no price, never a guess.

## Local models
- `src/models.ts` loads one at a time and only stops servers it started. For any other, `use` answers 409 with `inTheWay`, and the user decides.
- A server that is neither llama.cpp nor Muse Inference says nothing about memory, so it never counts as in the way.
- Muse Inference is recognised by `owned_by: "executorch"` in `/v1/models`. Left alone it thinks at its highest level and always picks the likeliest word, so `requestOptions` sets both. It sends exact timings only for answers that are not streamed, so its read speed is an estimate and its write speed is timed by Secondo.
- Muse Inference keeps a prompt cache that a request cannot turn off, and how fast it writes depends on the text. So its comparison gives both sides the same prompts and goes round twice.
- A paired benchmark needs about 10 pairs for a firm answer.

## Conversations
- `POST /api/projects {path}` validates and stores the real project path in `config.projects`; duplicates collapse. `DELETE /api/projects {path}` only removes that entry. Recent projects remain a separate list.
- Explicit `files` can be absolute or home-relative without a project. `checkedFile` is used again immediately before prompt reads and file tools, and follows links before checking secret names and private paths. `~/.secondo` and `~/Library` remain excluded by case-insensitive resolved path. Projectless readers get home-scoped read/list/search tools; writes still require a project unless full access was granted.
- `RunRequest.efforts` is validated and saved on the task. A delegate gets an explicit delegated `effort`, then `efforts[agent]`, then that agent's Settings default. The lead's own `effort` remains independent.
- A run belongs to a thread (`threadId`, the id of its first run). A follow-up is a new run whose context holds what was said before. Queue entries and pause reasons are stored in SQLite only with `saveContent`; every advancement revalidates permissions. Queue transitions are synchronous around root completion so a run can advance once. A worker's quiet notice is a note event on its lead's run; silence never cancels work.
- Changes from the thread that are not applied yet are committed on the new agent's branch before it starts. Its change is measured from there and lists them in `includes`, so `apply` can put them in first.
- What an agent says before a tool call can arrive after the call has begun. The orchestrator moves it ahead, so the feed reads in order.

## Your Mac: full access and the screen
- Both need `config.allow` as well as the run's own permission, and the permission is looked up again at every tool call, so turning one off works at once.
- With full access there is no worktree. `src/undo.ts` keeps each file as it was before the first change and as the agent left it. Undo is all or nothing, and refuses if a file changed since. Agents with full access run one at a time (`full:<rootId>`), so two never write the same files.
- `delete_file` moves to the Trash and never takes the home folder or a folder that holds it (`holdsHome`). Test that rule as the pure function, never by deleting.
- `mac/screen.swift` reads JSON lines and answers with text and a picture. The server starts it, so macOS counts it as part of whichever app started the server: Secondo, or the terminal. With ad-hoc signing a permission belongs to that one build.
- The helper tags its own events, so it can tell the user's mouse and keys from its own. Esc twice cancels the whole run.
- An agent on the screen could press Allow in Secondo's own window, so the helper refuses that window, and any browser tab that shows Secondo.
- Search goes through `codex exec` with web search on, or else `claude -p` with only WebSearch. Search engines' own pages turn away programs, and that is respected.
- `test/fakes/screen.mjs` stands in for the helper (`SECONDO_SCREEN`), so tests never move the real mouse.

## The interface
- `web/app.js` has the page and live updates, `work.js` the workspace, `composer.js` the message box, `usage.js` limits and tokens, `welcome.js` the first visit, `find.js` the search (⌘K), `log.js` the wording of steps. `part()` in `state.js` redraws only what changed, so selections and open parts survive.
- The place in a scrolling part belongs to the user. While agents work, use `keyed()` or `part()` there, never a plain `replaceChildren`: in WebKit that alone throws the scroll position back, and in Chrome a `focus()` afterwards does. `steady()` in `work.js` holds the workspace still, and following stops as soon as the user scrolls, until they are at the end again or press Follow.
- `timeline.js` draws who worked when, `projects.js` the list of folders, `queue.js` the messages that wait. The top of `queue.js` says what it expects of `/api/queue`. A server without `queue` in `/api/state` gets the page without one.
- `spinner()` and `beat()` in `dom.js` keep every working sign on one clock, so drawing one again does not restart it.
- Settings has a page for each part (`#/settings/agents`). `#/welcome` is the setup page. It shows by itself only when `welcomed` is false and there is no history.
- Nothing may wait for an animation frame to appear: a window in the background gets none.
- One mistake in any `web/*.js` stops the whole page, and the window stays on "Connecting to Secondo…" while the server answers normally. The tests and the type check do not read these files; `mac/build.sh` does, and refuses to build. To look by hand: `for f in web/*.js; do node --check $f; done`.

## The Mac app
- `mac/` is a plain WKWebView window around the same page. It uses a running server of the same version, replaces an idle one of another version, and stops only a server it started.
- The title bar lies over the page's top row and takes its clicks, so `Window.sendEvent` hands them to the page. The page asks to be dragged where it has no button.
- An app opened from the Finder has a bare PATH, so it asks the user's shell for theirs.
- `mac/layout.swift` writes the disk image's .DS_Store itself. Scripting the Finder would need a permission and flash windows.
- `SIGN_AS="Developer ID Application: ..." npm run app` signs with a certificate. A real release would also need the hardened runtime and notarization.
- Raise the version in package.json, src/server.ts and src/mcp.ts together. Otherwise a new app keeps using an old server.
- Provider models exposed by `/api/agents` need real provider IDs, `defaultModel`, per-model context windows and effort choices. Claude Code `--effort` accepts low, medium, high, xhigh and max; Codex `exec` has `--effort` too. For Claude's actual model when no override is set, use the model from `stream_event.message_start` and keep the last one seen.
- Codex's `--sandbox read-only` applies to its built-in command tools. Secondo disables those tools; only include the explicit note that Secondo can write when the task's granted permissions include write or full access.
- Local savings never guesses: keep OpenRouter's public catalog on disk with its fetch date and match family, version and size. A local entry may choose an OpenRouter ID with `openrouter`.
- An ad-hoc app signature has no stable TCC identity across rebuilds. Evidence from the installed app: `codesign -d -r-` reports `designated => cdhash H"4f9f67735e2b7a4f68521356971129358fee340f"`; the running server is its child Node process (PID 38444 under app PID 38436). Bundled Node keeps its upstream Developer ID signature, so it is not evidence that Secondo itself has a stable identity. The native app and screen helper should share a stable local signing identity; do not re-sign Node unless permission attribution testing proves it necessary, and preserve its JIT runtime entitlements if it ever must be signed.
- `src/screen.ts` must not probe `TCC.db`: macOS protects that database even with Full Disk Access. Its replacement probe opens and closes Mail's Envelope Index or Messages' `chat.db` without reading data. The command context could open Mail's index, so only a fresh app process can establish the actual app result. Permission changes need app re-open checks.
- `mac/certificate.sh` is intended to create the user's explicitly approved `Secondo Local Signing` identity in the login keychain, with private material in a 0700 temporary folder. On the current machine `security import` accepts the certificate but reports `Unknown format in import` for the PEM private key; empty-password PKCS#12 import also fails. No trust settings were changed. Resolve the supported private-key import format before relying on this identity. The build selects `SIGN_AS`, then the local identity if present, then warns and uses ad hoc.
- The native voice listener, floating Skydive panel, global shortcut, app permission relaunch controls, and stable-signature two-build check remain unfinished. These require AVAudioEngine/SFSpeechRecognizer event routing, panel lifecycle handling, and the Carbon hotkey registration in `mac/`; do not claim they were tested.
