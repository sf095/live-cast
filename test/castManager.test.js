const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const castManager = require('../services/castManager');

describe('castManager.startCast Chromecast HLS pre-flight', () => {
  let tempDir;
  let originalFfmpegBin;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-cast-preflight-'));
    originalFfmpegBin = process.env.FFMPEG_BIN;
  });

  afterEach(() => {
    if (originalFfmpegBin === undefined) {
      delete process.env.FFMPEG_BIN;
    } else {
      process.env.FFMPEG_BIN = originalFfmpegBin;
    }
    castManager.stopCasting('test cleanup');
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('fails fast with a clear ffmpeg diagnostic error when casting an HLS stream with broken ffmpeg', async () => {
    const brokenFfmpeg = path.join(tempDir, 'broken-ffmpeg');
    fs.writeFileSync(
      brokenFfmpeg,
      '#!/bin/sh\necho "dyld: Library not loaded: /opt/homebrew/opt/x265/lib/libx265.216.dylib" >&2\nkill -ABRT $$\n',
      { mode: 0o755 }
    );
    process.env.FFMPEG_BIN = brokenFfmpeg;

    const hlsUrl =
      'https://cdn.example.com/live/chuoinho/playlist.m3u8?wsSession=test-123&wsBindIP=2';

    const result = await castManager.startCast(
      hlsUrl,
      '192.168.2.162',
      { Referer: 'https://fhd-01.cctvsignal.xyz/' },
      'chromecast'
    );

    assert.equal(result.success, false);
    assert.match(result.error, /ffmpeg/i);
    assert.match(result.error, /Library not loaded/);

    const session = castManager.getSessionStatus();
    assert.equal(session.status, 'error');
    assert.ok(session.logs.some((line) => line.includes('ffmpeg')));
  });

  it('aborts without spawning processes when stopCasting is called during ffmpeg pre-flight', async () => {
    const slowFfmpeg = path.join(tempDir, 'slow-ffmpeg');
    fs.writeFileSync(slowFfmpeg, '#!/bin/sh\nsleep 0.25\nexit 0\n', { mode: 0o755 });
    process.env.FFMPEG_BIN = slowFfmpeg;

    const hlsUrl =
      'https://cdn.example.com/live/chuoinho/playlist.m3u8?wsSession=test-cancel';

    const castPromise = castManager.startCast(hlsUrl, '192.168.2.162', {}, 'chromecast');

    // Stop while checkFfmpegHealthAsync() is still running
    await new Promise((resolve) => setTimeout(resolve, 40));
    castManager.stopCasting('User clicked stop during pre-flight');

    const result = await castPromise;
    assert.equal(result.success, false);
    assert.match(result.error, /cancelled|superseded/i);

    const session = castManager.getSessionStatus();
    assert.equal(session.status, 'idle');
  });
});
