# Token test

Does Sýnolo use fewer tokens than Claude Code for the same work? Tested on 26 December 2026 with version 0.10.0, when Sýnolo was still called Secondo, and Claude Code 2.1.358 on macOS 27.

**Short answer:** yes, much fewer on small tasks and somewhat fewer in a larger project. All 66 runs passed their check.

## Results

Each number is the middle one of all runs of that task. "Price" is what Claude Code itself reports at API prices.

**Small project** (9 files), Sonnet 5.6, 3 runs each:

| Task | Tokens, Claude Code | Tokens, Sýnolo | Fewer | Price, Claude Code | Price, Sýnolo | Cheaper |
|---|---|---|---|---|---|---|
| Fix two failing tests | 83,835 | 26,564 | 68% | $0.0632 | $0.0266 | 58% |
| Add a CSV export | 64,248 | 37,837 | 41% | $0.0684 | $0.0485 | 29% |
| Answer a question about the code | 60,370 | 11,174 | 81% | $0.0469 | $0.0124 | 74% |
| **All three** | 208,453 | 75,575 | **64%** | $0.1785 | $0.0875 | **51%** |

**Small project**, Haiku 5.5, 5 runs each: 77% fewer tokens, 57% cheaper.

**Larger project** (Sýnolo's own code, 147 files), Sonnet 5.6, 3 runs each:

| Task | Tokens, Claude Code | Tokens, Sýnolo | Fewer | Price, Claude Code | Price, Sýnolo | Cheaper |
|---|---|---|---|---|---|---|
| Fix a failing test | 189,486 | 174,037 | 8% | $0.1597 | $0.1476 | 8% |
| Add an option to a function | 69,830 | 57,985 | 17% | $0.0743 | $0.0642 | 14% |
| Answer a question about the code | 88,504 | 35,225 | 60% | $0.0729 | $0.0717 | 2% |
| **All three** | 347,820 | 267,247 | **23%** | $0.3068 | $0.2834 | **8%** |

**Again with version 0.12.0** (27 December 2026): the small project, Sonnet 5.6, 3 runs of each task, Sýnolo only. All 9 passed. The middle runs add up to 76,252 tokens and $0.0869, so 63% fewer and 51% cheaper than the Claude Code runs above. The larger project was not repeated.

## Why

Every step of an AI coding tool sends its instructions and its list of tools along. For the question in the small project, Sonnet 5.6 took about 12,000 tokens per step with Claude Code and about 2,800 with Sýnolo. In a larger project most tokens are your own code, so this matters less.

## What this does not show

- **Few tasks.** Six tasks, all in JavaScript or TypeScript, all short. Yours will come out differently.
- **Tokens are not money.** Most of these tokens are read again from a cache, which costs less. That is why the price falls less than the token count.
- **Not faster.** On the small project the times were about the same. In the larger one, two of the three "fix" runs took 95 and 208 seconds with Sýnolo, against 12 to 19 with Claude Code. I looked at a repeat of it: the agent also ran the whole test suite, and that is slow in Sýnolo's sandbox.
- **Claude only, one at a time.** Codex was not tested. A team with a local model was started but not finished, so there is no number for it.
- **Claude Code without extras**: no settings, plugins or servers of its own.
- One task for the larger project was wrong at first, and both tools failed it. It was replaced, and every run on the larger project was done again. Only those are here.

## Do it yourself

You need Node 22.18 or newer, Claude Code with your own account, and a copy of Sýnolo's code with its history (`git clone`). This uses your own tokens. From the folder with Sýnolo's code:

```
export MODEL=claude-sonnet-5-6
OUT=mine.jsonl node docs/token-test/bench.mjs . 3
OUT=mine-large.jsonl LARGE=1 node docs/token-test/bench.mjs . 3
node docs/token-test/summary.mjs mine.jsonl
node docs/token-test/summary.mjs mine-large.jsonl
```

`results.jsonl`, `results-large.jsonl` and `results-0.12.jsonl` hold every run behind the numbers above, one per line.
