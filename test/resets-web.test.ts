import assert from 'node:assert/strict';
import { test } from 'node:test';

(globalThis as any).window = { addEventListener() {} };
// @ts-ignore -- plain JavaScript, no types
const { resetsLine, creditLine, likelyRefused, refusedLine, claudeResetVisible, fullAgain } = await import('../web/resets.js');

const now = 1_700_000_000_000;
const window = (used: number) => ({ id: 'primary', label: '5 hours', used, minutes: 300, resetsAt: now + 3600_000 });

test('resetsLine words counts and the next expiry', () => {
  assert.equal(resetsLine(null), null);
  assert.equal(resetsLine({ count: 0, list: [] }), 'No saved resets.');
  assert.equal(resetsLine({ count: 1, list: [{ id: 'a', title: null, about: null, expiresAt: null }] }), '1 saved reset.');
  assert.match(resetsLine({ count: 2, list: [{ id: 'a', title: null, about: null, expiresAt: now }] })!, /^2 saved resets\. The next one expires /);
});

test('creditLine reads a reset without an expiry as does not expire', () => {
  assert.equal(creditLine({ id: 'a', title: null, about: null, expiresAt: null }), 'Saved reset · does not expire');
  assert.match(creditLine({ id: 'a', title: 'Big one', about: null, expiresAt: now }), /^Big one · expires /);
});

test('likelyRefused follows the 80% rule and the reset expiry', () => {
  const soon = { id: 'a', title: null, about: null, expiresAt: now + 24 * 3600_000 };
  const late = { id: 'b', title: null, about: null, expiresAt: now + 10 * 24 * 3600_000 };
  assert.equal(likelyRefused([window(0.15)], soon, now), false, '85% left, reset expires in 24 hours');
  assert.equal(likelyRefused([window(0.15)], late, now), true, '85% left, reset expires in 10 days');
  assert.equal(likelyRefused([window(0)], soon, now), true, '100% left: nothing used, so the 48-hour rule does not apply');
  assert.equal(likelyRefused([window(0.3)], late, now), false, '70% left');
  assert.equal(likelyRefused([window(0.15)], { id: 'c', title: null, about: null, expiresAt: null }, now), true, 'no expiry: only the 80% rule');
  assert.match(refusedLine(), /every limit still has 80% or more left/);
});

test('claudeResetVisible needs a signed-in plan', () => {
  assert.equal(claudeResetVisible({ note: null }), true);
  assert.equal(claudeResetVisible({ note: 'You use an API key, which is billed by use and has no plan limits.' }), false);
  assert.equal(claudeResetVisible({ note: 'Claude Code is not signed in.' }), false);
  assert.equal(claudeResetVisible({ note: 'Claude Code is not installed.' }), false);
  assert.equal(claudeResetVisible({ note: 'Claude Code reports no limits for this account.' }), false);
  assert.equal(claudeResetVisible(null), false);
});

test('fullAgain needs every limit at least 99% left', () => {
  assert.equal(fullAgain([{ used: 0 }]), true);
  assert.equal(fullAgain([{ used: 0 }, { used: 0.01 }]), true);
  assert.equal(fullAgain([{ used: 0 }, { used: 0.24 }]), false);
  assert.equal(fullAgain([]), false);
});
