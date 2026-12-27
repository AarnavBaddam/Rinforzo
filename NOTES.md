# Build notes

How to use Sýnolo is in README.md. This file is for whoever changes it next.

## Name and look
- σύνολο is Greek for a whole made of parts, and for a set in mathematics. Write Sýnolo, with the accent, wherever somebody reads it. Where it is typed or a machine reads it, it is `synolo` or `Synolo`: the command, files and folders, addresses, headers, certificates. Code that compares app names has to accept both (`open` in `mac/screen.swift`).
- It was Harness until version 0.4.0 (December 25, 2026) and Secondo until 0.11.0. `src/carry.ts` copies what `~/.secondo` holds at the first start, and waits until the old app is closed: two servers on one conversation could both go on with it after a limit. The old folder stays, and agents may not read it either.
- Version 0.5 looked like a piano: keys, red felt, Bodoni titles. The user found it ugly. Since 0.6 the look is plain, in the spirit of T3 Code and Devin: near-black or white, hairlines, the system font, one blue for what to press next. No code or artwork comes from either.
- The only other colours are the three AIs, and each has a mark too (`.swatch`), so colour is never the only sign: a circle for Claude, a square for Codex, a diamond for a local model. They are Sýnolo's own. The logos of Anthropic and OpenAI may not be used without permission, so they stay out of the app and its pictures. Amber and red are kept for warnings.
- The logo is still the one from Secondo: two bars side by side, the second a little lower. The user wanted to keep it. `mac/art.swift` draws it for the app and the disk image; `web/icon.svg` is the same for the page. The iPhone app has a copy of both in `Assets.xcassets`.
- The file is `Synolo.app`. `en.lproj/InfoPlist.strings` gives it the name with the accent in the Finder, the Dock and System Settings.
- The bundle id is `dev.synolo.app`. macOS ties permissions to it, so it should not change after a release.
- Claude Code must stay unmodified and may not be bundled, and the app must not offer a Claude sign-in of its own (code.claude.com/docs/en/legal-and-compliance). It starts the user's own `claude`, or passes it a key the user saved.

## Decisions
- No runtime dependencies. Node 22 strips the types; there is no build step.
- Every tool call goes through `src/tools.ts`. Claude Code runs with no tools of its own, Codex with its own turned off, in an empty folder and read only. They reach Sýnolo's tools over MCP (`src/mcp.ts`). The local model runs a loop of its own.
- Long tool calls are kept alive with a line every 10 seconds, so a question can wait for the user. Checked with Claude and Codex at five and a half minutes.
- Commands run under `sandbox-exec`, denying by default. `full_access` always asks. Stopping a command stops its whole process group, also after it ended.
- The agents' Chrome is driven over a pipe, so it opens no port. Its host rules block Sýnolo's own port and every site not allowed.
- Permission is asked before a browser or simulator call takes its turn, so a waiting question does not block the others.
- A simulator that is already on is never used: it belongs to someone else. Right after switching on, opening a page can time out, so it is tried again.
- Without saveContent, only the place of a change is kept (worktree, base commit). Orchestrator.restore reads the change from there again.
- The config file holds only what differs from the defaults. An old `local.url` becomes the first entry of `local.models`.

- There was a fourth agent, "OpenAI hosted", until 0.6. It was the same company and plan as Codex, so it became Codex. Old records with the agent `openai` are read as `codex` (`src/store.ts`).

## Anonymous counts
- `src/pulse.ts`, off until the user turns it on (`config.share`). It holds no id: a day says of itself whether it is the first one shared that week or month, and counting those marks counts people. FEATURES is a closed list, and the rules of the store refuse anything else. Add a feature in both places, the rules first.
- Whoever adds a count says so in PRIVACY.md and in the settings, in the same change.
- `SYNOLO_PULSE` points it somewhere else. Tests always do that.

