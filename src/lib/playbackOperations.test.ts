import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyMediaError,
  computeDisplayedMovieTime,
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

test('compat_switch preserves 18s position and play/pause intent across delayed media info', () => {
  const coord = new PlaybackOperationCoordinator();
  // Switching from normal stream at 18s -> compat_switch must preserve 18s and wasPlaying=true
  const c1 = coord.start({
    type: 'compat_switch',
    targetPositionSec: 18,
    targetAudioTrackIdx: 0,
    wasPlaying: true,
    label: 'Hindi',
  });
  const done1 = coord.complete(c1.opId);
  assert.ok(done1);
  assert.equal(done1.type, 'compat_switch');
  assert.equal(done1.targetPositionSec, 18);
  assert.equal(done1.wasPlaying, true);

  // Switching while paused must keep wasPlaying=false
  const c2 = coord.start({
    type: 'compat_switch',
    targetPositionSec: 44,
    targetAudioTrackIdx: 1,
    wasPlaying: false,
  });
  const done2 = coord.complete(c2.opId);
  assert.ok(done2);
  assert.equal(done2.targetPositionSec, 44);
  assert.equal(done2.wasPlaying, false);
});

test('computeDisplayedMovieTime freezes clock during black-screen recovery and updates after decoded frame', () => {
  // Metadata loaded (readyState=1) but no decoded frame yet -> holds recoveryTargetPosSec (44s)
  assert.equal(
    computeDisplayedMovieTime({
      videoReadyState: 1,
      videoCurrentTime: 0,
      hasDecodedFrame: false,
      compatMode: true,
      compatStartSec: 44,
      lastRenderedFramePosSec: 44,
      recoveryTargetPosSec: 44,
    }),
    44
  );

  // First frame decoded -> adds compatStartSec + videoCurrentTime
  assert.equal(
    computeDisplayedMovieTime({
      videoReadyState: 3,
      videoCurrentTime: 2.5,
      hasDecodedFrame: true,
      compatMode: true,
      compatStartSec: 44,
      lastRenderedFramePosSec: 44,
      recoveryTargetPosSec: null,
    }),
    46.5
  );
});

test('classifyMediaError distinguishes ticket expiry, Drive disconnect, FFmpeg failure, network, and 10-bit decode errors', () => {
  const expired = classifyMediaError({
    videoErrorCode: 4,
    httpStatus: 401,
    backendCode: 'STREAM_TICKET_EXPIRED',
    audioCompatMode: false,
    videoCompatMode: false,
    compatTried: false,
    videoCompatTried: false,
  });
  assert.equal(expired.category, 'ticket_expired');
  assert.equal(expired.canAutoRetryTicket, true);

  const driveOff = classifyMediaError({
    videoErrorCode: 4,
    httpStatus: 403,
    backendCode: 'DRIVE_DISCONNECTED',
    audioCompatMode: false,
    videoCompatMode: false,
    compatTried: false,
    videoCompatTried: false,
  });
  assert.equal(driveOff.category, 'drive_disconnected');

  const ffmpegFail = classifyMediaError({
    videoErrorCode: 4,
    httpStatus: 502,
    backendCode: 'FFMPEG_TRANSCODE_FAILED',
    audioCompatMode: true,
    videoCompatMode: false,
    compatTried: true,
    videoCompatTried: false,
  });
  assert.equal(ffmpegFail.category, 'ffmpeg_failed');
  assert.equal(ffmpegFail.canAutoSwitchVideoCompat, false);

  const netErr = classifyMediaError({
    videoErrorCode: 2,
    networkFailed: true,
    audioCompatMode: true,
    videoCompatMode: false,
    compatTried: true,
    videoCompatTried: false,
  });
  assert.equal(netErr.category, 'network');

  // When audioCompat is already active and browser throws decode/unsupported error -> escalates to 8-bit H.264 video compat
  const tenBitUnsupported = classifyMediaError({
    videoErrorCode: 4,
    httpStatus: 200,
    audioCompatMode: true,
    videoCompatMode: false,
    compatTried: true,
    videoCompatTried: false,
  });
  assert.equal(tenBitUnsupported.category, 'unsupported_format');
  assert.equal(tenBitUnsupported.canAutoSwitchVideoCompat, true);
});

test('PlaybackOperationCoordinator rejects stale generation completions and rapid distant seeks keep only newest target', () => {
  const coord = new PlaybackOperationCoordinator();

  // Seek from 1:20:24 (4824s) -> 45:17 (2717s) -> 1:39:50 (5990s) across stream generations
  const s1 = coord.start({
    type: 'seek',
    targetPositionSec: 4824,
    targetAudioTrackIdx: 0,
    wasPlaying: true,
    generation: 1,
  });
  const s2 = coord.start({
    type: 'seek',
    targetPositionSec: 2717,
    targetAudioTrackIdx: 0,
    wasPlaying: true,
    generation: 2,
  });
  const s3 = coord.start({
    type: 'seek',
    targetPositionSec: 5990,
    targetAudioTrackIdx: 1,
    wasPlaying: true,
    generation: 3,
  });

  // Stale seeked/canplay from gen 1 or 2 must be rejected
  assert.equal(coord.complete(s1.opId, 3), null);
  assert.equal(coord.complete(s2.opId, 3), null);
  assert.equal(coord.complete(s3.opId, 2), null);

  // Only matching opId + generation 3 completes at 5990s
  const done = coord.complete(s3.opId, 3);
  assert.ok(done);
  assert.equal(done.targetPositionSec, 5990);
  assert.equal(done.targetAudioTrackIdx, 1);
  assert.equal(done.wasPlaying, true);
});

test('buildSegmentUrl constructs segment 271 URLs for both website and Discord /.proxy/ paths', async () => {
  const { buildSegmentUrl, MSE_SEGMENT_DURATION_SEC } = await import('./mseSegmentPlayer.ts');
  const segIdx = Math.floor(2717 / MSE_SEGMENT_DURATION_SEC);
  assert.equal(segIdx, 271);

  const webUrl = buildSegmentUrl(
    'https://frameclub-backend.onrender.com/api/movies/1078664474/segments/0?ticket=abc',
    segIdx,
    1,
    true
  );
  assert.equal(
    webUrl,
    'https://frameclub-backend.onrender.com/api/movies/1078664474/segments/271?ticket=abc&audioTrack=1&videoCompat=h264'
  );

  const discordUrl = buildSegmentUrl(
    '/.proxy/api/movies/1078664474/segments/0?ticket=abc',
    segIdx,
    0,
    true
  );
  assert.equal(
    discordUrl,
    '/.proxy/api/movies/1078664474/segments/271?ticket=abc&audioTrack=0&videoCompat=h264'
  );
});
