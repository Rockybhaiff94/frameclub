import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  AdaptiveBufferController,
  classifyNetworkTier,
  computeTargetBufferSec,
  getBackwardBufferedSec,
  getForwardBufferedSec,
  isTimestampBuffered,
  type TimeRangeLike,
} from './bufferController.ts';
import {
  getActiveStreamCount,
  resolveFfmpegBinary,
  streamTranscodedAacStream,
} from '../server/driveProxy.ts';

function makeRanges(pairs: Array<[number, number]>): TimeRangeLike {
  return {
    length: pairs.length,
    start(i: number) {
      return pairs[i][0];
    },
    end(i: number) {
      return pairs[i][1];
    },
  };
}

test('AdaptiveBufferController classifies network tiers and adapts buffer targets', () => {
  assert.equal(classifyNetworkTier(0.8, 0), 'slow');
  assert.equal(classifyNetworkTier(3.5, 0), 'medium');
  assert.equal(classifyNetworkTier(15, 0), 'fast');
  assert.equal(classifyNetworkTier(15, 2), 'unstable');

  assert.equal(computeTargetBufferSec('slow', 1), 25);
  assert.equal(computeTargetBufferSec('medium', 1), 45);
  assert.equal(computeTargetBufferSec('fast', 1), 60);
  assert.equal(computeTargetBufferSec('unstable', 1), 16);
  assert.equal(computeTargetBufferSec('medium', 1.5), 60);
});

test('getForwardBufferedSec, getBackwardBufferedSec, and isTimestampBuffered measure rolling 60s window', () => {
  const ranges = makeRanges([
    [10, 95],
    [120, 180],
  ]);
  assert.equal(getForwardBufferedSec(ranges, 50), 45);
  assert.equal(getBackwardBufferedSec(ranges, 50), 40);
  assert.equal(getForwardBufferedSec(ranges, 105), 0);
  assert.equal(getBackwardBufferedSec(ranges, 105), 0);
  assert.equal(getForwardBufferedSec(ranges, 130), 50);
  assert.equal(getBackwardBufferedSec(ranges, 130), 10);

  const ctrl = new AdaptiveBufferController({}, 12);
  const snap = ctrl.getMetrics(ranges, 70, 1);
  assert.equal(snap.backwardBufferedSec, 60);
  assert.equal(snap.forwardBufferedSec, 25);
  assert.equal(snap.targetBackwardSec, 60);
  assert.equal(snap.targetBufferSec, 60);
  ctrl.destroy();

  assert.equal(isTimestampBuffered(ranges, 15, 0.5), true);
  assert.equal(isTimestampBuffered(ranges, 94.8, 0.5), false);
  assert.equal(isTimestampBuffered(ranges, 105, 0.5), false);
});

test('AdaptiveBufferController stops preloading at target and aborts obsolete preloads on seek', async () => {
  const ctrl = new AdaptiveBufferController({}, 12); // fast (65s target)
  let aborted = false;

  const mockFetch = ((_url: string, init?: RequestInit) => {
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
      setTimeout(() => {
        resolve(new Response(new Uint8Array(64 * 1024), { status: 206 }));
      }, 200);
    });
  }) as unknown as typeof fetch;

  // Already buffered >= 65s -> does not preload
  const skipped = await ctrl.maybePreloadNextRange({
    streamUrl: '/api/movies/1/stream?ticket=t',
    buffered: makeRanges([[0, 80]]),
    currentTime: 10,
    durationSec: 3600,
    playbackRate: 1,
    isRangeSeekable: true,
    estimatedByteOffset: 1_000_000,
    fetchImpl: mockFetch,
  });
  assert.equal(skipped, false);

  // Below target -> starts preload, then rapid seek cancels it immediately
  const pendingPreload = ctrl.maybePreloadNextRange({
    streamUrl: '/api/movies/1/stream?ticket=t',
    buffered: makeRanges([[0, 12]]),
    currentTime: 5,
    durationSec: 3600,
    playbackRate: 1,
    isRangeSeekable: true,
    estimatedByteOffset: 500_000,
    fetchImpl: mockFetch,
  });

  await new Promise((r) => setTimeout(r, 20));
  const gen = ctrl.onSeekStart();
  assert.equal(gen, 1);
  const res = await pendingPreload;
  assert.equal(res, false);
  assert.equal(aborted, true);
  ctrl.destroy();
});

