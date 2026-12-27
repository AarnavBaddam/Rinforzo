# The phone connection

What the iPhone app and Secondo on the Mac say to each other. `src/remote.ts` answers, `src/projection.ts` decides what a phone gets to see, and `test/remote.test.ts` holds both to it. Change this file with them.

The example answers come from a real walk with `curl` against a temporary server with stand-in agents. Names, folders and what people and agents wrote were replaced by readable text, and the token and the code are made up.

## In short

- HTTPS only, TLS 1.2 or later, on port 4518 unless the user chose another. It is off until the user turns it on in Settings, under Phone.
- The Mac's certificate is self-signed. The app trusts that one certificate, by its pin, and nothing else.
- Everything but pairing needs `authorization: Bearer <token>`.
- Requests and answers are JSON, except the events. Times are milliseconds since 1970, or null.
- Anything that went wrong answers `{ "error": "..." }` in plain words, meant to be shown as it is.
- Ignore fields you do not know, and do not fail on a new value where this file lists several. The Mac may be newer than the app.

## Pairing

The Mac shows a QR code with this link. It can also be copied.

```
secondo://pair?v=1&name=Anna%E2%80%99s%20Mac&hosts=Annas-Mac.local,192.168.1.20,100.101.102.103&port=4518&pin=<64 hex>&code=<32 hex>
```

| Part | What it is |
|---|---|
| `v` | 1. Refuse a link with another number, and ask for a newer app. |
| `name` | The Mac's name, percent-encoded. |
| `hosts` | One or more, separated by commas: the `.local` name, then up to 6 addresses in the home network, then at most one in 100.64.0.0/10 (Tailscale and the like, which works away from home). |
| `port` | The same for all hosts. |
| `pin` | SHA-256 of the certificate in DER form, in lowercase hex. |
| `code` | Works once, for 10 minutes. A newer one replaces it, and 5 wrong tries end it. |

Try the hosts and use the first that answers with the right certificate. Keep all of them: another may work tomorrow. The addresses in the link are those of that moment, so a Mac that joins a private network later has to be paired again to tell the phone.

### Checking the certificate

The certificate names `secondo.local` and is signed by nobody the phone knows, so the normal check always fails. In `urlSession(_:didReceive:completionHandler:)`, for `NSURLAuthenticationMethodServerTrust`: take the first certificate of the chain, get its bytes with `SecCertificateCopyData`, hash them with SHA-256, and compare with the pin. The same: use `URLCredential(trust:)`. Anything else: cancel. Never fall back to the normal check, and never send the code or the token before this has passed.

The certificate lasts ten years. If the user's data folder is lost there is a new one, and every phone has to be paired again.

### POST /remote/pair

The only address without a token. Up to 8 KB.

```json
{ "code": "5d1f0c7e9a3b4826b0c4d7e2f1a69388", "name": "Anna’s iPhone" }
```

```json
{
  "token": "3f9c1e7a5b2d4860c8e1f3a7b9d2046e5c7a1b3d9f8e2c4061a7b5d3e9f0c2a4",
  "device": { "id": "a59be9f4ae56", "name": "Anna’s iPhone" },
  "mac": { "name": "Anna’s Mac", "version": "0.11.0" }
}
```

