# Privacy

Rinforzo has no account and no ads. The developer receives nothing from your copy of the app unless you choose to send it, in one of the two ways below.

## What stays on your Mac

Everything Rinforzo records is in `~/.rinforzo`: timings, token counts, which agent did what, and the folder it worked in. Prompts and answers are saved only if you turn that on in Settings. API keys go in your Mac's Keychain. To delete all of it, quit Rinforzo and delete `~/.rinforzo`.

## What you can choose to send the developer

**Anonymous counts.** Off until you turn on "Share anonymous counts", in the first setup or in Settings, Usage and privacy. Then, once a day, Rinforzo sends:

- the date, the version of Rinforzo, and the main version of macOS, such as 27
- how many tasks ran, and how many finished, failed, were stopped or hit a plan limit
- how often each feature on a fixed list was used, such as "Git page: 3"
- whether this is the first day you share, or the first one this week or this month

It never sends your prompts, answers, files, folder names, model names, keys or account names. There is no id that could connect one day with another, or with you. "See what is sent" in Settings shows the exact message. Turning it off stops it at once and deletes what had not been sent. Because nothing in it says whose it is, a day that was sent cannot be found again to delete it.

**Feedback.** Only when you press Send: your words, what they are about, and the two versions. Do not write anything private in it.

Both are stored in Google Firebase, in the United States, where only the developer can read them. As with every connection on the internet, Google sees the address it comes from. Rinforzo does not store that address. There is no fixed date on which they are deleted. They are never sold or shared with others.

## What leaves your Mac, and to whom

| When | What | Who gets it |
|---|---|---|
| You use Claude | Your prompt, what the agent reads, and screen pictures if you allowed them | Anthropic, under your own agreement with them |
| You use Codex | The same | OpenAI, under your own agreement with them |
| An agent searches the web | The search | OpenAI, or Anthropic if you do not use Codex |
| An agent opens a page | An ordinary web request | That website |
| You open the Usage page | A request for a public price list, without anything about you | openrouter.ai |
| You turned on anonymous counts, or press Send on feedback | What the section above lists | Google Firebase, for the developer |
| You use only a local model with the web turned off | Nothing from your prompts | Nobody |

Dictation runs on your Mac. The iPhone connection is off until you turn it on, and goes directly between your phone and your Mac.

## Changes

If a later version collects anything more, this page will say so first, and it will be off until you turn it on.

## Questions

Open an issue at <https://github.com/AarnavBaddam/Rinforzo/issues>. Do not put private information in one: issues are public.