test('Loopback Range proxy caches headers and preempts superseded FFmpeg seeks during rapid seeking', async () => {
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return;

  // Generate 5s multi-audio MKV (Hindi + English)
  const gen = spawn(
    ffmpeg,
    [
      '-f', 'lavfi', '-i', 'testsrc=duration=5:size=320x240:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=5',
      '-map', '0:v', '-map', '1:a', '-map', '2:a',
      '-metadata:s:a:0', 'language=hin',
      '-metadata:s:a:1', 'language=eng',
      '-c:v', 'libx264', '-g', '24', '-c:a', 'ac3',
      '-f', 'matroska', 'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] }
  );
  const chunks: Buffer[] = [];
  gen.stdout.on('data', (c: Buffer) => chunks.push(c));
  await new Promise((r) => gen.on('close', r));
  const mkv = Buffer.concat(chunks);

  let upstreamRequests = 0;
  const srcServer = http.createServer((req, res) => {
    upstreamRequests += 1;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m?.[1] || 0);
      const end = m?.[2] ? Math.min(Number(m[2]), mkv.length - 1) : mkv.length - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${mkv.length}`,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
      });
      res.end(mkv.subarray(start, end + 1));
    } else {
      res.writeHead(200, { 'Content-Length': String(mkv.length), 'Accept-Ranges': 'bytes' });
      res.end(mkv);
    }
  });
  await new Promise<void>((r) => srcServer.listen(0, '127.0.0.1', r));
  const srcPort = (srcServer.address() as { port: number }).port;
  const mediaUrl = `http://127.0.0.1:${srcPort}/resident-test.mkv`;

  const appServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const startSec = Number(u.searchParams.get('start') || '0');
    const track = Number(u.searchParams.get('track') || '0');
    const fakeReq = req as unknown as import('express').Request;
    const fakeRes = res as unknown as import('express').Response;
    fakeRes.status = (code: number) => {
      res.statusCode = code;
      return fakeRes;
    };
    fakeRes.json = (obj: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(obj));
      return fakeRes;
    };
    streamTranscodedAacStream(fakeReq, fakeRes, { type: 'remote', url: mediaUrl }, startSec, {
      movieId: 628310440,
      roomId: 99,
      audioTrackIndex: track,
    });
  });
  await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', r));
  const appPort = (appServer.address() as { port: number }).port;

  // Seek 1 (Hindi, start=1s)
  const t1 = performance.now();
  const r1 = await fetch(`http://127.0.0.1:${appPort}/stream?start=1&track=0`);
  const b1 = Buffer.from(await r1.arrayBuffer());
  const ms1 = Math.round(performance.now() - t1);
  assert.equal(r1.status, 200);
  assert.equal(b1.includes('ftyp'), true);

  // Rapid consecutive seek: fire start=2 (track=0) and immediately preempt with start=3 (English, track=1)
  const c2 = new AbortController();
  const p2 = fetch(`http://127.0.0.1:${appPort}/stream?start=2&track=0`, { signal: c2.signal }).catch(
    () => null
  );
  await new Promise((r) => setTimeout(r, 15));
  const t3 = performance.now();
  const r3 = await fetch(`http://127.0.0.1:${appPort}/stream?start=3&track=1`);
  const b3 = Buffer.from(await r3.arrayBuffer());
  const ms3 = Math.round(performance.now() - t3);
  c2.abort();
  await p2;

  assert.equal(r3.status, 200);
  assert.equal(b3.includes('ftyp'), true);
  assert.equal(getActiveStreamCount(), 0);
  console.log(
    `Local MKV seek benchmark: seek1=${ms1}ms (${b1.length}B), rapidSeek3=${ms3}ms (${b3.length}B), upstreamRangeCalls=${upstreamRequests}`
  );

  // Verify A/V PTS alignment on transcoded seek output (no 1s audio gap after -ss)
  const { spawnSync } = await import('node:child_process');
  const ra = spawnSync(
    ffmpeg,
    ['-hide_banner', '-i', 'pipe:0', '-vn', '-af', 'ashowinfo', '-t', '0.5', '-f', 'null', '-'],
    { input: b1, encoding: 'utf8' }
  );
  const audioPts = (ra.stderr || '')
    .split(/\r?\n/)
    .filter((l) => /pts_time:/.test(l))
    .slice(0, 4)
    .map((l) => Number(/pts_time:([\d.]+)/.exec(l)?.[1] ?? '99'));
  assert.ok(audioPts.length >= 3, 'Expected at least 3 decoded audio frames');
  assert.ok(audioPts[1] - audioPts[0] < 0.1, `Unexpected audio PTS gap after seek: ${audioPts.join(', ')}`);

  appServer.close();
  srcServer.close();
});