Keep the token in the Keychain, only for this device (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` or stricter). The Mac keeps only its hash and cannot show it again. `name` is cut at 60 characters, and is "iPhone" if there is none. A wrong, old or used code is 403.

## Errors

| Status | When |
|---|---|
| 400 | The request makes no sense, or cannot be done now. `error` says why. |
| 401 | No token, a wrong one, or the phone was removed on the Mac. Forget the token and ask the user to pair again. Any address answers this without a token, also one that does not exist. |
| 403 | Refused: a wrong code, full access that phones may not use, or a request with an `Origin`. |
| 404 | No such address, conversation, message or question. Questions and waiting messages come and go, so read the conversation again. |
| 413 | Larger than 1 MB. |
| 500 | It went wrong on the Mac. |
| 503 | Too many event streams are open. |

After 5 wrong tokens or codes from one address, each next wrong try is answered later: 250 ms, then twice as long each time, up to 8 seconds. A right token is never slowed down.

One address may have 24 connections open, all phones together 128. A phone may have 4 event streams: the oldest ends when there is one more.

## GET /remote/state

Everything for the first screen.

```json
{
  "version": "0.11.0",
  "mac": "Anna’s Mac",
  "busy": 1,
  "agents": {
    "claude": { "ok": true, "name": "Claude", "model": null, "detail": "Signed in through Claude Code" },
    "codex": { "ok": true, "name": "Codex", "model": "GPT-6 Luna", "detail": "Signed in through Codex" },
    "local": { "ok": false, "name": "Local model", "model": null, "detail": "Local model is not running at http://127.0.0.1:8080." }
  },
  "allow": { "full": false, "app": true },
  "projects": [{ "path": "/Users/anna/Projects/demo", "name": "demo" }],
  "defaults": { "mode": "team", "agent": "claude", "team": ["claude", "codex", "local"] },
  "threads": [
    {
      "id": "my4rgmamb90fe5f96a", "title": "Install the packages", "project": "demo", "state": "running", "agent": "claude", "model": "Opus 5.6",
      "updatedAt": 1798310199332, "startedAt": 1798310199263, "step": null, "workers": 0, "asks": 1, "queued": 1, "preview": ""
    },
    {
      "id": "my4rgjx23aa0327ea9", "title": "What is in a.txt?", "project": "demo", "state": "completed", "agent": "claude", "model": "Opus 5.6",
      "updatedAt": 1798310196347, "startedAt": 1798310196183, "step": { "done": 0, "total": 2, "now": "Ask Codex to read it" }, "workers": 0, "asks": 0, "queued": 0, "preview": "It holds one line: one."
    }
  ],
  "asks": [
    {
      "id": "d4b408fcf4", "threadId": "my4rgmamb90fe5f96a", "runId": "my4rgmamb90fe5f96a", "taskId": "my4rgmamb90fe5f96a", "agent": "claude", "kind": "command",
      "title": "Claude wants to run this", "text": "npm install", "reason": "Its reason: the tests need them. This runs outside the sandbox, with the same access as you.", "full": false, "mayAllow": true
    }
  ]
}
```

- `mac` is the name to show. It can change.
- `busy` is the number of conversations at work.
- `agents`: `model` is the one it uses if nothing else is chosen, or null when not known. Just after a start `detail` can be "Looking…" with `ok` false; a `state` event follows when it is known.
- `allow.full`: whether this phone may use full access at all. If not, do not offer it. `allow.app` is always true: there is no switch for it on the Mac.
- `threads`: the latest 60, by when their last message was sent, newest first. `state`, `agent`, `model` and `startedAt` are those of the latest run.
  - `state`: `queued` (waits for its turn), `running`, `completed`, `failed`, `cancelled` (the user stopped it) or `timed_out`.
  - `model` is a name if Secondo knows one, else the model's id, else null.
  - `step` is null without a plan. `now` is the first step that is not done, or null when all are. A lead can forget to cross off steps, so a completed run may have open ones.
  - `workers` counts those at work right now, `asks` the questions that wait, `queued` the messages that wait.
  - `preview`: the first 200 characters of the latest answer or remark, or `""`.
- `asks`: all that wait, from every conversation. See [Questions](#questions).

## GET /remote/threads/:id

One conversation. `:id` is its id, or that of any run in it.

```json
{
  "id": "my4rgjx23aa0327ea9",
  "title": "What is in a.txt?",
  "project": "demo",
  "access": "look",
  "mode": "team",
  "agent": "claude",
  "team": ["claude", "codex", "local"],
  "runs": [
    {
      "id": "my4rgjx23aa0327ea9", "prompt": "What is in a.txt?", "state": "completed", "agent": "claude", "model": "Opus 5.6",
      "createdAt": 1798310196182, "startedAt": 1798310196183, "endedAt": 1798310196347,
      "answer": "It holds one line: one.", "error": null, "limit": null,
      "plan": { "summary": "Have it read", "steps": [{ "text": "Ask Codex to read it", "done": false }, { "text": "Combine", "done": false }] },
      "workers": [
        {
          "id": "my4rgjyp571e23bb9b", "agent": "codex", "model": "gpt-6-luna", "title": "Look at a.txt", "role": "helper", "state": "completed",
          "startedAt": 1798310196241, "endedAt": 1798310196296, "waitsFor": null, "lastStep": null, "summary": "One line: one."
        }
      ],
      "feed": [
        { "id": "35", "at": 1798310196239, "agent": "claude", "worker": null, "kind": "message", "text": "Splitting this up." },
        { "id": "36", "at": 1798310196240, "agent": "claude", "worker": null, "kind": "step", "text": "Plan: Have it read" },
        { "id": "38", "at": 1798310196241, "agent": "claude", "worker": null, "kind": "note", "text": "Asked Codex: Look at a.txt" },
        { "id": "40", "at": 1798310196290, "agent": "codex", "worker": "my4rgjyp571e23bb9b", "kind": "tool", "text": "Read a.txt (1 line)" },
        { "id": "43", "at": 1798310196294, "agent": "codex", "worker": "my4rgjyp571e23bb9b", "kind": "message", "text": "Looking now." },
        { "id": "44", "at": 1798310196296, "agent": "codex", "worker": "my4rgjyp571e23bb9b", "kind": "note", "text": "Finished in 1 s" }
      ],
      "saved": true, "auto": false
    }
  ],
  "asks": [],
  "queue": [],
  "paused": null,
  "pausedBecause": null
}
```

- `access`: `look` (read only), `app` (commands, browser and simulators in a copy), `code` (the same, and change files in that copy) or `full` (everything on the Mac). It is that of the latest run, as are `mode` (`team` or `solo`), `agent` and `team` (empty for `solo`).
- `runs`: oldest first, one for each message. All of them are sent.
  - `answer` is Markdown. While it runs, it is what has been written so far.
  - `error` is why it failed, in plain words, or null.
  - `limit` is set when a plan's limit stopped it: `{ "agent": "claude", "resetsAt": 1798320000000, "resume": true }`. `resetsAt` can be null. `resume`: it goes on by itself after that time.
  - `plan` is null when there is none.
  - `waitsFor` of a worker is what it waits for while queued: `"local"` for its turn on the local model, `"full"` for another agent of the same team working on the real files, and null when it is not waiting on either. A cloud agent never waits for another chat, so it is never `"local"` for that reason.
  - `lastStep` of a worker is what it did last, up to 200 characters, and null once it is done. `summary` is its answer.
  - `saved` false: the user does not keep texts, and after a restart of Secondo they are gone. Then `prompt`, `answer` and the like are empty.
  - `auto` true: Secondo sent it by itself to go on after a limit. `prompt` is not from the user.
- `feed`: the latest 80 lines, oldest first. `id` is a string, unique in the feed, and stays the same. `worker` is the id of the worker it is about, null for the lead or the only agent. `kind`:
  - `message`: a remark on the way.
  - `tool`: something it did.
  - `step`: its plan, or a step that is finished.
  - `note`: anything else, such as a question, an answer to one or a change to the files.
  - `told`: a message it got while at work. With `worker` null it is from the user, to be drawn like a message of theirs. With a worker it is from the lead.
  - `replied`: the agent answered a question the user asked while it worked, as a `message` line with its text. The `answer_user` tool call itself is hidden, as `ask_user` is. Phones do not ask questions themselves; `ask` is not passed through.
- `queue`: messages that wait, in the order they go out: `{ "id": "my4rgnhl5ffaf20cfa", "prompt": "Then run the tests", "sending": false }`. `sending` true: it goes to the agent at its next step.
- `paused` is null, or why the queue does not go on by itself: `stopped`, `failed`, `restarted`, `limit` (goes on after it) or `blocked`. `pausedBecause` says it in a sentence.
- Each text is cut at 20,000 characters, with `[cut: N more characters]` on a line of its own at the end.

What the Mac takes out of all texts: places in Secondo's own folder, saved API keys, and Secondo's inner markers.

## Questions

In `asks` of the state and of a conversation:

- `kind`: `command` (wants to run `text`), `site` (wants to open `text`) or `question` (asks `text`).
- `title` is a heading, such as "Claude wants to run this". `reason` is why, or null. Show `text` whole before the user says yes: a command runs on the Mac as it stands there.
- `full`: the conversation has full access or uses the screen of the Mac.
- `mayAllow` false: this phone can only say no. Offer No and Stop, and say that yes takes the Mac.
- `taskId` is who asks: the run itself or one of its workers.

### POST /remote/asks/:id

```json
{ "allowed": false, "text": "not today" }
```

```json
{ "sent": true, "note": null }
```

- `command` and `site` need `allowed`. With no, `text` tells the agent why.
- `question` takes its answer in `text`. `{ "allowed": false }` without a text leaves it to the agent.
- With `mayAllow` false, `{ "allowed": false }` always works. Its `text` is not passed on, since words could steer an agent with full access; `note` then says so, to show to the user. Anything else is 403.

## Sending messages

### POST /remote/runs

```json
{ "prompt": "What is in a.txt?", "projectPath": "/Users/anna/Projects/demo" }
```

```json
{ "threadId": "my4rgjx23aa0327ea9", "runId": "my4rgjx23aa0327ea9", "queued": false }
```

| Field | What it is |
|---|---|
| `prompt` | Needed. |
| `threadId` | The conversation to go on with. Without it, a new one. |
| `mode` | `team` or `solo`. |
| `agent` | `claude`, `codex` or `local`: who leads, or who works alone. |
| `team` | A list of those three, for `team`. |
| `projectPath` | Exactly a `path` from `projects`. A conversation stays in its project. |
| `access` | `look`, `app`, `code` or `full`. `app` and `code` need a project. |

What is left out comes from the conversation's latest run. For a new one it is `defaults`, no project, and `look`. The model stays the same as long as the agent does; a phone cannot choose one.

If the conversation is at work, the message waits in its queue:

```json
{ "threadId": "my4rgmamb90fe5f96a", "runId": null, "queued": true }
```

Send a message only once. If the connection broke before the answer came, read the conversation before trying again, or it may run twice.

### POST /remote/runs/:id/stop

Stops the run and all its workers. Always allowed. False: it was over already.

```json
{ "stopped": true }
```

### POST /remote/queue/:id/now

Hands a waiting message to the agent at its next step, without interrupting it. True: it is on its way, and stays in `queue` with `sending` until it arrived. False: nothing was at work, so it went out as the next message.

```json
{ "sending": true }
```

### DELETE /remote/queue/:id

Takes a waiting message back. 400 if it is reaching the agent that moment.

```json
{ "deleted": true }
```

### POST /remote/queue/resume

With `{ "threadId": "..." }`. Lets a paused queue go on. 400 if nothing waits or the conversation is at work.

```json
{ "resumed": true }
```

## Full access

A phone may use it only when two switches on the Mac are on: "Full access" under Permissions and "Phones may use full access" under Phone. `allow.full` says whether both are. Without them this is 403, and `error` says where to allow it:

- `access: "full"`, also when it would be taken over from the conversation. Sending the same message with a lower `access` works.
- Send now into a conversation at work with full access, and sending or resuming a message that was written on the Mac with full access.
- Saying yes to a question of such a run, or answering it in words.

```json
{ "error": "Phones may not use full access. To allow it, open Settings in Secondo on your Mac and turn on “Full access” under Permissions and “Phones may use full access” under Phone." }
```

Saying no and stopping always work. If the user takes the yes back, an agent that a phone started loses full access at its next step.

A phone never starts anything that uses the screen of the Mac. It is left out when a conversation is continued, and a waiting message that uses it can only be sent on the Mac.

## GET /remote/events

`text/event-stream`, open until one side ends it.

```
: hello

data: {"type":"state"}

data: {"type":"changed","threadId":"my4rgjx23aa0327ea9"}

: still here
```

- `changed`: something in that conversation is new. Read it again if it is on the screen, and the state for its row in the list. A conversation that was deleted answers 404.
- `state`: something else in the state is new, such as the projects, the agents or the switches.
- About one conversation, and about the state, at most one event a second. The last change is always told.
- A line that begins with `:` is a sign of life, every 15 seconds. After 40 seconds without one, connect again.
- Nothing is repeated for a phone that was away. Connect first, then read the state, and do the same after each reconnect.
- When the phone is removed or the connection is turned off, the stream breaks off at once. A new try then gets 401, or no connection.

`URLSession.bytes(for:)` fits. The default timeout of 60 seconds between bytes is longer than the 15 seconds here. iOS stops the stream when the app goes to the background, so open it again when it comes back.

## What a phone cannot reach

Settings, keys, setup, Git, reviewing and applying changes, local model control, quitting Secondo, the agents' tools and the web page. They are on another server that answers only the Mac itself. Here the list above is all there is, and everything else is 404.

## On the Mac itself

For the settings page and `secondo phone`, on `http://127.0.0.1:4517`. A phone cannot reach these.

`GET /api/remote`: `hosts` as in the link, `away` whether one of them works away from home, `error` why it does not run.

```json
{
  "enabled": true, "port": 4518, "running": true, "error": null, "name": "Anna’s Mac", "hosts": ["Annas-Mac.local", "192.168.1.20"], "away": false, "full": false,
  "devices": [{ "id": "a59be9f4ae56", "name": "Anna’s iPhone", "added": 1798310194021, "lastSeen": 1798310213377 }]
}
```

`POST /api/remote/pair`: a new link, and the QR code for it as an SVG. 400 while the connection is off.

```json
{ "link": "secondo://pair?v=1&name=…&hosts=…&port=4518&pin=…&code=…", "qr": "<svg …>…</svg>", "expiresAt": 1798310794021 }
```

`DELETE /api/remote/devices/:id`: `{ "deleted": true }`. The phone's requests and streams end at once.

The settings are `remote.enabled` (false), `remote.port` (4518) and `remote.full` (false).