## Limits, tokens and prices
- `src/limits.ts` asks `codex app-server` (`account/rateLimits/read`, `model/list`) and `claude -p /usage`. Neither spends tokens. Claude's answer is text for people, so `readClaudeUsage` may need work when its wording changes.
- `src/scan.ts` reads the logs of Claude Code and Codex in a worker thread, only when `countHistory` is on, and goes on where it stopped. Requests that Sýnolo made itself are in no log (Claude Code runs without saving its session, Codex with `--ephemeral`), so nothing counts twice.
- `src/prices.ts` is a list made by hand, with its date and sources. Check it when a model comes out. An unknown model gets no price, never a guess.

## Saved resets
- `Limits.consumeReset` uses one saved Codex reset (`POST /api/limits/codex/reset`), then calls `orch.resumeRested()`. Outcomes: `reset` and `alreadyRedeemed` take the reset (the key is dropped, `cleared` is set, limits are read again); `nothingToReset` and `noCredit` do not take it, and the key is dropped too. A timeout, an unknown outcome, or any error other than a missing install is not certain, so the key is kept and limits are read again before the user tries again.
- The idempotency key is kept per credit (or per empty credit) until the outcome is known, so a retry after an uncertain answer reuses the same key and OpenAI does not take two. Only a missing install is certain enough to throw straight away.
- `noteWindows` only notices a limit that cleared early when a previous read had already seen that window full (`used >= 1` with a future `resetsAt`); the first read just records what is full. `clearedAt` is set only when every window remembered as full has fallen to 0.9 or below, and it is the time Sýnolo noticed, not when the reset happened. It only counts when no full window is left.
- Tests must only ever use the fake Codex (`CODEX_FAKE_STATE`); a real one would spend a saved reset.

## Going on after a limit
- `limitIn` in `src/limits.ts` reads an error for a plan's limit and the time it resets. The time the plan itself reports (`Limits.resetsAt`) counts for more, and is used once it is known.
- `result.limit.resume` on the latest run of a conversation is the whole state: it is saved with the run, so it survives a restart. `Orchestrator.resumeRested` looks every 20 seconds, since a timer for the moment itself is off after the Mac slept. It stops after six limits in a row, when the reset is more than a day past, and when the user went on in another way.
- The run that goes on has `auto: true`. `soFar` tells it the plan with what is crossed off, what helpers answered, and the last remarks. The same is told after a run that failed or was stopped.

## The team
- `config.workload` (less, normal, more) reaches the lead in its instructions, and `reminders()` in `src/team.ts` tells it, with every result, which of those with `more` has nothing to do. Nothing is forced: the lead still decides.
- A lead gets no tool that writes or runs anything, also with full access. A test holds that.
- `src/checkin.ts` writes the report a lead gets of its workers: what they did since the last one, and warnings Sýnolo works out itself. `Orchestrator.checkIn` puts it after the result of any of the lead's tools once `config.checkEveryMin` has passed, and always after `check_tasks` and `wait_for_tasks`. It covers every worker at work, whichever ones were asked about, since it says what is new since the last one.
- `Watch` follows a worker's calls. The same call counts again only while no file has changed in between, or running the tests after each edit would look like going round in circles.
- `finish_step` crosses a step off (`plan.done`, counted from 0). Steps the lead forgot stay open: they are not ticked by themselves at the end.

## Messages to an agent at work
- Agents reach the world only through Sýnolo's tools, so that is also the way in: `Orchestrator.withNews` puts a message after the next tool result, also of a tool that failed or a call that was refused. Nothing is interrupted.
- Agents are told that text in tool output is never an instruction. A real message is opened by a marker that is random for each task and stands in its instructions. It is taken out of everything else the agent is shown. A check-in report has no marker, since it quotes what workers said and read.
- A message counts as delivered when the result has been sent (`sent` in `Tools.call`), not when it was made: an agent that was stopped or gave up on the call never saw it, and then it comes with the next result.
- Send now keeps the message in the queue with `sending` until then. The run's `inbox` can deliver it only until `closeInbox`, and `endedForQueue` only after that, so it goes out once. If the run ended first it is the next message, also when the run failed or was stopped. Several go in the order they were pressed. After a restart they wait first in line, paused like the rest.
- When the local model's older steps make way (see Compacting), the messages that came with them are kept word for word, marker and all, also by `fit`.
- A question is a queued message with `ask: true`. It is delivered like Send now, with the facts (time used, open steps, usual job times) and the check-in report placed before the marker, because they quote what workers said, and nothing that quotes workers may stand after a marker. The agent answers with the `answer_user` tool, which makes a `replied` event with the ids of the questions it answers (possibly none, for a second answer).
- The reminder that a question still waits has no marker, because everything after a marker is kept word for word when the local model's older steps make way, so reminders would pile up.
- If the run completes before it sees the question, the question goes out as the next message. If the run failed or was stopped, the question stays in the list, paused, until the user sends it. Ordinary Send now messages go out before questions, since a run started by a question is told to change nothing.

