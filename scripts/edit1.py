import pathlib
R = pathlib.Path('/Users/aarnavbaddam/M6-Files/Projects/Tachyon-and-Sleipnir/harness')
def sub(p, old, new, n=1):
    t = (R/p).read_text()
    assert old in t, f'{p}: NOT FOUND: {old[:80]}'
    (R/p).write_text(t.replace(old, new, n))

# --- config: effort for claude + local ---
sub('src/config.ts', "claude: { model: string | null; bin: string };",
    "claude: { model: string | null; effort: string | null; bin: string };")
sub('src/config.ts', "local: { active: string; models: LocalModel[]; thinking: boolean; maxTokens: number; idleMin: number };",
    "local: { active: string; models: LocalModel[]; thinking: boolean; effort: string | null; maxTokens: number; idleMin: number };")
sub('src/config.ts', "claude: { model: null, bin: 'claude' },",
    "claude: { model: null, effort: null, bin: 'claude' },")
sub('src/config.ts', "local: { active: 'local', models:",
    "local: { effort: null, active: 'local', models:")
sub('src/config.ts', "const NULLABLE = new Set(['claude.model', 'codex.model', 'codex.effort']);",
    "const NULLABLE = new Set(['claude.model', 'claude.effort', 'codex.model', 'codex.effort', 'local.effort']);\nconst EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];")
sub('src/config.ts', "  commands: ['sandboxed', 'ask', 'off'],",
    "  commands: ['sandboxed', 'ask', 'off'],\n  'claude.effort': EFFORTS, 'codex.effort': EFFORTS, 'local.effort': EFFORTS,")

# --- types: effort on manifest, richer model rows ---
sub('src/types.ts', "  model: string | null;\n  projectDir: string | null;",
    "  model: string | null;\n  /** Reasoning effort for this run, if the user picked one. Else the agent's own setting. */\n  effort: string | null;\n  projectDir: string | null;")
sub('src/types.ts', "models?: { id: string; name: string; note?: string }[];",
    "models?: { id: string; name: string; note?: string; standard?: boolean; group?: 'featured' | 'more' }[];")

# --- orchestrator: effort plumbing, delegate inheritance, home-root for full access ---
sub('src/orchestrator.ts', "  model?: string | null;",
    "  model?: string | null;\n  effort?: string | null;")
sub('src/orchestrator.ts', "output: req.output ?? 'answer', model: req.model || null, projectDir,",
    "output: req.output ?? 'answer', model: req.model || null, effort: req.effort ?? null, projectDir,")
sub('src/orchestrator.ts', "    const full = req.full_access === true;",
    "    // Full access inherits from the lead unless the lead says otherwise, so delegates\n    // do not silently lose the write tools the user granted for the run.\n    const full = req.full_access ?? p.permissions.full;")
sub('src/orchestrator.ts', "output: req.output ?? 'answer', model: null, projectDir: p.projectDir,",
    "output: req.output ?? 'answer', model: null, effort: req.effort ?? null, projectDir: p.projectDir,")
sub('src/orchestrator.ts', "root: made?.cwd ?? manifest.projectDir ?? (full ? homedir() : null),",
    "root: made?.cwd ?? (full ? homedir() : manifest.projectDir ?? null),")

# --- claude adapter: full model list + effort ---
sub('src/adapters/claude.ts',
    "const MODELS = [{ id: 'fable', name: 'Fable', note: 'The most capable' }, { id: 'opus', name: 'Opus', note: 'For hard work' }, { id: 'sonnet', name: 'Sonnet', note: 'For everyday work' }, { id: 'haiku', name: 'Haiku', note: 'The quickest' }];",
    """const MODELS = [
  // The ones people reach for first. IDs match src/prices.ts, so usage prices them.
  { id: 'opus-5.6', name: 'Opus 5.6', note: 'The most capable Opus', standard: true, group: 'featured' },
  { id: 'sonnet-5.6', name: 'Sonnet 5.6', note: 'Fast, and strong for everyday work', group: 'featured' },
  { id: 'fable-5.2', name: 'Fable 5.2', note: 'The flagship, for the hardest problems', group: 'featured' },
  { id: 'opus-5', name: 'Opus 5', note: 'Previous Opus flagship', group: 'featured' },
  { id: 'opus-4.8', name: 'Opus 4.8', note: 'Older Opus, still strong', group: 'featured' },
  { id: 'sonnet-5', name: 'Sonnet 5', note: 'Previous Sonnet', group: 'featured' },
  { id: 'haiku-5.5', name: 'Haiku 5.5', note: 'The quickest', group: 'featured' },
  // Everything else, under “More models”.
  { id: 'opus-4.6', name: 'Opus 4.6', note: '', group: 'more' },
  { id: 'opus-4.5', name: 'Opus 4.5', note: '', group: 'more' },
  { id: 'opus-4.1', name: 'Opus 4.1', note: '', group: 'more' },
  { id: 'opus-4', name: 'Opus 4', note: '', group: 'more' },
  { id: 'sonnet-4.6', name: 'Sonnet 4.6', note: '', group: 'more' },
  { id: 'sonnet-4.5', name: 'Sonnet 4.5', note: '', group: 'more' },
  { id: 'sonnet-4', name: 'Sonnet 4', note: '', group: 'more' },
  { id: 'fable-5.1', name: 'Fable 5.1', note: '', group: 'more' },
  { id: 'fable-5', name: 'Fable 5', note: '', group: 'more' },
  { id: 'haiku-4.5', name: 'Haiku 4.5', note: '', group: 'more' },
  { id: 'mythos-5.2', name: 'Mythos 5.2', note: '', group: 'more' },
];""")
sub('src/adapters/claude.ts', "    const model = m.model ?? c.model;",
    "    const model = m.model ?? c.model;\n    const effort = m.effort ?? c.effort;")
sub('src/adapters/claude.ts', "      ...(model ? ['--model', model] : []),",
    "      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),")

# --- codex adapter: per-run effort override ---
sub('src/adapters/codex.ts', "yield* runCodex({ bin: c.bin, model: m.model ?? c.model, effort: c.effort,",
    "yield* runCodex({ bin: c.bin, model: m.model ?? c.model, effort: m.effort ?? c.effort,")

# --- local adapter: effort maps to reasoning level / thinking ---
sub('src/adapters/local.ts', "export function requestOptions(info: RuntimeInfo, thinking: boolean): Json {\n  if (info.kind === 'muse') return { reasoning_effort: thinking ? 'high' : 'low', temperature: 1, top_p: 0.95, top_k: 64 };\n  return { chat_template_kwargs: { enable_thinking: thinking } };\n}",
    """export function requestOptions(info: RuntimeInfo, thinking: boolean, effort: string | null = null): Json {
  const level = effort === 'low' ? 'low' : effort === 'medium' ? 'medium' : effort === 'max' ? 'max' : effort === 'high' || effort === 'xhigh' ? 'high' : thinking ? 'high' : 'low';
  if (info.kind === 'muse') return { reasoning_effort: level, temperature: 1, top_p: 0.95, top_k: 64 };
  // llama.cpp and friends only take a thinking switch: high and above think, the rest do not.
  return { chat_template_kwargs: { enable_thinking: level !== 'low' } };
}""")
sub('src/adapters/local.ts', "...requestOptions(info, local.thinking),",
    "...requestOptions(info, local.thinking, m.effort ?? local.effort),")
print('backend ok')
