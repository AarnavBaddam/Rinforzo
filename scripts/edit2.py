import pathlib
R = pathlib.Path('/Users/aarnavbaddam/M6-Files/Projects/Tachyon-and-Sleipnir/harness')
def sub(p, old, new, n=1):
    t = (R/p).read_text()
    if old not in t:
        if new.split(chr(10))[0] in t: return  # already applied
        raise AssertionError(f'{p}: NOT FOUND: {old[:90]}')
    (R/p).write_text(t.replace(old, new, n))

# --- draft gains per-agent effort picks ---
sub('web/state.js', "models: {}, project: '', access: 'look', screen: false",
    "models: {}, efforts: {}, project: '', access: 'look', screen: false")

# --- composer: effort + context ring row, model labels, limits continue ---
sub('web/composer.js', "    h('div', { class: 'pills under' }));",
    """    h('div', { class: 'pills under' }),
    h('div', { class: 'context-row' }));""")

sub('web/composer.js', """  $('.composer .with').replaceChildren(...[
    team && pill(h('i', { class: `swatch agent-${d.agent}` }), `Led by ${SHORT[d.agent]}`, teamMenu, 'Who is on the team'),
    !team && (d.agent === 'local' ? state.local && modelPicker(false) : pill(null, modelLabel(d.agent), modelMenu, `Model for ${AGENT[d.agent].name}`)),
  ].filter(Boolean));""",
"""  $('.composer .with').replaceChildren(...[
    team && pill(h('i', { class: `swatch agent-${d.agent}` }), `Led by ${SHORT[d.agent]}`, teamMenu, 'Who is on the team'),
    !team && (d.agent === 'local' ? state.local && modelPicker(false) : pill(null, modelLabel(d.agent), modelMenu, `Model for ${AGENT[d.agent].name}`)),
  ].filter(Boolean));
  paintContext();""")

# Limits continue: reuse .trouble, after missing-agent notices.
sub('web/composer.js', "  $('.trouble').replaceChildren(...missing.filter((a) => a === d.agent).map((a) => h('div', { class: 'notice warn' }, icon('warn'), h('span', {}, state.agents[a].detail), h('button', { class: 'btn small', onclick: () => go(a === 'local' ? '#/settings/models' : '#/settings/agents') }, 'Set up'))));",
"""  const atLimit = (state.limits ?? []).filter((l) => l.windows.some((w) => w.used >= 1));
  $('.trouble').replaceChildren(...missing.filter((a) => a === d.agent).map((a) => h('div', { class: 'notice warn' }, icon('warn'), h('span', {}, state.agents[a].detail), h('button', { class: 'btn small', onclick: () => go(a === 'local' ? '#/settings/models' : '#/settings/agents') }, 'Set up'))),
    ...atLimit.filter((l) => l.agent !== 'local').map((l) => h('div', { class: 'notice warn' }, icon('warn'), h('span', {}, `${SHORT[l.agent]} hit a limit.`), ...AGENTS.filter((a) => a !== l.agent && state.agents?.[a]?.ok).map((a) => h('button', { class: 'btn small', onclick: () => { pick(d, { mode: 'solo', agent: a }); paintPills(); } }, `Continue with ${SHORT[a]}`)))));""")

# Send the effort pick with the run.
sub('web/composer.js', "prompt: d.prompt, mode: d.mode, agent: d.agent, model: d.models?.[d.agent] ?? null,",
    "prompt: d.prompt, mode: d.mode, agent: d.agent, model: d.models?.[d.agent] ?? null, effort: d.efforts?.[d.agent] ?? null,")

# Default model always names the model it resolves to.
sub('web/composer.js', """function modelLabel(a) {
  const models = state.agents?.[a]?.models ?? [];
  const id = state.draft.models?.[a] ?? state.config[a].model ?? models.find((m) => m.standard)?.id;
  return id ? models.find((m) => m.id === id)?.name ?? id : 'Default model';
}""",
"""function resolvedModel(a) {
  const models = state.agents?.[a]?.models ?? [];
  const id = state.draft.models?.[a] ?? state.config[a]?.model ?? models.find((m) => m.standard)?.id ?? models[0]?.id;
  return models.find((m) => m.id === id) ?? null;
}
const modelLabel = (a) => resolvedModel(a)?.name ?? 'Default model';""")