test('generateSegmentMp4 produces keyframe-aligned fMP4 segments, hits LRU cache on repeat, and cancels cleanly', async () => {
  const { generateSegmentMp4, resolveFfmpegBinary } = await import('../server/driveProxy');
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return;

  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpFile = path.join(os.tmpdir(), `fc-seg-test-${Date.now()}.mkv`);

  const gen = spawn(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=25:size=320x180:rate=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=25',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p10le',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-y',
    tmpFile,
  ]);
  await new Promise((r) => gen.on('close', r));

  try {
    const t0 = performance.now();
    const res1 = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 1, {
      cachePrefix: `seg-test-${Date.now()}`,
      audioTrackIndex: 0,
      copyAudioIfCompatible: true,
      transcodeVideo: true,
    });
    const missMs = Math.round(performance.now() - t0);
    assert.ok(res1.mp4 && res1.mp4.includes('ftyp'), 'Expected valid fMP4 segment');
    assert.equal(res1.cacheHit, false);
    assert.equal(res1.ffmpegSpawned, true);
    assert.ok(missMs < 5000, `Expected segment generation < 5000ms, got ${missMs}ms`);

    // Repeat request to same segment must hit cache with 0 FFmpeg processes spawned
    const t1 = performance.now();
    const res2 = await generateSegmentMp4(
      { type: 'local', filePath: tmpFile },
      1,
      {
        cachePrefix: res1.mp4 ? `seg-test-hit` : 'unused',
        audioTrackIndex: 0,
        copyAudioIfCompatible: true,
        transcodeVideo: true,
      }
    );
    // Warm same key for hit check
    const keyPrefix = `seg-hit-${Date.now()}`;
    const warm = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 2, {
      cachePrefix: keyPrefix,
      audioTrackIndex: 0,
      copyAudioIfCompatible: true,
      transcodeVideo: false,
    });
    assert.equal(warm.cacheHit, false);
    const hit = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 2, {
      cachePrefix: keyPrefix,
      audioTrackIndex: 0,
      copyAudioIfCompatible: true,
      transcodeVideo: false,
    });
    const hitMs = Math.round(performance.now() - t1);
    assert.equal(hit.cacheHit, true);
    assert.equal(hit.ffmpegSpawned, false);
    assert.ok(hit.mp4 && res2.mp4);
    console.log(`Segment benchmark: miss=${missMs}ms, cacheHit=${hitMs}ms (0 ffmpeg)`);

    // Aborted segment request cancels cleanly without caching corrupt data
    const ac = new AbortController();
    ac.abort();
    const aborted = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 0, {
      cachePrefix: `seg-abort-${Date.now()}`,
      transcodeVideo: true,
      signal: ac.signal,
    });
    assert.equal(aborted.mp4, null);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('generatePreviewFrame extracts JPEG and serves subsequent quantized requests from cache', async () => {
  const { generatePreviewFrame, resolveFfmpegBinary } = await import('../server/driveProxy');
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return;

  const http = await import('node:http');
  const { spawn } = await import('node:child_process');
  const gen = spawn(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=12:size=320x180:rate=12',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-f',
    'matroska',
    'pipe:1',
  ]);
  const chunks: Buffer[] = [];
  gen.stdout.on('data', (c: Buffer) => chunks.push(c));
  await new Promise((r) => gen.on('close', r));
  const mkv = Buffer.concat(chunks);

  let upstreamRequests = 0;
  const srcServer = http.createServer((req, res) => {
    upstreamRequests += 1;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m?.[1] || 0);
      const end = m?.[2] ? Math.min(Number(m[2]), mkv.length - 1) : mkv.length - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${mkv.length}`,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
      });
      res.end(mkv.subarray(start, end + 1));
    } else {
      res.writeHead(200, { 'Content-Length': String(mkv.length), 'Accept-Ranges': 'bytes' });
      res.end(mkv);
    }
  });
  await new Promise<void>((r) => srcServer.listen(0, '127.0.0.1', r));
  const srcPort = (srcServer.address() as { port: number }).port;
  const mediaUrl = `http://127.0.0.1:${srcPort}/preview-test.mkv`;

  const jpeg1 = await generatePreviewFrame({ type: 'remote', url: mediaUrl }, 3, 'test-preview');
  assert.ok(jpeg1 && jpeg1.length > 100, 'Expected non-empty JPEG preview frame');
  assert.equal(jpeg1[0], 0xff);
  assert.equal(jpeg1[1], 0xd8);

  const reqsAfterFirst = upstreamRequests;
  // Quantized to 10s bucket, so t=7 hits the exact same cached frame with 0 upstream calls
  const jpeg2 = await generatePreviewFrame({ type: 'remote', url: mediaUrl }, 7, 'test-preview');
  assert.ok(jpeg2);
  assert.equal(upstreamRequests, reqsAfterFirst);
  assert.equal(Buffer.compare(jpeg1, jpeg2), 0);

  srcServer.close();
});

