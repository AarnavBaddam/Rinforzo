import assert from 'node:assert/strict';
import { test } from 'node:test';

// @ts-ignore -- plain JavaScript, no types
const { answeredIds, describe, isAnswer, isQuestion, speaks, stepKey, toolCalls, waitingFor } = await import('../web/log.js');

const ev = (over: any = {}) => ({ seq: 1, taskId: 'r', agent: 'claude', kind: 'told', data: { from: 'user', id: 'q1', text: 'How long?' }, ...over });
const question = (over: any = {}) => ev({ data: { from: 'user', id: 'q1', text: 'How long?', ask: true }, ...over });

test('a question counts as a step, and an answer too', () => {
  assert.equal(speaks(question(), new Map()), true);
  assert.equal(speaks(ev({ kind: 'replied', data: { ids: ['q1'], text: 'Soon.' } }), new Map()), true);
  assert.equal(isQuestion(question()), true);
  assert.equal(isQuestion(ev()), false);
  assert.equal(isAnswer(ev({ kind: 'replied', data: { ids: [] } })), true);
});

test('answer_user is hidden when it worked and shown when it failed', () => {
  const call = (ok: boolean) => [
    ev({ kind: 'tool_start', data: { id: 'c1', name: 'answer_user' } }),
    ev({ seq: 2, kind: 'tool_end', data: { id: 'c1', name: 'answer_user', ok } }),
  ];
  const okCalls = toolCalls(call(true));
  assert.equal(speaks(call(true)[0], okCalls), false);
  assert.equal(speaks(call(true)[1], okCalls), false);
  const badCalls = toolCalls(call(false));
  assert.equal(speaks(call(false)[0], badCalls), true);
  assert.equal(speaks(call(false)[1], badCalls), false);
});

test('describe for a replied event, with and without saved text', () => {
  assert.equal(describe(ev({ kind: 'replied', data: { ids: ['q1'] } }), new Map())[0], 'This answer was not saved.');
});

test('a question key changes when it is answered and when the run ends', () => {
  const events = [question()];
  assert.equal(waitingFor(question(), events, false), true);
  assert.equal(waitingFor(question(), [...events, ev({ seq: 2, kind: 'replied', data: { ids: ['q1'], text: 'Soon.' } })], false), false);
  assert.equal(waitingFor(question(), events, true), false);
  assert.deepEqual(answeredIds([...events, ev({ seq: 2, kind: 'replied', data: { ids: ['q1'] } })]), new Set(['q1']));
  const waiting = stepKey(question(), new Map(), true);
  assert.notEqual(waiting, stepKey(question(), new Map(), false));
  assert.equal(waiting, stepKey(question(), new Map(), true));
});
