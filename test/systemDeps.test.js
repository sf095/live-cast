const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  checkExecutable,
  checkExecutableAsync,
  checkSystemDependencies,
  isHlsUrl,
} = require('../services/systemDeps');

function writeScript(dir, name, content) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, content, { mode: 0o755 });
  return scriptPath;
}

describe('systemDeps.checkExecutable', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-cast-deps-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns ok: true when the binary exits with status 0', () => {
    const bin = writeScript(tempDir, 'ok-bin', '#!/bin/sh\necho "ok 1.0"\nexit 0\n');
    const result = checkExecutable(bin, ['--version']);
    assert.equal(result.ok, true);
    assert.equal(result.error, null);
  });

  it('returns ok: false with stderr details when the binary exits non-zero', () => {
    const bin = writeScript(
      tempDir,
      'broken-bin',
      '#!/bin/sh\necho "dyld: Library not loaded: libx265.216.dylib" >&2\nexit 1\n'
    );
    const result = checkExecutable(bin, ['-version']);
    assert.equal(result.ok, false);
    assert.match(result.error, /Library not loaded: libx265\.216\.dylib/);
  });

  it('returns ok: false when the binary crashes with SIGABRT', () => {
    const bin = writeScript(
      tempDir,
      'sigabrt-bin',
      '#!/bin/sh\necho "dyld: Library not loaded: /opt/homebrew/opt/x265/lib/libx265.216.dylib" >&2\nkill -ABRT $$\n'
    );
    const result = checkExecutable(bin, ['-version']);
    assert.equal(result.ok, false);
    assert.match(result.error, /Library not loaded|SIGABRT/);
  });

  it('returns ok: false when the binary does not exist', () => {
    const missing = path.join(tempDir, 'does-not-exist');
    const result = checkExecutable(missing, ['-version']);
    assert.equal(result.ok, false);
    assert.ok(result.error);
  });
});

describe('systemDeps.checkExecutableAsync', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-cast-deps-async-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns ok: true for a healthy binary', async () => {
    const bin = writeScript(tempDir, 'ok-bin', '#!/bin/sh\nexit 0\n');
    const result = await checkExecutableAsync(bin, ['-version']);
    assert.equal(result.ok, true);
    assert.equal(result.error, null);
  });

  it('returns ok: false with diagnostic detail when the binary crashes with SIGABRT', async () => {
    const bin = writeScript(
      tempDir,
      'crash-bin',
      '#!/bin/sh\necho "dyld: Library not loaded: libx265.216.dylib" >&2\nkill -ABRT $$\n'
    );
    const result = await checkExecutableAsync(bin, ['-version']);
    assert.equal(result.ok, false);
    assert.match(result.error, /Library not loaded: libx265\.216\.dylib/);
  });
});

describe('systemDeps.checkSystemDependencies', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-cast-sysdeps-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('marks ffmpeg as unhealthy and records the error when ffmpeg crashes', () => {
    const okBin = writeScript(tempDir, 'ok-bin', '#!/bin/sh\nexit 0\n');
    const brokenFfmpeg = writeScript(
      tempDir,
      'broken-ffmpeg',
      '#!/bin/sh\necho "dyld: Library not loaded: /opt/homebrew/opt/x265/lib/libx265.216.dylib" >&2\nkill -ABRT $$\n'
    );

    const { status, errors } = checkSystemDependencies({
      ytdlpBin: okBin,
      ffmpegBin: brokenFfmpeg,
      cattBin: okBin,
      atvremoteBin: okBin,
      shakaCandidates: [okBin],
      vlcPath: okBin,
    });

    assert.equal(status.ffmpeg, false);
    assert.equal(status.ytdlp, true);
    assert.match(errors.ffmpeg, /Library not loaded/);
  });

  it('marks ffmpeg as healthy when ffmpeg exits 0', () => {
    const okBin = writeScript(tempDir, 'ok-bin', '#!/bin/sh\nexit 0\n');

    const { status, errors } = checkSystemDependencies({
      ytdlpBin: okBin,
      ffmpegBin: okBin,
      cattBin: okBin,
      atvremoteBin: okBin,
      shakaCandidates: [okBin],
      vlcPath: okBin,
    });

    assert.equal(status.ffmpeg, true);
    assert.equal(errors.ffmpeg, undefined);
  });

  it('marks atvremote as available when the binary exists even if --version exits 1 (pyatv quirk)', () => {
    const okBin = writeScript(tempDir, 'ok-bin', '#!/bin/sh\nexit 0\n');
    const atvQuirkBin = writeScript(tempDir, 'atvremote', '#!/bin/sh\necho "atvremote 0.18.0"\nexit 1\n');

    const { status, errors } = checkSystemDependencies({
      ytdlpBin: okBin,
      ffmpegBin: okBin,
      cattBin: okBin,
      atvremoteBin: atvQuirkBin,
      shakaCandidates: [okBin],
      vlcPath: okBin,
    });

    assert.equal(status.atvremote, true);
    assert.equal(errors.atvremote, undefined);
  });

  it('preserves a real crash diagnostic instead of overwriting it with a later ENOENT fallback', () => {
    const okBin = writeScript(tempDir, 'ok-bin', '#!/bin/sh\nexit 0\n');
    const brokenShaka = writeScript(
      tempDir,
      'broken-shaka',
      '#!/bin/sh\necho "dyld: Library not loaded: libbroken.dylib" >&2\nkill -ABRT $$\n'
    );
    const missingShaka = path.join(tempDir, 'does-not-exist-shaka');

    const { status, errors } = checkSystemDependencies({
      ytdlpBin: okBin,
      ffmpegBin: okBin,
      cattBin: okBin,
      atvremoteBin: okBin,
      shakaCandidates: [brokenShaka, missingShaka],
      vlcPath: okBin,
    });

    assert.equal(status.shakapackager, false);
    assert.match(errors.shakapackager, /Library not loaded: libbroken\.dylib/);
  });
});

describe('systemDeps.isHlsUrl', () => {
  it('detects m3u8 playlist URLs including query strings', () => {
    assert.equal(
      isHlsUrl('https://cdn.example.com/live/chuoinho/playlist.m3u8?wsSession=abc&wsBindIP=2'),
      true
    );
    assert.equal(isHlsUrl('https://cdn.example.com/live/MASTER.M3U8'), true);
  });

  it('returns false for non-HLS direct video URLs', () => {
    assert.equal(isHlsUrl('https://cdn.example.com/video/movie.mp4'), false);
    assert.equal(isHlsUrl(''), false);
  });
});