# Model menu: featured first, the rest under a “More models” disclosure.
sub('web/composer.js', """  return h('div', { role: 'radiogroup', 'aria-label': `Model for ${AGENT[a].name}` }, choice({ on: !d.models?.[a], title: 'Default', about: model ? `${model}, from Settings` : `The one ${a === 'claude' ? 'Claude Code' : 'Codex'} picks`, onclick: () => set(null) }),
    (state.agents?.[a]?.models ?? []).map((m) => choice({ on: d.models?.[a] === m.id, title: m.name, about: m.note, onclick: () => set(m.id) })));
}""",
"""  const models = state.agents?.[a]?.models ?? [];
  const featured = models.filter((m) => m.group !== 'more');
  const more = models.filter((m) => m.group === 'more');
  const row = (m) => choice({ on: d.models?.[a] === m.id, title: m.name, about: m.note || undefined, onclick: () => set(m.id) });
  const resolved = resolvedModel(a);
  return h('div', { role: 'radiogroup', 'aria-label': `Model for ${AGENT[a].name}` }, choice({ on: !d.models?.[a], title: 'Default', about: resolved ? `Uses ${resolved.name}${model ? ', from Settings' : ''}` : `The one ${a === 'claude' ? 'Claude Code' : 'Codex'} picks`, onclick: () => set(null) }),
    ...featured.map(row),
    ...more.length ? [h('details', { class: 'more-models' }, h('summary', {}, 'More models'), h('div', {}, more.map(row)))] : []);
}""")

# Effort segmented control + context ring, drawn under the text box.
sub('web/composer.js', "/** The model an agent uses: picked here, else in Settings, else its own standard one. */",
"""const EFFORTS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']];
const CONTEXT = { fable: 1_000_000, opus: 200_000, sonnet: 200_000, haiku: 200_000, gpt: 272_000 };
function contextSize(a) {
  if (a === 'local') return state.local?.contextSize ?? null;
  const id = (resolvedModel(a)?.id ?? '').toLowerCase();
  return Object.entries(CONTEXT).find(([k]) => id.includes(k))?.[1] ?? 200_000;
}
function lastContextUsed(a) {
  const root = state.thread?.runs?.at(-1)?.tasks?.values?.().next?.().value ?? null;
  const usage = root?.result?.usage;
  return usage ? (usage.inputTokens ?? 0) + (usage.cachedInputTokens ?? 0) : 0;
}
function paintContext() {
  const slot = $('.composer .context-row');
  if (!slot) return;
  const d = state.draft;
  const a = d.agent;
  const effort = d.efforts?.[a] ?? state.config?.[a]?.effort ?? null;
  const size = contextSize(a);
  const used = lastContextUsed(a);
  const pct = size ? Math.min(1, used / size) : 0;
  const ring = size ? h('span', { class: 'ctx-ring', title: `Context: about ${used.toLocaleString()} of ${size.toLocaleString()} tokens used last run`, 'aria-label': `Context ${Math.round(pct * 100)} percent used` },
    h('svg', { viewBox: '0 0 36 36', width: 20, height: 20 }, h('circle', { cx: 18, cy: 18, r: 15.5, fill: 'none', stroke: 'var(--line-strong)', 'stroke-width': 3 }),
    h('circle', { cx: 18, cy: 18, r: 15.5, fill: 'none', stroke: 'var(--link)', 'stroke-width': 3, 'stroke-dasharray': `${pct * 97.4} 97.4`, transform: 'rotate(-90 18 18)' })),
    h('small', {}, size ? `${used ? `${Math.round(pct * 100)}%` : ''} context` : 'context')) : null;
  slot.replaceChildren(...[
    ring,
    h('div', { class: 'effort', role: 'radiogroup', 'aria-label': `Effort for ${AGENT[a].name}` },
      h('span', { class: 'hint' }, 'Effort'),
      ...EFFORTS.map(([key, name]) => h('button', { type: 'button', role: 'radio', class: 'effort-btn', 'aria-checked': String(effort === key), onclick: () => { d.efforts = { ...d.efforts, [a]: effort === key ? null : key }; paintPills(); } }, name))),
  ].filter(Boolean));
}
/** The model an agent uses: picked here, else in Settings, else its own standard one. */""")