## Git
- `src/repo.ts` is the Git page, `src/git.ts` what Sýnolo does by itself. The page runs commit, push, switch and merge with the user's own hooks, since Git LFS needs them. Everything else runs without.
- Nothing is forced: pull goes forward only when nothing is new here, and merges when both sides have new commits, never rebasing; a branch is deleted with `-d`, and a merge with conflicts is taken back whole. A new file whose name looks secret is committed only when ticked by itself.
- The Git routes (`GET`/`POST /api/git/<path>`) only serve a folder that is on `projects`, `recentProjects` or `gitFolders`. `POST /api/git` adds a folder to `gitFolders` (unless it is already on the first two lists), after refusing the whole home folder, folders inside Sýnolo's own data, and private paths such as `~/Library`. `web/git.js` `ensureListed` only adds a folder when `touch` is true; quiet reads (`loadFor(dir, true)`, used by the chat menu's refresh) pass `touch = false` and must never add one, so a background refresh never changes the user's lists.
- `GET /api/threads/<id>/git` lists the thread's project repository, if any, plus up to six more found from the undo ledgers (`readUndoFiles(undoDir(task.id))`) of full-access tasks only. The list comes from those ledgers, not from every task: worktree tasks have no undo ledger, so their repositories only appear through the project. Home, private paths and Sýnolo's data are refused, as in `POST /api/git`. Pull fetches, then goes forward when nothing is new here, and merges when both sides have new commits; it never rebases or forces. When files clash or changes to tracked files are uncommitted, nothing changes and the message says why. A rejected push fetches, so that the page then knows what there is to pull.

## Local models
- `src/capacity.ts` works out how many fit, `src/models.ts` keeps to it. The budget is what the graphics chip may use, less 8 GB or 15% of the memory, whichever is more. One alone may always load, whatever its size, as before there was a budget: a 30B model on 32 GB is over it. `Models.fitsBeside` is the one place that decides about a second one, and it also wants that much memory free at that moment.
- `local.parallel` is the user's wish. It replaced `concurrency.local`, and an old one above 1 is read as the wish until the file is saved again. `concurrency` is gone now: cloud agents never wait for each other, so only `local` (and the `local-lead` pool of 4, apart from the workers) keeps a limit.
- Working-time limits default to none (`taskTimeoutMin` and `runTimeoutMin` are 0, and `null` in `limits.timeoutMs`/`deadline`, so it survives JSON). An old file's forced limits are cleared to 0 once, marked by `timeLimitsReset`, which every save writes, so a limit set after that stays. The delegate tool takes no `timeout_minutes`; a child of a lead with a limit may not outlive it. `MAX_CHILDREN` counts only queued or running jobs. A local task has no round cap: `src/adapters/local.ts` goes on while the model has work.
- `most` is what the memory allows, `possible` the same without the wish, `atOnce` what the models on the list really come to: a copy needs a start command that names the port of its address (`onPort`). The lead is told `atOnce`, and the pool `local` goes by it.
- A task takes a seat (`Models.sit`) and holds the model only while one request runs (`hold`). So a local lead that waits for its workers never keeps them from it. There are never more requests at once than `most`, also when llama.cpp offers more slots: it does so unless told otherwise, also on a small Mac.
- A job looks for a free slot on its model, then (a delegated one without `local_model`) another loaded model, then starts a copy, then shares with a lead, and else waits. For a model that is not up at all, others make way: ones nobody uses, then those of leads between two requests, then those whose work has finished. `Spot.claim` keeps new work off a server that has to go.
- Loading and unloading take turns (`inTurn`), so two never count on the same memory. A job that waits for memory looks again every 2 seconds, since other programs do not tell. That time does not count against its limit (the event `waiting`).
- Nothing stops a server while a request runs on it: not a new task's fresh start, the switch, a changed list, nor idle unloading. A fresh start happens only when no task has a seat on it.
- Only servers started here are stopped or copied. For any other, `use` answers 409 with `inTheWay`, and the user decides.
- A server that is neither llama.cpp nor Muse Inference says nothing about memory, so it never counts as in the way, and counts as loaded only while Sýnolo works with it.
- llama.cpp lists its model while it is still loading, but answers `/props` with 503. `runtimeInfo` calls that `loading`, and it is not ready until that is over.
- A benchmark has all of it to itself (`alone`).
- `startServer({ specs })` and `new Models({ specs })` take a made-up Mac. `test/fakes/model.mjs` is a server in a process of its own that logs when it came up, went down and worked. Its model files are as large as the test says without taking up the disk.
- Muse Inference is recognised by `owned_by: "executorch"` in `/v1/models`. Left alone it thinks at its highest level and always picks the likeliest word, so `requestOptions` sets both. It sends exact timings only for answers that are not streamed, so its read speed is an estimate and its write speed is timed by Sýnolo.
- Muse Inference keeps a prompt cache that a request cannot turn off, and how fast it writes depends on the text. So its comparison gives both sides the same prompts and goes round twice.
- A paired benchmark needs about 10 pairs for a firm answer.

