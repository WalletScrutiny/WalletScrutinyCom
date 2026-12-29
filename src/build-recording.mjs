/**
 * The build recording on a page: a terminal that replays an asciicast in place.
 * The markup is _includes/build-recording.html, the styles _sass/_build-recording.scss.
 *
 * It opens on the finished log, so the result is readable without pressing anything, and
 * plays only when asked. The log viewer of a verification (build-log-viewer.mjs) shows the
 * same kind of file as plain text; both read it with asciicast.mjs and terminal-lines.mjs.
 */
import { parseAsciicast } from './asciicast.mjs';
import { TerminalLines, renderTerminalLine } from './terminal-lines.mjs';
import { buildTimeline, formatClock, framesUntil } from './recording-timeline.mjs';

const TAG = /^\[(OK|INFO|WARN|WARNING|ERROR)\]/;

/** The scripts print plain text: their [OK] and [INFO] tags get a colour here. */
function renderLine(line) {
  const element = renderTerminalLine(line);
  const text = line.toString();
  const tag = line.isStyled ? null : TAG.exec(text);
  if (tag) {
    const span = document.createElement('span');
    span.className = `build-recording__tag build-recording__tag--${tag[1].toLowerCase()}`;
    span.textContent = tag[0];
    element.replaceChildren(span, text.slice(tag[0].length));
  } else if (/^verdict:\s/.test(text)) {
    element.classList.add('build-recording__verdict-line');
  }
  return element;
}

export function setUpBuildRecording(root, recording) {
  const find = name => root.querySelector(`.build-recording__${name}`);
  const screen = find('screen');
  const linesBox = find('lines');
  const overlay = find('overlay');
  const toggle = find('toggle');
  const seek = find('seek');
  const clock = find('clock');
  const { frames, duration } = recording;
  const { times, length } = buildTimeline(frames);

  let terminal = new TerminalLines();
  let shown = 0;
  let position = 0;
  let playing = false;
  let lastTick = 0;

  /** Show the first `count` frames. Going back starts over: a terminal has no undo. */
  function showFrames(count) {
    if (count < shown) {
      terminal = new TerminalLines();
      shown = 0;
      linesBox.replaceChildren();
    }
    if (count === shown) {
      return;
    }
    // The last line on screen may still grow or be overwritten: redraw from there on.
    const firstChanged = Math.max(terminal.lines.length - 1, 0);
    for (; shown < count; shown++) {
      terminal.feed(frames[shown].text);
    }
    while (linesBox.childElementCount > firstChanged) {
      linesBox.lastElementChild.remove();
    }
    const added = document.createDocumentFragment();
    for (const line of terminal.lines.slice(firstChanged)) {
      added.append(renderLine(line));
    }
    linesBox.append(added);
    screen.scrollTop = screen.scrollHeight;
  }

  function update() {
    const count = framesUntil(times, position);
    showFrames(count);
    // The recording's own time, not the player's: a pause counts at its real length.
    const real = position >= length ? duration : frames[count - 1]?.time ?? 0;
    clock.textContent = `${formatClock(real)} / ${formatClock(duration)}`;
    seek.value = String(position);
    seek.style.setProperty('--played', `${length > 0 ? (position / length) * 100 : 100}%`);
    seek.setAttribute('aria-valuetext', `${formatClock(real)} of ${formatClock(duration)}`);
  }

  function setPlaying(value) {
    playing = value;
    root.classList.toggle('is-playing', playing);
    toggle.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    toggle.title = playing ? 'Pause' : 'Play';
  }

  function tick(now) {
    if (!playing) {
      return;
    }
    // A hidden tab stops the animation frames: do not jump ahead when it comes back.
    position = Math.min(position + Math.min((now - lastTick) / 1000, 0.25), length);
    lastTick = now;
    update();
    if (position >= length) {
      setPlaying(false);
      return;
    }
    requestAnimationFrame(tick);
  }

  function play() {
    if (position >= length) {
      position = 0;
    }
    overlay.hidden = true;
    setPlaying(true);
    lastTick = performance.now();
    requestAnimationFrame(tick);
  }

  overlay.addEventListener('click', () => {
    play();
    toggle.focus({ preventScroll: true });
  });
  toggle.addEventListener('click', () => (playing ? setPlaying(false) : play()));
  seek.addEventListener('input', () => {
    overlay.hidden = true;
    setPlaying(false);
    position = Number(seek.value);
    update();
  });

  // Before the first update: the screen has its height, and can scroll, only when ready.
  root.classList.add('is-ready');
  seek.max = String(length);
  position = length;
  update();
}

async function start(root) {
  try {
    const response = await fetch(root.dataset.recording);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const recording = parseAsciicast(await response.text());
    if (recording.frames.length === 0) {
      throw new Error('no output in the recording');
    }
    setUpBuildRecording(root, recording);
  } catch (error) {
    // The message in the markup, with its download link, stays.
    console.warn('build recording not loaded:', error);
    root.classList.add('is-failed');
  }
}

if (typeof document !== 'undefined') {
  document.querySelectorAll('.build-recording').forEach(root => void start(root));
}