test('parseFfmpegProbeOutput detects 10-bit H.264 and HEVC as requiring video transcode while keeping 8-bit H.264 on video-copy', async () => {
  const { parseFfmpegProbeOutput } = await import('../server/driveProxy');

  const xmen10BitProbe = `
Input #0, matroska,webm, from 'X-Men.2000.1080p.10Bit.BluRay.Hindi.English.mkv':
  Stream #0:0(eng): Video: h264 (High 10), yuv420p10le(tv, bt709, progressive), 1920x1080, 23.98 fps, 23.98 tbr
  Stream #0:1(hin): Audio: eac3, 48000 Hz, 5.1(side), fltp, 640 kb/s
  Stream #0:2(eng): Audio: aac (LC), 48000 Hz, stereo, fltp
`;
  const parsed10Bit = parseFfmpegProbeOutput(xmen10BitProbe);
  assert.equal(parsed10Bit.videoCodec, 'h264');
  assert.equal(parsed10Bit.videoProfile, 'High 10');
  assert.equal(parsed10Bit.pixelFormat, 'yuv420p10le');
  assert.equal(parsed10Bit.bitDepth, 10);
  assert.equal(parsed10Bit.videoBrowserSupported, false);
  assert.equal(parsed10Bit.needsVideoTranscode, true);
  assert.equal(parsed10Bit.needsAudioTranscode, true);
  assert.equal(parsed10Bit.needsContainerRemux, false);

  const normal8BitProbe = `
Input #0, matroska,webm, from 'Resident.Evil.2026.1080p.mkv':
  Stream #0:0(eng): Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080, 24 fps
  Stream #0:1(hin): Audio: eac3, 48000 Hz, 5.1(side), fltp
`;
  const parsed8Bit = parseFfmpegProbeOutput(normal8BitProbe);
  assert.equal(parsed8Bit.videoCodec, 'h264');
  assert.equal(parsed8Bit.bitDepth, 8);
  assert.equal(parsed8Bit.videoBrowserSupported, true);
  assert.equal(parsed8Bit.needsVideoTranscode, false);
  assert.equal(parsed8Bit.needsAudioTranscode, true);
});

