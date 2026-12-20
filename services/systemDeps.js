/**
 * System Dependency Health Checks
 *
 * Verifies that required CLI tools actually execute (not just exist on PATH),
 * catching broken dynamic libraries such as Homebrew dylib mismatches.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFile } = require('child_process');

const VLC_PATH = '/Applications/VLC.app/Contents/MacOS/VLC';
const DEFAULT_SHAKA_CANDIDATES = [
  'shaka-packager',
  path.join(os.homedir(), '.local', 'bin', 'shaka-packager'),
];
const MAX_ERROR_LENGTH = 240;

function extractDiagnostic(bin, stderr, status, signal, err) {
  const firstStderrLine = (stderr || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);

  if (firstStderrLine) {
    return firstStderrLine.slice(0, MAX_ERROR_LENGTH);
  }
  if (err && err.code === 'ENOENT') {
    return bin.includes(path.sep)
      ? `Executable not found at ${bin}`
      : 'Executable not found on PATH';
  }
  if (err && (err.code === 'ETIMEDOUT' || err.killed)) {
    return 'Execution timed out';
  }
  if (signal) {
    return `Process terminated by signal ${signal}`;
  }
  if (typeof status === 'number' && status !== 0) {
    return `Process exited with code ${status}`;
  }
  return (err && err.message) ? err.message.slice(0, MAX_ERROR_LENGTH) : 'Execution failed';
}

function checkExecutable(bin, args = ['--version'], timeoutMs = 5000) {
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: timeoutMs,
  });

  if (!result.error && result.status === 0 && !result.signal) {
    return { ok: true, error: null, notFound: false };
  }

  return {
    ok: false,
    error: extractDiagnostic(bin, result.stderr, result.status, result.signal, result.error),
    notFound: Boolean(result.error && result.error.code === 'ENOENT'),
  };
}

function checkExecutableAsync(bin, args = ['--version'], timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 },
      (err, _stdout, stderr) => {
        if (!err) {
          return resolve({ ok: true, error: null, notFound: false });
        }
        const exitCode = typeof err.code === 'number' ? err.code : null;
        resolve({
          ok: false,
          error: extractDiagnostic(bin, stderr, exitCode, err.signal, err),
          notFound: err.code === 'ENOENT',
        });
      }
    );
  });
}

function checkCommandExists(bin) {
  if (bin.includes(path.sep)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return { ok: true, error: null };
    } catch {
      return { ok: false, error: `Executable not found at ${bin}` };
    }
  }
  const result = spawnSync('which', [bin], { stdio: 'ignore', timeout: 5000 });
  if (!result.error && result.status === 0 && !result.signal) {
    return { ok: true, error: null };
  }
  return { ok: false, error: `${bin} not found on PATH` };
}

function getFfmpegBin() {
  return process.env.FFMPEG_BIN || 'ffmpeg';
}

function checkFfmpegHealthAsync(ffmpegBin = getFfmpegBin()) {
  return checkExecutableAsync(ffmpegBin, ['-version']);
}

function isHlsUrl(url) {
  return typeof url === 'string' && url.toLowerCase().includes('m3u8');
}

function checkSystemDependencies(options = {}) {
  const {
    ytdlpBin = 'yt-dlp',
    ffmpegBin = getFfmpegBin(),
    cattBin = 'catt',
    atvremoteBin = 'atvremote',
    shakaCandidates = DEFAULT_SHAKA_CANDIDATES,
    vlcPath = VLC_PATH,
  } = options;

  const checks = {
    ytdlp: checkExecutable(ytdlpBin, ['--version']),
    ffmpeg: checkExecutable(ffmpegBin, ['-version']),
    catt: checkExecutable(cattBin, ['--version']),
    // pyatv's atvremote catches SystemExit on --version and exits with code 1
    atvremote: checkCommandExists(atvremoteBin),
  };

  let shakaOk = false;
  let shakaBin = shakaCandidates[0] || 'shaka-packager';
  let shakaCrashError = null;
  let shakaFallbackError = null;
  for (const candidate of shakaCandidates) {
    const res = checkExecutable(candidate, ['--version']);
    if (res.ok) {
      shakaOk = true;
      shakaBin = candidate;
      shakaCrashError = null;
      shakaFallbackError = null;
      break;
    }
    if (!res.notFound && !shakaCrashError) {
      shakaCrashError = res.error;
    } else if (!shakaFallbackError) {
      shakaFallbackError = res.error;
    }
  }
  const shakaError = shakaCrashError || shakaFallbackError || 'shaka-packager not found';

  const vlcOk = fs.existsSync(vlcPath);

  const status = {
    ytdlp: checks.ytdlp.ok,
    ffmpeg: checks.ffmpeg.ok,
    catt: checks.catt.ok,
    vlc: vlcOk,
    atvremote: checks.atvremote.ok,
    shakapackager: shakaOk,
  };

  const errors = {};
  for (const [key, res] of Object.entries(checks)) {
    if (!res.ok) {
      errors[key] = res.error;
    }
  }
  if (!shakaOk) {
    errors.shakapackager = shakaError;
  }
  if (!vlcOk) {
    errors.vlc = `VLC not found at ${vlcPath}`;
  }

  return { status, errors, shakaBin };
}

module.exports = {
  VLC_PATH,
  checkExecutable,
  checkExecutableAsync,
  checkFfmpegHealthAsync,
  checkSystemDependencies,
  getFfmpegBin,
  isHlsUrl,
};
