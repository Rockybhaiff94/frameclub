import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTicketExpiringSoon,
  parseStreamTicketExpMs,
  PlaybackOperationCoordinator,
} from './playbackOperations.ts';
import {
  createStreamTicket,
  revokeRoomStreamTickets,
  verifyStreamTicketDetailed,
} from './security.ts';

test('PlaybackOperationCoordinator cancels obsolete rapid audio switches and preserves play/pause state', () => {
  const coord = new PlaybackOperationCoordinator();

  // User starts switching Hindi -> English while playing at 120s
  const op1 = coord.start({
    type: 'audio_switch',
    targetPositionSec: 120,
    targetAudioTrackIdx: 1,
    wasPlaying: true,
    label: 'English',
  });
  assert.equal(coord.isCurrent(op1.opId), true);

  // Rapidly switches English -> Hindi before English finishes loading
  const op2 = coord.start({
    type: 'audio_switch',
    targetPositionSec: 120,
    targetAudioTrackIdx: 0,
    wasPlaying: true,
    label: 'Hindi',
  });
  assert.equal(coord.isCurrent(op1.opId), false);
  assert.equal(coord.isCurrent(op2.opId), true);
  assert.equal(op1.status, 'cancelled');

  // Completing obsolete op1 is a no-op
  assert.equal(coord.complete(op1.opId), null);

  // Completing latest op2 succeeds and preserves wasPlaying=true & position=120
  const done = coord.complete(op2.opId);
  assert.ok(done);
  assert.equal(done.targetAudioTrackIdx, 0);
  assert.equal(done.targetPositionSec, 120);
  assert.equal(done.wasPlaying, true);

  // Paused switch preserves wasPlaying=false
  const op3 = coord.start({
    type: 'audio_switch',
    targetPositionSec: 600,
    targetAudioTrackIdx: 1,
    wasPlaying: false,
    label: 'English',
  });
  const donePaused = coord.complete(op3.opId);
  assert.ok(donePaused);
  assert.equal(donePaused.wasPlaying, false);
});

test('verifyStreamTicketDetailed distinguishes expired tickets from tampered/revoked tickets', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const validTicket = createStreamTicket({ movieId: 628310440, userId: 7, roomId: 42 }, 3600);
  const validRes = verifyStreamTicketDetailed(validTicket, 628310440, nowSec);
  assert.equal(validRes.ok, true);

  // Expired ticket (after 3601s) -> reason: 'expired'
  const expRes = verifyStreamTicketDetailed(validTicket, 628310440, nowSec + 3605);
  assert.equal(expRes.ok, false);
  if (!expRes.ok) assert.equal(expRes.reason, 'expired');

  // Tampered ticket -> reason: 'invalid'
  const badRes = verifyStreamTicketDetailed(`${validTicket}tamper`, 628310440, nowSec);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.reason, 'invalid');

  // Movie mismatch -> reason: 'mismatch'
  const mismatchRes = verifyStreamTicketDetailed(validTicket, 999999, nowSec);
  assert.equal(mismatchRes.ok, false);
  if (!mismatchRes.ok) assert.equal(mismatchRes.reason, 'mismatch');

  // Revoked room -> reason: 'revoked'
  revokeRoomStreamTickets(42, 600);
  const revokedRes = verifyStreamTicketDetailed(validTicket, 628310440, nowSec);
  assert.equal(revokedRes.ok, false);
  if (!revokedRes.ok) assert.equal(revokedRes.reason, 'revoked');

  // Client expiry parsing detects approaching expiry
  const url = `/api/movies/628310440/stream?ticket=${encodeURIComponent(validTicket)}`;
  const expMs = parseStreamTicketExpMs(url);
  assert.ok(typeof expMs === 'number' && expMs > Date.now());
  assert.equal(isTicketExpiringSoon(url, Date.now(), 180), false);
  assert.equal(isTicketExpiringSoon(url, expMs! - 60_000, 180), true);
});

test('PlaybackOperationCoordinator coordinates seek pause-until-ready and preserves wasPlaying', () => {
  const coord = new PlaybackOperationCoordinator();
  // Rapid seek 1 while playing -> records wasPlaying: true
  const s1 = coord.start({
    type: 'seek',
    targetPositionSec: 120,
    targetAudioTrackIdx: 0,
    wasPlaying: true,
  });
  // Rapid seek 2 supersedes seek 1 while preserving original wasPlaying
  const existing = coord.getActive();
  const preservedPlaying = existing?.type === 'seek' ? existing.wasPlaying : false;
  const s2 = coord.start({
    type: 'seek',
    targetPositionSec: 360,
    targetAudioTrackIdx: 0,
    wasPlaying: preservedPlaying,
  });
  assert.equal(coord.isCurrent(s1.opId), false);
  assert.equal(coord.isCurrent(s2.opId), true);
  assert.equal(coord.complete(s1.opId), null);

  const completed = coord.complete(s2.opId);
  assert.ok(completed);
  assert.equal(completed.type, 'seek');
  assert.equal(completed.targetPositionSec, 360);
  assert.equal(completed.wasPlaying, true);

  // Seek while paused -> must stay paused when completed
  const s3 = coord.start({
    type: 'seek',
    targetPositionSec: 500,
    targetAudioTrackIdx: 0,
    wasPlaying: false,
  });
  const completedPaused = coord.complete(s3.opId);
  assert.ok(completedPaused);
  assert.equal(completedPaused.wasPlaying, false);
});