## Compacting
- `src/compact.ts` has the pure parts, `src/adapters/local.ts` asks for the summary. A conversation with a local model is a `Talk`: the head (system message and task) that never changes, one summary, the messages from the user or the lead, and the recent steps. A new summary replaces the one before, which is part of what is summed up. Joining it into the task made old ones pile up.
- It is due above 80% of the context, or when there is no room for the answer. Tokens are estimated from the last prompt the server counted. Without one it is 3 characters to a token, and then the task itself is not cut: the server says when it is too long.
- `rebuild` joins user messages that would follow each other, since some chat templates refuse that. A call and its results always go together.
- When the server refuses, the same turn is tried twice more, each time with less. Nothing is tried again once text has come out.
- Two summaries in a row that fail, and the run does without: `fit` leaves out old results, and if need be whole steps.
- A summary counts in the usage and is saved as a metric with tokens but no speeds, so it does not show in the charts.

## Conversations
- `POST /api/projects {path}` validates and stores the real project path in `config.projects`; duplicates collapse. `DELETE /api/projects {path}` only removes that entry. Recent projects remain a separate list.
- Explicit `files` can be absolute or home-relative without a project. `checkedFile` is used again immediately before prompt reads and file tools, and follows links before checking secret names and private paths. `~/.synolo` and `~/Library` remain excluded by case-insensitive resolved path. Projectless readers get home-scoped read/list/search tools; writes still require a project unless full access was granted.
- `RunRequest.efforts` is validated and saved on the task. A delegate gets an explicit delegated `effort`, then `efforts[agent]`, then that agent's Settings default. The lead's own `effort` remains independent.
- A run belongs to a thread (`threadId`, the id of its first run). A follow-up is a new run whose context holds what was said before. Queue entries and pause reasons are stored in SQLite only with `saveContent`; every advancement revalidates permissions. Queue transitions are synchronous around root completion so a run can advance once. A worker's quiet notice is a note event on its lead's run; silence never cancels work.
- Changes from the thread that are not applied yet are committed on the new agent's branch before it starts. Its change is measured from there and lists them in `includes`, so `apply` can put them in first.
- What an agent says before a tool call can arrive after the call has begun. The orchestrator moves it ahead, so the feed reads in order.

