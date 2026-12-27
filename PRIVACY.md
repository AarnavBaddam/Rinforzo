# Privacy

This page describes Secondo 0.10. It has no account, no ads, no analytics and no server of its own. The developer receives nothing from your copy of the app.

## What stays on your Mac

Everything Secondo records is in `~/.secondo`: timings, token counts, which agent did what, and the folder it worked in. Prompts and answers are saved only if you turn that on in Settings. API keys go in your Mac's Keychain. To delete all of it, quit Secondo and delete `~/.secondo`.

## What leaves your Mac, and to whom

| When | What | Who gets it |
|---|---|---|
| You use Claude | Your prompt, what the agent reads, and screen pictures if you allowed them | Anthropic, under your own agreement with them |
| You use Codex | The same | OpenAI, under your own agreement with them |
| An agent searches the web | The search | OpenAI, or Anthropic if you do not use Codex |
| An agent opens a page | An ordinary web request | That website |
| You open the Usage page | A request for a public price list, without anything about you | openrouter.ai |
| You use only a local model with the web turned off | Nothing from your prompts | Nobody |

Dictation runs on your Mac. The iPhone connection is off until you turn it on, and goes directly between your phone and your Mac.

## Changes

If a later version collects anything, this page will say so first, and it will be off until you turn it on.

## Questions

Open an issue at <https://github.com/AarnavBaddam/Secondo/issues>. Do not put private information in one: issues are public.
