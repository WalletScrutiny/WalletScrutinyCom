/**
 * When to show each part of a recording, in player seconds.
 *
 * A build prints a line and then works silently for minutes. Played as recorded, that is
 * a still picture, so no pause is longer than `maxPause`, and a recording that is still
 * long after that is sped up as a whole to fit `maxLength`. Only the timing changes: every
 * frame is shown, in order, and the player displays the recording's own clock.
 *
 * @param {{ time: number }[]} frames of parseAsciicast
 * @param {{ maxPause?: number, maxLength?: number }} [options] in seconds
 * @returns {{ times: number[], length: number }} the player time of each frame
 */
export function buildTimeline(frames, { maxPause = 1.1, maxLength = 30 } = {}) {
  const times = [];
  let clock = 0;
  let before = 0;
  for (const { time } of frames) {
    clock += Math.min(Math.max(time - before, 0), maxPause);
    before = Math.max(time, before);
    times.push(clock);
  }
  if (clock > maxLength) {
    const factor = maxLength / clock;
    return { times: times.map(time => time * factor), length: maxLength };
  }
  return { times, length: clock };
}

/** How many frames are on screen at this player time. */
export function framesUntil(times, now) {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (times[middle] <= now) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** Seconds as a clock: 5:16, or 1:02:03 from an hour on. */
export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const pad = value => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(total % 60)}`
    : `${minutes}:${pad(total % 60)}`;
}