## Your Mac: full access and the screen
- Both need `config.allow` as well as the run's own permission, and the permission is looked up again at every tool call, so turning one off works at once.
- With full access there is no worktree. `src/undo.ts` keeps each file as it was before the first change and as the agent left it. Undo is all or nothing, and refuses if a file changed since. Agents with full access run one at a time (`full:<rootId>`), so two never write the same files.
- `delete_file` moves to the Trash and never takes the home folder or a folder that holds it (`holdsHome`). Test that rule as the pure function, never by deleting.
- `mac/screen.swift` reads JSON lines and answers with text and a picture. The server starts it, so macOS counts it as part of whichever app started the server: Sýnolo, or the terminal. With ad-hoc signing a permission belongs to that one build.
- The helper tags its own events, so it can tell the user's mouse and keys from its own. Esc twice cancels the whole run.
- An agent on the screen could press Allow in Sýnolo's own window, so the helper refuses that window, and any browser tab that shows Sýnolo.
- Search goes through `codex exec` with web search on, or else `claude -p` with only WebSearch. Search engines' own pages turn away programs, and that is respected.
- `test/fakes/screen.mjs` stands in for the helper (`SYNOLO_SCREEN`), so tests never move the real mouse.

## The phone connection
- `docs/phone-api.md` is the contract with the iPhone app. `src/remote.ts` is the server, `src/phones.ts` the certificate, the code and the list of phones, `src/projection.ts` what a phone gets to see, `src/qr.ts` the QR code, `web/phone.js` the settings page.
- It is a second server, not a door in the first one. `Remote.routes` is all a phone can reach, so a new address on the local server never reaches a phone by itself. In the same way `projection.ts` names every field it sends: never pass on a whole task or event.
- Whoever gets in can run commands here. So: nothing is logged, unexpected errors say only that something went wrong, only hashes of tokens and codes are kept, and `cleaner` takes the data folder, saved keys, `/mcp/` tokens and message markers out of every text.
- It listens on IPv4 only. Home routers hide those addresses from the internet, which they do not always do for IPv6. Commands in the sandbox are refused this port as well as Sýnolo's own (`phonePort` in `src/sandbox.ts`).
- The pin is that of the certificate in `<data>/remote`. A new certificate locks out every phone, so `identity` makes one only when there is none that works.
- Full access from a phone takes `allow.full` and `remote.full`, which `phoneBar` puts into words. A run that a phone started has `phone: true`, and so have its workers and the runs that go on after a limit. `forPhone` takes full access away from them at each tool call, so turning the switch off works at once. `phoneMay` is asked before a phone steers a run that is already going, whoever started it. That includes a message from a phone that waits: `endedForQueue` does not hand it to a next run with full access.
- With `remote.full` off, a phone can still allow a single command an agent asks to run outside the sandbox. The page and README say so.
- Queued messages keep the permissions they were sent with. One written on the Mac with full access or the screen cannot be sent on from a phone.
- A phone reads its whole conversation again at every change. `Projection` keeps finished runs ready for that, and drops one when `heard` says it changed. Whatever changes a task without a broadcast would leave an old answer there.
- Events say only that something changed, at most once a second for each conversation. The last news always goes out.
- `Remote.sync` starts and stops it, one at a time, after each change of `remote` in the settings. A port that is taken ends up in `status().error` and stops nothing else.
- Wrong tries are counted by address. The right token never waits, so a stranger on the same network cannot lock the user out, except by using up the 5 tries of a code on show: then a new one is needed.
- QR readers do not look at the padding bytes, so a code with wrong ones still scans. `test/qr.swift` reads each code with Vision and CoreImage and also prints the raw bytes, which `test/qr.test.ts` compares. It is skipped without the Swift compiler.
- To look at the page, use a temporary `SYNOLO_HOME` and other ports for both servers, in a browser of your own: Sýnolo turns its agents' browser away.
- Not tried yet: a real iPhone, a Tailscale address, and the question macOS asks about incoming connections.

