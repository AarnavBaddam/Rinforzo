# Sýnolo

A Mac app that puts Claude, Codex and a model on your own Mac in one window. Talk to one of them, or let them work together on one task. You see what each is doing, and if you allow it they can use your files, your screen, your mouse and your keyboard.

![A task in Sýnolo: Claude leads, and a local model does the work](docs/app.png)

It also shows how much of your Claude and ChatGPT plans is left, and how many tokens you have used, by day and by model, with what they would cost at API prices.

The name: σύνολο (say SEE-no-lo) is Greek for a whole made of parts, and for a group of players. Up to version 0.11 the app was called Secondo; the first start brings your conversations and settings along.

Sýnolo gives every agent its tools, its own copy of your project, and its own browser and simulators. Claude Code and Codex are used only to reach those two models. Their own tools are turned off.

It works as a Mac app and as a `synolo` command. Both show the same runs.

```
synolo ui                                        # the same window, in your browser
synolo run "Find the slowest part of this project"
synolo run "Fix the failing test" --write        # agents may change code
synolo ask local "Explain src/app.js"
synolo chat claude                               # talk to one AI, back and forth
synolo ask claude "Tidy my Downloads folder" --full
synolo ask codex "Add milk to my Reminders" --screen
synolo limits                                    # what is left of your plans
synolo usage                                     # tokens used, and their price through the API
synolo queue                                     # messages waiting in each conversation
synolo phone                                     # whether your iPhone can connect, and which are paired
synolo bench --compare
synolo --help
```

## Tokens

Sýnolo's own instructions are short, and they go along with every step. On three small coding tasks with Sonnet 5.6 it used 64% fewer tokens than Claude Code. In a larger project it was 23%, and at API prices 8% cheaper. It was not faster. [The method, its limits and every run](docs/token-test/README.md)

## What you need

- A Mac with Apple silicon and macOS 14 or newer.
- At least one AI. Sýnolo uses the ones it finds and tells you what the others are missing:
  - **Claude:** Claude Code, signed in, or with an Anthropic API key saved in Settings.
  - **Codex:** OpenAI's Codex command, signed in with your ChatGPT plan, or with an OpenAI API key saved in Settings.
  - **Local model:** any model server on your Mac that speaks the OpenAI chat format, such as llama.cpp.
- git for code changes, Google Chrome for the browser tools, and Xcode for the iPhone simulators. Each is needed only for that.

The command also needs Node 22.18 or newer. The app brings its own.

## The app

Open `dist/Synolo-<version>.dmg` and drag Sýnolo to Applications. Quit an older one first.

It opens with a short animation: an ensemble takes its seats, tunes up, and comes together as the logo. A click or any key skips it, and with Reduce Motion on in System Settings there is none.

The first time, one page helps you set it up. It shows which AIs are ready, and installs or signs in to the others in a Terminal window where you can follow it. It can find model servers such as Ollama and LM Studio, and the projects you used with Claude Code or Codex. You can open that page again from Settings.

- **Left:** your projects and their conversations. Deleting one also deletes any copies its agents left.
- **Left, at the bottom:** what is left of your plan limits, always in view, and the local model in use.
- **Middle:** the conversation. In the message box, pick Team, Claude, Codex or Local, and a model for that AI. You can switch in the middle of a conversation, and in the app ⌘1 to ⌘4 do the same. Under it, choose the project and what agents may do. Return sends, Shift-Return starts a new line.
- **Messages that wait:** what you send while agents work is queued above the message box and goes out when they are done. Press Send now and the agent gets it at its next step, without stopping its work. If it finishes first, your message goes out next. You can take it back until it has arrived. A question (Ask, or ⌘Return) goes to the agent at work and is answered while the work goes on; it shows as a question in the conversation, with a waiting sign until the answer arrives. A question never starts a run by itself after a failed or stopped one.
- **Right:** the workspace. Progress has the plan and every agent on one clock, Changes has the files to review and apply, Terminal has the commands, and Screen shows what agents see on your screen, in the browser and in simulators. It follows the agents until you pick a tab.