# --- menu: position before showing, re-place on redraw/resize/scroll ---
sub('web/menu.js', """  const draw = () => {
    const at = [...box.querySelectorAll('button, input, select')].indexOf(document.activeElement);
    box.replaceChildren(...[fill({ close: () => box.hidePopover(), draw })].flat().filter(Boolean));
    if (at >= 0) box.querySelectorAll('button, input, select')[at]?.focus();
    place();
  };
  document.body.append(box);
  box.showPopover();
  draw();""",
"""  const draw = () => {
    const at = [...box.querySelectorAll('button, input, select')].indexOf(document.activeElement);
    box.replaceChildren(...[fill({ close: () => box.hidePopover(), draw })].flat().filter(Boolean));
    if (at >= 0) box.querySelectorAll('button, input, select')[at]?.focus();
    // Place on the next frame, once the content has laid out, and again whenever
    // the window moves: a popover placed before layout sits at the top-left.
    requestAnimationFrame(place);
  };
  document.body.append(box);
  // A first position before it shows, so it never flashes at 0,0.
  const b0 = button.getBoundingClientRect();
  box.style.left = `${Math.max(8, Math.min(b0.left, innerWidth - 328))}px`;
  box.style.top = `${Math.min(b0.bottom + 6, innerHeight - 200)}px`;
  box.showPopover();
  draw();
  const reposition = () => { if (box.isConnected && box.matches(':popover-open')) place(); };
  addEventListener('resize', reposition);
  addEventListener('scroll', reposition, true);
  box.addEventListener('toggle', (e) => { if (e.newState === 'closed') { removeEventListener('resize', reposition); removeEventListener('scroll', reposition, true); });""")

# --- usage: local = saved vs OpenRouter, not "Free" ---
sub('web/usage.js', "      return h('button', { class: 'range-tile', type: 'button', role: 'radio', 'aria-checked': String(view.range === key), onclick: () => set({ range: key }) }, h('span', {}, name), h('strong', {}, tokens(add(own, total))), h('small', {}, view.who === 'local' ? 'Free, on your Mac' : `${money(add(own, (r) => r.usd))} at API prices`)));",
"      return h('button', { class: 'range-tile', type: 'button', role: 'radio', 'aria-checked': String(view.range === key), onclick: () => set({ range: key }) }, h('span', {}, name), h('strong', {}, tokens(add(own, total))), h('small', {}, view.who === 'local' ? (state.savings?.totalUsd != null ? `Saved $${state.savings.totalUsd.toLocaleString()} vs OpenRouter` : 'On your Mac, no API bill') : `${money(add(own, (r) => r.usd))} at API prices`)));")
sub('web/usage.js', "  const cost = (own) => (own[0].source === 'local' ? 'Free' : own.every((r) => r.usd === null) ? h('span', { class: 'hint' }, 'No price listed') : money(add(own, (r) => r.usd)));",
"""  const cost = (own) => {
    if (own[0].source === 'local') {
      const row = (state.savings?.models ?? []).find((m) => m.model === own[0].model);
      return row?.usd != null ? h('span', { title: `Matched ${row.matched} on OpenRouter` }, `Saved $${row.usd.toLocaleString()}`) : h('span', { class: 'hint' }, 'No OpenRouter match');
    }
    return own.every((r) => r.usd === null) ? h('span', { class: 'hint' }, 'No price listed') : money(add(own, (r) => r.usd));
  };""")
sub('web/usage.js', "export function loadUsage() {\n  asking ??= (async () => { state.usage = await api('GET', '/api/usage'); paintTokens(); })().finally(() => { asking = null });",
"export function loadUsage() {\n  asking ??= (async () => { state.usage = await api('GET', '/api/usage'); state.savings = await api('GET', '/api/savings').catch(() => null); paintTokens(); })().finally(() => { asking = null });")

# --- work: name the model on the track row ---
sub('web/work.js', "h('span', { class: `track-name ${t.parentId ? 'child' : ''}` }, statusMark(t, false), h('i', { class: 'swatch' }), h('div', {}, h('b', {}, AGENT[t.agent].name), h('span', { title: t.title }, t.parentId ? t.title : t.role))),",
"h('span', { class: `track-name ${t.parentId ? 'child' : ''}` }, statusMark(t, false), h('i', { class: 'swatch' }), h('div', {}, h('b', {}, AGENT[t.agent].name), h('span', { title: t.title }, t.parentId ? t.title : t.role), t.model && h('span', { class: 'soft' }, t.model))),")

# --- styles: dotted unused, effort + context ring ---
sub('web/style.css', ".chip[aria-pressed=false] { color: var(--faint); } .chip[aria-pressed=false] .swatch { opacity: .3; }",
""".chip[aria-pressed=false] { color: var(--faint); border-style: dotted; } .chip[aria-pressed=false] .swatch { opacity: .3; }
.who button.off { color: var(--faint); border: 1px dotted var(--line-strong); }
.context-row { display: flex; align-items: center; gap: 14px; padding: 4px 2px 0; }
.ctx-ring { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--faint); }
.effort { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.effort-btn { height: 24px; padding: 0 9px; border: 1px solid var(--line-strong); border-radius: 12px; background: none; font-size: 12px; color: var(--soft); }
.effort-btn[aria-checked=true] { background: var(--fill); color: var(--ink); border-style: solid; }
.more-models summary { padding: 6px 9px; cursor: pointer; color: var(--faint); font-size: 12.5px; }""")
print('frontend ok')