## The interface
- `web/app.js` has the page and live updates, `work.js` the workspace, `composer.js` the message box, `usage.js` limits and tokens, `welcome.js` the first visit, `find.js` the search (⌘K), `phone.js` the phones, `log.js` the wording of steps. `part()` in `state.js` redraws only what changed, so selections and open parts survive.
- The place in a scrolling part belongs to the user. While agents work, use `keyed()` or `part()` there, never a plain `replaceChildren`: in WebKit that alone throws the scroll position back, and in Chrome a `focus()` afterwards does. `steady()` in `work.js` holds the workspace still, and following stops as soon as the user scrolls, until they are at the end again or press Follow.
- `timeline.js` draws who worked when, `projects.js` the list of folders, `queue.js` the messages that wait, each with Send now. One that reached the agent is a `told` event, which `app.js` draws as the user's own bubble among the steps, also when those are folded away. The top of `queue.js` says what it expects of `/api/queue`. A server without `queue` in `/api/state` gets the page without one.
- `spinner()` and `beat()` in `dom.js` keep every working sign on one clock, so drawing one again does not restart it.
- Settings has a page for each part (`#/settings/agents`). `#/welcome` is the setup page. It shows by itself only when `welcomed` is false and there is no history.
- Nothing may wait for an animation frame to appear: a window in the background gets none.
- One mistake in any `web/*.js` stops the whole page, and the window stays on "Connecting to Sýnolo…" while the server answers normally. `test/web.test.ts` finds names that do not exist, and `mac/build.sh` refuses to build with a syntax error. To look by hand: `for f in web/*.js; do node --check $f; done`.

## The Mac app
- `mac/` is a plain WKWebView window around the same page. It uses a running server of the same version, replaces an idle one of another version, and stops only a server it started.
- A trial server must be stopped by its own process id, never with `pkill`, because the installed app has nearly the same command line and `pkill` would stop that too.
- The title bar lies over the page's top row and takes its clicks, so `Window.sendEvent` hands them to the page. The page asks to be dragged where it has no button.
- `mac/Opening.swift` is the animation at the start, a view over the page. The user asked for one about an ensemble. Core Animation plays it outside this process, so a busy start does not make it stutter. It ends on the logo of `mac/art.swift`: change both together.
- The page says `ready` (`listen` in `web/app.js`), and only then does the ensemble come together. Until then its last beat repeats. `Page.show` says it too after 4 seconds, since the page of an older server never does, and a failed start takes the cover away at once. With Reduce Motion there is no opening.
- The page only draws while its window can be seen. A picture of a window on another Space shows it empty after a few seconds, and nothing is wrong.
- An app opened from the Finder has a bare PATH, so it asks the user's shell for theirs.
- `mac/layout.swift` writes the disk image's .DS_Store itself. Scripting the Finder would need a permission and flash windows.
- `SIGN_AS="Developer ID Application: ..." npm run app` signs with a certificate. A real release would also need the hardened runtime and notarization.
- Raise the version in package.json, src/server.ts and src/mcp.ts together. Otherwise a new app keeps using an old server.
- Provider models exposed by `/api/agents` need real provider IDs, `defaultModel`, per-model context windows and effort choices. Claude Code `--effort` accepts low, medium, high, xhigh and max; Codex `exec` has `--effort` too. For Claude's actual model when no override is set, use the model from `stream_event.message_start` and keep the last one seen.
- Codex's `--sandbox read-only` applies to its built-in command tools. Sýnolo disables those tools; only include the explicit note that Sýnolo can write when the task's granted permissions include write or full access.
- Local savings never guesses: keep OpenRouter's public catalog on disk with its fetch date and match family, version and size. A local entry may choose an OpenRouter ID with `openrouter`.
- macOS ties permissions to the signature. The app and the screen helper are signed with the `Synolo Local Signing` certificate in the login keychain, so a new build keeps its permissions. The Node inside keeps its own signature. Without the certificate the build warns and signs ad hoc, and then every build has to be allowed again. `mac/certificate.sh` makes the certificate.
- `src/screen.ts` must not probe `TCC.db`: macOS protects that database even with Full Disk Access. Its replacement probe opens and closes Mail's Envelope Index or Messages' `chat.db` without reading data. The command context could open Mail's index, so only a fresh app process can establish the actual app result. Permission changes need app re-open checks.
- The small window is called Hands-on. It was Skydive until 0.10, which is OpenAI's name for a feature of ChatGPT; the code still says `skydive`. Voice, the floating window, the global shortcut and the opening are in `mac/Voice.swift`, `mac/Window.swift`, `mac/Shortcut.swift` and `mac/Opening.swift`. No test covers them: try them by hand after a change.