**Git**, in the sidebar, shows a project's branches, changed files and latest commits. You can commit, push, pull, and create, switch, merge and delete branches there. Pull fetches, then goes forward when nothing is new here, and merges when both sides have new commits; it never rebases or forces, and when files clash or changes to tracked files are uncommitted, nothing changes and the message says why. When somebody else pushed before you, your push is refused and Pull appears beside Push; pull, then push again. New files that look like they hold secrets are left out unless you tick them. After an agent's change is applied, Commit takes you there.

The **Git** button after the title of a chat commits and pushes from there, also without a project: it finds the repositories in which that chat's agents changed files, and any other folder can be opened there or on the Git page. Your whole home folder, your Library and Sýnolo's own data are refused.

A reply goes on from what was said before. If you have not applied an earlier change yet, the next agent's copy already has it, and applying the newer change applies the older one first.

Closing the window lets agents go on working. Quitting stops them and leaves queued messages paused for the next launch. Force Quit stops them too. The Dock icon shows how many questions are waiting for you, and you get a notification when an agent asks something or finishes. The menu Sýnolo, Install Terminal Command adds the `synolo` command if you do not have it.

The app is not signed with an Apple developer certificate. On a Mac that downloaded it, macOS blocks it the first time: open System Settings, Privacy & Security, and choose Open Anyway.

## Agents