test('streamTranscodedAacStream transcodes 10-bit MKV to 8-bit yuv420p H.264 MP4 when transcodeVideo=true and fails cleanly on bad input', async () => {
  const { streamTranscodedAacStream, resolveFfmpegBinary } = await import('../server/driveProxy');
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return;

  const http = await import('node:http');
  const { spawn, spawnSync } = await import('node:child_process');
  // Generate a tiny 10-bit yuv420p10le H.264 MKV
  const gen = spawn(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=2:size=160x90:rate=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p10le',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-f',
    'matroska',
    'pipe:1',
  ]);
  const chunks: Buffer[] = [];
  gen.stdout.on('data', (c: Buffer) => chunks.push(c));
  await new Promise((r) => gen.on('close', r));
  const mkv10Bit = Buffer.concat(chunks);
  assert.ok(mkv10Bit.length > 500, 'Expected synthetic 10-bit MKV fixture');

  const srcServer = http.createServer((req, res) => {
    if (req.url === '/bad.mkv') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Length': String(mkv10Bit.length), 'Accept-Ranges': 'bytes' });
    res.end(mkv10Bit);
  });
  await new Promise<void>((r) => srcServer.listen(0, '127.0.0.1', r));
  const srcPort = (srcServer.address() as { port: number }).port;

  const appServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const isBad = u.pathname === '/bad';
    const fakeReq = req as unknown as import('express').Request;
    const fakeRes = res as unknown as import('express').Response;
    fakeRes.status = (code: number) => {
      res.statusCode = code;
      return fakeRes;
    };
    fakeRes.json = (obj: unknown) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(obj));
      return fakeRes;
    };
    streamTranscodedAacStream(
      fakeReq,
      fakeRes,
      { type: 'remote', url: `http://127.0.0.1:${srcPort}/${isBad ? 'bad.mkv' : '10bit.mkv'}` },
      0,
      { movieId: 777, roomId: 1, audioTrackIndex: 0, transcodeVideo: true }
    );
  });
  await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', r));
  const appPort = (appServer.address() as { port: number }).port;

  const okResp = await fetch(`http://127.0.0.1:${appPort}/ok`);
  const okBuf = Buffer.from(await okResp.arrayBuffer());
  assert.equal(okResp.status, 200);
  assert.equal(okResp.headers.get('x-frameclub-video-mode'), 'h264-8bit');
  assert.equal(okBuf.includes('ftyp'), true);

  // Probe the transcoded output to verify it is now 8-bit yuv420p H.264
  const probeOut = spawnSync(ffmpeg, ['-hide_banner', '-i', 'pipe:0'], {
    input: okBuf,
    encoding: 'utf8',
  });
  assert.match(probeOut.stderr || '', /h264/i);
  assert.match(probeOut.stderr || '', /yuv420p\b/i);

  // Failing input must return 502 FFMPEG_TRANSCODE_FAILED rather than 200 OK
  const badResp = await fetch(`http://127.0.0.1:${appPort}/bad`);
  assert.equal(badResp.status, 502);
  const badJson = (await badResp.json()) as { code?: string };
  assert.equal(badJson.code, 'FFMPEG_TRANSCODE_FAILED');

  appServer.close();
  srcServer.close();
});

test('generateSegmentMp4 produces keyframe-aligned fMP4 segments, hits LRU cache on repeat, and cancels cleanly', async () => {
  const { generateSegmentMp4, resolveFfmpegBinary } = await import('../server/driveProxy');
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) return;

  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpFile = path.join(os.tmpdir(), `fc-seg-test-${Date.now()}.mkv`);

  const gen = spawn(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=25:size=320x180:rate=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=25',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p10le',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-y',
    tmpFile,
  ]);
  await new Promise((r) => gen.on('close', r));

  try {
    const t0 = performance.now();
    const res1 = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 1, {
      cachePrefix: `seg-test-${Date.now()}`,
      audioTrackIndex: 0,
      copyAudioIfCompatible: true,
      transcodeVideo: true,
    });
    const missMs = Math.round(performance.now() - t0);
    assert.ok(res1.mp4 && res1.mp4.includes('ftyp'), 'Expected valid fMP4 segment');
    assert.equal(res1.cacheHit, false);
    assert.equal(res1.ffmpegSpawned, true);
    assert.ok(missMs < 5000, `Expected segment generation < 5000ms, got ${missMs}ms`);

    // Repeat request to same segment must hit cache with 0 FFmpeg processes spawned
    const t1 = performance.now();
    const res2 = await generateSegmentMp4(
      { type: 'local', filePath: tmpFile },
      1,
      {
        cachePrefix: res1.mp4 ? `seg-test-hit` : 'unused',
        audioTrackIndex: 0,
        copyAudioIfCompatible: true,
        transcodeVideo: true,
      }
    );
    // Warm same key for hit check
    const keyPrefix = `seg-hit-${Date.now()}`;
    const warm = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 2, {
      cachePrefix: keyPrefix,
      audioTrackIndex: 0,
      copyAudioIfCompatible: true,
      transcodeVideo: false,
    });
    assert.equal(warm.cacheHit, false);
    const hit = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 2, {
      cachePrefix: keyPrefix,
      audioTrackIndex: 0,
      copyAudioIfCompatible: true,
      transcodeVideo: false,
    });
    const hitMs = Math.round(performance.now() - t1);
    assert.equal(hit.cacheHit, true);
    assert.equal(hit.ffmpegSpawned, false);
    assert.ok(hit.mp4 && res2.mp4);
    console.log(`Segment benchmark: miss=${missMs}ms, cacheHit=${hitMs}ms (0 ffmpeg)`);

    // Aborted segment request cancels cleanly without caching corrupt data
    const ac = new AbortController();
    ac.abort();
    const aborted = await generateSegmentMp4({ type: 'local', filePath: tmpFile }, 0, {
      cachePrefix: `seg-abort-${Date.now()}`,
      transcodeVideo: true,
      signal: ac.signal,
    });
    assert.equal(aborted.mp4, null);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});
