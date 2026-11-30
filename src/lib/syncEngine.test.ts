import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyHostPlaybackAction,
  computeExpectedPosition,
  computeJoinPosition,
  evaluateDriftCorrection,
  formatTimecode,
  type AuthoritativePlaybackState,
} from './syncEngine';

test('late joiner at 15:30 while playing starts at live timestamp plus video load latency', () => {
  const startMs = 1_700_000_000_000;
  const state: AuthoritativePlaybackState = {
    movieId: 1,
    isPlaying: true,
    positionSec: 930, // 15:30
    playbackRate: 1.0,
    lastSyncAtMs: startMs,
    durationSec: 5400,
  };

  // Suppose a new participant clicks Join, and their video takes 4.5s to buffer
  const videoReadyAtMs = startMs + 4500;
  const joinPos = computeJoinPosition(state, videoReadyAtMs, 0);
  assert.equal(joinPos, 934.5);
  assert.ok(joinPos > 930, 'late joiner must never restart at 00:00');
});

test('late joiner while paused starts exactly at paused position without advancing', () => {
  const startMs = 1_700_000_000_000;
  const state: AuthoritativePlaybackState = {
    movieId: 1,
    isPlaying: false,
    positionSec: 930,
    playbackRate: 1.5,
    lastSyncAtMs: startMs,
    durationSec: 5400,
  };

  const joinPos = computeJoinPosition(state, startMs + 12_000, 0);
  assert.equal(joinPos, 930);
});

test('playback rate scales elapsed progression accurately and clamps to duration', () => {
  const startMs = 1_700_000_000_000;
  const state: AuthoritativePlaybackState = {
    movieId: 2,
    isPlaying: true,
    positionSec: 100,
    playbackRate: 1.5,
    lastSyncAtMs: startMs,
    durationSec: 200,
  };

  assert.equal(computeExpectedPosition(state, startMs + 20_000), 130);
  assert.equal(computeExpectedPosition(state, startMs + 100_000), 200);
});

test('drift correction distinguishes within-tolerance, soft catch-up, and hard seek', () => {
  const now = 1_700_000_010_000;
  const state: AuthoritativePlaybackState = {
    movieId: 1,
    isPlaying: true,
    positionSec: 50,
    playbackRate: 1.0,
    lastSyncAtMs: now - 10_000, // expected = 60s
    durationSec: 3600,
  };

  const ok = evaluateDriftCorrection(59.7, state, now);
  assert.equal(ok.action, 'none');

  const behindSoft = evaluateDriftCorrection(58.8, state, now);
  assert.equal(behindSoft.action, 'soft_rate');
  if (behindSoft.action === 'soft_rate') {
    assert.ok(behindSoft.adjustedRate > 1.0);
  }

  const aheadSoft = evaluateDriftCorrection(61.2, state, now);
  assert.equal(aheadSoft.action, 'soft_rate');
  if (aheadSoft.action === 'soft_rate') {
    assert.ok(aheadSoft.adjustedRate < 1.0);
  }

  const wayBehind = evaluateDriftCorrection(45.0, state, now);
  assert.equal(wayBehind.action, 'hard_seek');
  assert.equal(wayBehind.targetSec, 60);
});

test('host transitions preserve live timestamp across pause, seek, and speed change', () => {
  const t0 = 1_700_000_000_000;
  let state: AuthoritativePlaybackState = {
    movieId: 1,
    isPlaying: true,
    positionSec: 0,
    playbackRate: 1.0,
    lastSyncAtMs: t0,
    durationSec: 1200,
  };

  // After 30s, host changes speed to 1.5x -> anchor becomes 30s
  state = applyHostPlaybackAction(state, { type: 'rate', playbackRate: 1.5 }, t0 + 30_000);
  assert.equal(state.positionSec, 30);
  assert.equal(state.playbackRate, 1.5);

  // After 10s at 1.5x (45s total), host pauses
  state = applyHostPlaybackAction(state, { type: 'pause' }, t0 + 40_000);
  assert.equal(state.isPlaying, false);
  assert.equal(state.positionSec, 45);

  // Host seeks to 600s while paused
  state = applyHostPlaybackAction(state, { type: 'seek', positionSec: 600 }, t0 + 45_000);
  assert.equal(state.positionSec, 600);
  assert.equal(state.isPlaying, false);
});

test('formatTimecode renders MM:SS and H:MM:SS cleanly', () => {
  assert.equal(formatTimecode(0), '00:00');
  assert.equal(formatTimecode(930), '15:30');
  assert.equal(formatTimecode(3665), '1:01:05');
});
