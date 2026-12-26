import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildTimeline, formatClock, framesUntil } from '../../src/recording-timeline.mjs';

const at = (...times) => times.map(time => ({ time }));

describe('buildTimeline', () => {
  test('shortens long pauses and keeps the short ones', () => {
    const { times, length } = buildTimeline(at(0.5, 1, 270, 270.25), { maxPause: 1 });
    assert.deepEqual(times, [0.5, 1, 2, 2.25]);
    assert.equal(length, 2.25);
  });

  test('speeds up a recording that is still too long', () => {
    const { times, length } = buildTimeline(at(1, 2, 3, 4), { maxPause: 1, maxLength: 2 });
    assert.deepEqual(times, [0.5, 1, 1.5, 2]);
    assert.equal(length, 2);
  });

  test('a time that goes back does not move the player back', () => {
    assert.deepEqual(buildTimeline(at(1, 0.5, 1.5)).times, [1, 1, 1.5]);
  });

  test('an empty recording has no length', () => {
    assert.deepEqual(buildTimeline([]), { times: [], length: 0 });
  });
});

test('framesUntil counts the frames at or before a time', () => {
  const times = [0, 1, 1, 2];
  assert.deepEqual([-1, 0, 1, 1.5, 2, 9].map(now => framesUntil(times, now)), [0, 1, 3, 3, 4, 4]);
});

test('formatClock', () => {
  assert.deepEqual([0, 59.9, 316.7, 3723].map(formatClock), ['0:00', '0:59', '5:16', '1:02:03']);
});