| Agent | How it is reached |
|---|---|
| Claude | Claude Code, with its own sign-in, or an Anthropic API key if you save one |
| Codex | Your Codex sign-in and ChatGPT plan, or an OpenAI API key if you save one |
| Local model | A model server on this Mac (see [Local models](#local-models)) |

All three get the same tools, and any of them can work alone or lead. The lead is Claude unless you pick another. It writes a short plan, hands out the work, reviews what comes back and crosses off each finished step. It writes no code itself. Every 3 minutes, or as often as you choose in Settings, it gets a report of what each of the others is really doing, with warnings for one that repeats itself, keeps failing or changes nothing. It can put a worker right without stopping it. The others work at the same time and cannot hand work on. If one fails or runs out of time, the rest carry on.

In Settings, Agents, you choose who does the work: Less, Normal or More for each AI. The local model starts at More, because it does not use up a plan. The lead is told this and reminded when that AI has nothing to do, but it still decides what each one can handle.

When a 5-hour or weekly limit stops a message, Sýnolo goes on with it once the limit resets, as long as it is open and the Mac is awake. You can turn that off for one message, or for all of them in Settings.

The app shows plans, handoffs, tool use, pictures and answers as they happen. It never shows or saves a model's hidden reasoning.

## What agents can do

AI can be wrong, also when it sounds sure. Check what an agent says and changes before you rely on it.

| | Tools |
|---|---|
| Always | Read, list and search the files in the project folder, or your home folder when no project is selected (except ~/.synolo and ~/Library). Search the web and read pages. Ask you a question. |
| With `--write`, or "Change code" | Change files and run commands in a copy of the project, and everything below. |
| With `--app`, or "App control" | Run commands, use a browser, and use iPhone simulators. |
| With `--full`, or "Full access" | Read, change and delete any file on this Mac, and run any command, without asking. |
| With `--screen`, or "Use my screen" | See your screen, and use the mouse and keyboard in any app. |

The last two are off until you allow them, once, when you first pick them or in Settings under Your Mac. After that you still pick them for each conversation. Turning one off in Settings also takes it away from an agent that is using it, from its next step on.

**Full access** works on your real files, with no copy and nothing to apply, and needs no project. Commands run as you, outside the sandbox, with the internet. That includes files that hold secrets. Files an agent changes with its file tools can be put back with Undo, or `synolo discard <id>`, unless they were changed again since. What a command does cannot be undone, and a deleted file goes to the Trash. One agent at a time can have full access. macOS keeps Mail, Messages and a few other folders closed unless you also turn on Full Disk Access for Sýnolo.

**Your screen.** Agents work by themselves: they look, act, and check the result. They get a picture of the screen and a numbered list of what can be clicked. Local models get only the list. A frame around the screen shows when an agent is using it.

- Press Esc twice to stop it, or use the Stop button.
- It waits while you use the mouse or keyboard, then goes on.
- It leaves out password managers, does not type into password fields, and cannot use Sýnolo's own window, so it cannot answer its own questions.
- Everything else you can do by hand, it can do, in any account you are signed in to. Do not leave it alone with something you would not want sent, bought or deleted.
- macOS wants two permissions first: Accessibility and Screen Recording, for Sýnolo (or for Terminal, if you start Sýnolo there). `synolo mac` shows what is on. After an update macOS may show them as on when they are not: remove Sýnolo from both lists and add it again.

**What leaves this Mac.** What an agent reads, and the pictures of your screen, go to the company behind it: Anthropic for Claude, OpenAI for Codex. With a local model they stay here. Web searches, also a local model's, go through your Codex sign-in, or through Claude's if Codex is not there. You can turn the web off in Settings. The Usage page asks openrouter.ai for its public price list, without sending anything about your use.

**Code changes.** Each agent works in its own git worktree, made from your last commit, so anything you have not committed is not in it. Your own files stay as they are. When the agent is done you review the change, then apply it with the button or `synolo apply <id>`. It lands uncommitted. `synolo discard <id>` deletes the copy instead. If two agents change the same file, you are told.

**Commands** run in a macOS sandbox. They can change only the agent's copy, and cannot read the rest of your home folder or use the internet. They can reach other servers running on this Mac. An agent that needs more has to ask you, and you see the exact command. If you allow it, that one command runs with the same access as you. In Settings you can also have agents ask before every command, or turn commands off.

**Browser.** Each agent gets its own Chrome window with an empty profile, so it is not signed in to anything. It works out of sight unless you turn on "Show the browser". It can open pages on this Mac, and asks before opening any other site.

**Simulators.** An agent can start a simulator that is off, install and open an app, follow links and take pictures. It cannot tap or type in one, because Xcode has no command for that. Installing an app asks you first, because apps in a simulator run outside the sandbox.

**When an agent asks you something**, the run waits up to an hour, and the wait does not count against its time limit. Answer in the app, in the terminal, or with `synolo reply <id> yes`, `no` or `"your answer"`.

**Time limits.** There is none by default: agents work until they are done. In Settings, under Time limits, you can turn on a limit for a whole run or for each delegated task. A limit that is turned on stops the agent at the end of it, and what it did until then is kept.

Everything an agent starts is stopped when it finishes. Files that hold secrets, such as `.env` and private keys, are not shown to agents unless you give them full access.

## Your iPhone

With the Sýnolo app on your iPhone you see what your agents are doing, answer their questions and send them work. The work runs on this Mac, which has to be awake with Sýnolo open. It is off until you turn it on.

1. In Settings, Phone, turn on Phone connection. macOS may ask once whether Sýnolo (it may say "node") may accept incoming connections: choose Allow.
2. Put the app on your phone. It is not in the App Store, so you build it with Xcode from the `ios/` folder: connect the iPhone, choose it at the top of the window, choose your Apple account as the team under Signing & Capabilities, and press Run. The iPhone asks you to turn on Developer Mode the first time. With a free Apple account the app stops opening after 7 days, and you press Run again.
3. Press Pair an iPhone and scan the code with the app. A code works once, for 10 minutes. Whoever scans it can use Sýnolo on this Mac, so show it to nobody.

**At home** it works when the phone is on the same Wi-Fi. **Away from home**, put both on a private network such as Tailscale, then pair the phone again so that it learns the new address. Never open the port on your router.

**What a phone can do.** It can see your conversations, start work in your projects, stop it, and answer agents, also when one asks to run a command outside the sandbox. It cannot change settings, see your keys, apply changes, or start anything that uses your screen. Full access needs two switches: Full access under Permissions, and "Phones may use full access" under Phone. With both on, anyone who has the unlocked phone in hand can have agents read, change and delete any file on this Mac and run any command.

**Lost your phone?** Press Remove next to it in Settings, Phone. It is cut off at once.

The connection is encrypted, and the phone accepts only the certificate of your Mac. It uses port 4518, which you can change; phones then have to pair again. `synolo phone` shows whether it is on.

## Local models

Keep as many local models as you like in the list and switch between them. Pick one in the bottom left corner, under the message box or in Settings, or from the terminal:

```
synolo model                 # list them, and see which is in use
synolo model muse            # switch; the start of a name is enough
synolo model stop            # free its memory
synolo ask local "..." -m qwen    # another one for a single task
```

For each model you give a name, an address and, if you like, the command that starts it. For example:

| Model | Short name | Start command | Address |
|---|---|---|---|
| Qwen on llama.cpp | `qwen` | `llama-server -m ~/models/qwen.gguf --port 8080` | `http://127.0.0.1:8080` |
| Muse Glimmer on Muse Inference | `muse` | the command that starts its server | `http://127.0.0.1:8090` |

You do not need to start one that has a start command. Sýnolo loads the one in use when a task needs it, and frees its memory after 15 minutes without work, or whatever you set in Settings.

**How many at once.** That depends on your Mac. On one with 32 GB it is normally one at a time: jobs take turns, and switching unloads the last model first. On a large one, such as 512 GB, several run side by side, up to 8. Sýnolo goes by the memory, the size of the model files, and what is free at that moment, and leaves room for your other apps. Settings, Local models shows what it came to and why, and lets you choose a lower number. `synolo model` says the same.

- To run one model more than once, its start command has to name the port of its address, as in the table above. Each copy gets a port of its own. A server that takes several requests at a time is filled first.
- A model whose size Sýnolo cannot tell, such as one that is downloaded by name, runs alone.
- A local model can lead other local ones. With room for one, they take turns. With room for more, the lead keeps its own. It can also give easy work to a smaller model on your list.
- If you started a model yourself, or another program did, it counts, but Sýnolo asks before stopping it. It cannot stop another program from loading a second model later.

**Long conversations.** When a conversation with a local model has nearly filled its context, the model writes a summary, which takes the place of the older steps, and goes on. Your task and what you said on the way stay word for word. The feed says when that happens, and the circle under the message box goes down.

**Adding one.** Use "Add a model" in Settings, or:

```
synolo model add "My model" http://127.0.0.1:8081 --start "llama-server -m ~/models/my-model.gguf --port 8081"
```

Any server that speaks the OpenAI chat format should work. Without a start command, you start it yourself. If one server offers several models, add each with `--model <its name there>`.

Muse Glimmer always thinks before it answers. On llama.cpp the "Local model thinking" setting does not change how hard: it uses the level its server was started with. (On Muse Inference the setting chooses between low and high.)

## Speed

Read is how fast the model takes in a prompt. Write is how fast it produces an answer. Each number says where it came from:

- **from the model server**: the server's own count and timing.
- **timed by Sýnolo**: measured here, from when tokens arrived.
- **estimate**: worked out from timings when the server gives none, and marked with `~`.

If a number cannot be had, it says so.

`synolo bench --compare` sends the same request through Sýnolo and through plain `curl`, taking turns, and compares each pair. It passes only if the whole 95% range is under the limit, which is 1% unless you change it.

Measured on an Apple M6 on December 25, 2026, with an earlier version:

| | Slower than curl | 95% range |
|---|---|---|
| Qwen4 35B, write | 0.10% | -0.09% to 0.29% |
| Qwen4 35B, read | 0.25% | 0.00% to 0.60% |
| Qwen4 35B, total time | 0.15% | -0.03% to 0.28% |

Muse Glimmer's own speed varies too much from one answer to the next for a firm result. Over 10 pairs Sýnolo was 3.5% slower in total, with a range of -18% to 29%.

## Usage

The Usage page has two parts. `synolo limits` and `synolo usage` show the same in the terminal.

**Plan limits** come from Claude Code and Codex themselves. Asking costs no tokens. The page also says when each limit resets, and whether you would run out before then at the pace so far.

When your ChatGPT plan has saved resets, the Usage page and the notice in a chat at its limit offer "Use a saved reset". It asks first, since it cannot be undone. OpenAI takes one when a limit has less than 80% left, or in the last 48 hours before the reset expires while any limit is below 100%. Conversations that wait for the limit then go on. Claude's resets can only be used on claude.ai or in Anthropic's own apps, so Sýnolo has a link there, and notices afterwards that the limit is free again. With an API key there are no resets.

**Tokens used** covers the past 24 hours, 7, 30 and 90 days, for all your AIs or one of them. It counts everything done in Sýnolo. If you allow it, it also counts what Claude Code and Codex did outside Sýnolo, from the logs they keep on this Mac. Only counts, model names and times are kept, and nothing is sent anywhere. Claude Code deletes its own logs after a while, 30 days unless you changed that, so older days can only be shown once Sýnolo has counted them.

**API prices** are what the same tokens would cost at each company's standard rates on the date shown on the page, cache prices included. They are an estimate, not a bill. A model without a listed price is shown without one. Local model savings use OpenRouter's public catalog and exact family, version and size matches. When the Usage page works them out, `scripts/local-savings.py` asks `openrouter.ai` for the catalog every time, and keeps the answer on this Mac for when it cannot be reached. Nothing else is sent: the request has no body and no token counts, and your usage stays in `usage.sqlite` here. You can set `openrouter` on a local model entry to choose its catalog ID; an unknown model has no price.

Not counted: chats in the ChatGPT and Claude apps and websites, other computers, and local models used outside Sýnolo.

## What is saved

Everything stays on this Mac, in `~/.synolo`. By default that is timings, token counts, which agent did what, and which folder it worked in. Prompts, answers, changes and queued messages are not saved, so after a restart you will not see old text or queued prompts. A change can still be reviewed and applied after a restart, because it is read from the agent's copy. Pictures are kept only until a restart.

To keep prompts, answers and queued messages, turn on saving in Settings. Queue messages are sent one after another per conversation; a failed, stopped or blocked message pauses the rest until you resume it. Send now sends one right away, also when the rest are paused. Records are deleted after 30 days, token counts after 400. Keys go in the Keychain.

Sýnolo only answers this Mac, at `http://127.0.0.1:4517`. If you turn on the phone connection, it also answers the phones you paired, on port 4518 (see [Your iPhone](#your-iphone)).

## Privacy, security and complaints

[PRIVACY.md](PRIVACY.md) lists what leaves your Mac and who gets it. [SECURITY.md](SECURITY.md) says how to report a security problem privately. For anything else, [open an issue](https://github.com/AarnavBaddam/Synolo/issues/new/choose).

## Not affiliated

Sýnolo is an independent project. It is not made, endorsed or sponsored by Anthropic, OpenAI or Apple. Claude and Claude Code are trademarks of Anthropic. ChatGPT and Codex are trademarks of OpenAI. You need your own account or API key with each company, and their terms apply to what you do with it.

## Licence

[MIT](LICENSE). You may use, change and share this code, also in products you sell, as long as you keep the licence text with it. It comes without any warranty.

## Working on it

```
npm test          # uses stand-ins for every agent, so it costs nothing
npm run typecheck # needs `npm install` first
npm run app       # builds dist/Synolo.app and the .dmg, and downloads nothing
```

`src/orchestrator.ts` runs tasks, `src/tools.ts` holds the agents' tools, `src/checkin.ts` writes the lead's reports, `src/capacity.ts` works out how many local models fit, `src/compact.ts` shortens long conversations, `src/adapters/` has one file per agent, `src/remote.ts` answers phones as `docs/phone-api.md` describes, `web/` is the interface, and `mac/` is the app around it. `src/sandbox.ts`, `src/worktree.ts`, `src/browser.ts`, `src/simulator.ts`, `src/web.ts`, `src/undo.ts`, `src/repo.ts`, `src/models.ts`, `src/usage.ts`, `src/limits.ts`, `src/prices.ts` and `src/setup.ts` do what their names say. `src/screen.ts` talks to `mac/screen.swift`, the small program that sees and uses the screen. Its way of working, with numbered elements and short batches of steps, was inspired by [Freefall](https://github.com/walidboulanouar/freefall); no code was taken from it. To run a second copy with its own data, set `SYNOLO_HOME`.
