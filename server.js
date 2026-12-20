/**
 * Live Cast — Express server entry point
 *
 * Serves the web UI and REST API for Chromecast device discovery,
 * stream casting (yt-dlp → VLC pipeline), and preset/history management.
 */

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const castManager = require('./services/castManager');
const historyStore = require('./services/historyStore');
const airplayPairManager = require('./services/airplayPairManager');
const {
  checkSystemDependencies,
  checkFfmpegHealthAsync,
  getFfmpegBin,
  isHlsUrl,
} = require('./services/systemDeps');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(
  cors({
    origin: ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost'],
  })
);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Request logging middleware (query string redacted to prevent credential leaks)
app.use((req, res, next) => {
  const safePath = req.path + (Object.keys(req.query).length ? '?...' : '');
  castManager.appendLog('System', `Incoming HTTP Request: ${req.method} ${safePath} from ${req.ip}`);
  next();
});

// ── System Dependency Cache (checked once at startup; ffmpeg refreshed on /api/status) ─
const depCheck = checkSystemDependencies();
const systemStatus = depCheck.status;
const systemErrors = depCheck.errors;
const shakaBin = depCheck.shakaBin;

console.log('System dependency check:', JSON.stringify(systemStatus));
if (Object.keys(systemErrors).length > 0) {
  console.warn('System dependency issues:', JSON.stringify(systemErrors));
}

// ── Routes ────────────────────────────────────────────────────────────────────

// GET: System dependency status (refreshes ffmpeg runtime health asynchronously, coalescing concurrent probes)
let pendingFfmpegCheck = null;
app.get('/api/status', async (_req, res) => {
  try {
    if (!pendingFfmpegCheck) {
      pendingFfmpegCheck = checkFfmpegHealthAsync().finally(() => {
        pendingFfmpegCheck = null;
      });
    }
    const ffmpegHealth = await pendingFfmpegCheck;
    systemStatus.ffmpeg = ffmpegHealth.ok;
    if (ffmpegHealth.ok) {
      delete systemErrors.ffmpeg;
    } else {
      systemErrors.ffmpeg = ffmpegHealth.error;
    }
  } catch (err) {
    systemStatus.ffmpeg = false;
    systemErrors.ffmpeg = err.message || 'Failed to check ffmpeg status';
  }
  res.json({ ...systemStatus, errors: { ...systemErrors } });
});

// POST: Store custom headers and keys and return a single-use token (prevents credential leaks in URLs)
app.post('/api/headers', (req, res) => {
  const { headers, keys } = req.body;
  if (headers !== undefined && (typeof headers !== 'object' || headers === null || Array.isArray(headers))) {
    return res.status(400).json({ success: false, error: 'Headers must be a plain object.' });
  }
  if (keys !== undefined && !Array.isArray(keys)) {
    return res.status(400).json({ success: false, error: 'Keys must be an array.' });
  }
  const token = castManager.storeHeaders(headers || {}, keys || []);
  res.json({ success: true, token });
});

// ── Device scan cache (prevents duplicate process spawns) ──────────────────────
const SCAN_CACHE_TTL_MS = 30_000; // 30 seconds
let scanCache = { data: null, timestamp: 0, inProgress: false };

// Helper functions for scanning devices
function runChromecastScan() {
  return new Promise((resolve) => {
    if (!systemStatus.catt) {
      return resolve([]);
    }

    const catt = spawn('catt', ['scan']);
    let stdoutData = '';

    const timeout = setTimeout(() => {
      catt.kill('SIGKILL');
    }, 20000); // Scan up to 20s

    catt.stdout.on('data', (data) => {
      stdoutData += data.toString();
    });

    catt.on('close', () => {
      clearTimeout(timeout);
      const devices = [];
      const lines = stdoutData.split('\n');
      const regex = /^\s*(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\s*-\s*([^-]+)(?:\s*-\s*(.+))?$/;

      lines.forEach((line) => {
        const match = line.match(regex);
        if (match) {
          devices.push({
            ip: match[1].trim(),
            name: match[2].trim(),
            info: match[3] ? match[3].trim() : 'Chromecast Device',
            type: 'chromecast',
          });
        }
      });
      resolve(devices);
    });

    catt.on('error', () => {
      clearTimeout(timeout);
      resolve([]);
    });
  });
}

function parseAtvremoteScan(stdout) {
  const devices = [];
  const lines = stdout.split('\n');
  let currentDevice = null;
  let inIdentifiers = false;
  let inServices = false;

  lines.forEach((line) => {
    const nameMatch = line.match(/^\s*Name:\s*(.+)$/i);
    const modelMatch = line.match(/^\s*Model\/SW:\s*(.+)$/i);
    const addressMatch = line.match(/^\s*Address:\s*(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);

    if (nameMatch) {
      if (currentDevice && currentDevice.ip && currentDevice.name) {
        devices.push(currentDevice);
      }
      currentDevice = {
        name: nameMatch[1].trim(),
        ip: '',
        id: '',
        info: 'AirPlay Device',
        type: 'airplay',
        paired: true,
        requiresPairing: false,
      };
      inIdentifiers = false;
      inServices = false;
    } else if (currentDevice) {
      if (line.match(/^\s*Identifiers:/i)) {
        inIdentifiers = true;
        inServices = false;
      } else if (line.match(/^\s*Services:/i)) {
        inServices = true;
        inIdentifiers = false;
      } else if (modelMatch) {
        currentDevice.info = `${modelMatch[1].trim()} (AirPlay)`;
      } else if (addressMatch) {
        currentDevice.ip = addressMatch[1].trim();
      } else if (inIdentifiers) {
        const idMatch = line.match(/^\s*-\s*([0-9A-Fa-f:_-]+)$/);
        if (idMatch && !currentDevice.id) {
          currentDevice.id = idMatch[1].trim();
        }
      } else if (inServices) {
        if (line.includes('Protocol: AirPlay')) {
          if (line.includes('Credentials: None')) {
            currentDevice.paired = false;
            if (line.includes('Pairing: Mandatory') || line.includes('Pairing: Optional')) {
              currentDevice.requiresPairing = true;
            }
          } else {
            currentDevice.paired = true;
            currentDevice.requiresPairing = false;
          }
        }
      }
    }
  });

  if (currentDevice && currentDevice.ip && currentDevice.name) {
    devices.push(currentDevice);
  }

  return devices;
}

function runAirPlayScan() {
  return new Promise((resolve) => {
    if (!systemStatus.atvremote) {
      return resolve([]);
    }

    const atv = spawn('atvremote', ['scan']);
    let stdoutData = '';

    const timeout = setTimeout(() => {
      atv.kill('SIGKILL');
    }, 20000); // Scan up to 20s

    atv.stdout.on('data', (data) => {
      stdoutData += data.toString();
    });

    atv.on('close', () => {
      clearTimeout(timeout);
      const devices = parseAtvremoteScan(stdoutData);
      resolve(devices);
    });

    atv.on('error', () => {
      clearTimeout(timeout);
      resolve([]);
    });
  });
}

// GET: Discover devices (Chromecast and AirPlay) — cached for 30s
app.get('/api/devices', async (req, res) => {
  // Return cached result if fresh
  const now = Date.now();
  if (scanCache.data && (now - scanCache.timestamp) < SCAN_CACHE_TTL_MS) {
    return res.json(scanCache.data);
  }

  // Prevent concurrent scans
  if (scanCache.inProgress) {
    // Return stale cache if available, otherwise wait
    if (scanCache.data) {
      return res.json(scanCache.data);
    }
    return res.status(503).json({ success: false, error: 'Scan already in progress. Please retry.' });
  }

  scanCache.inProgress = true;
  try {
    const [chromecasts, airplays] = await Promise.all([
      runChromecastScan(),
      runAirPlayScan(),
    ]);

    const allDevices = [...chromecasts, ...airplays];

    scanCache.data = { success: true, devices: allDevices };
    scanCache.timestamp = Date.now();

    res.json(scanCache.data);
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
    });
  } finally {
    scanCache.inProgress = false;
  }
});

// POST: Start casting a stream to a selected device (Chromecast/AirPlay)
app.post('/api/cast', async (req, res) => {
  const { url, ip, headers, deviceType, deviceId, keys } = req.body;

  if (!url || !ip) {
    return res.status(400).json({
      success: false,
      error: 'URL and device IP are required.',
    });
  }

  if (deviceType && deviceType !== 'chromecast' && deviceType !== 'airplay') {
    return res.status(400).json({
      success: false,
      error: 'Invalid device type. Supported: chromecast, airplay',
    });
  }

  // Validate headers is a plain object (prevent prototype pollution / deep nesting)
  if (headers !== undefined && (typeof headers !== 'object' || headers === null || Array.isArray(headers))) {
    return res.status(400).json({
      success: false,
      error: 'Headers must be a plain object of key-value pairs.',
    });
  }

  // Validate each header key and value are strings
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof key !== 'string' || typeof value !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'Header keys and values must be strings.',
        });
      }
      if (key.length > 256 || value.length > 4096) {
        return res.status(400).json({
          success: false,
          error: `Header "${key}" exceeds maximum length.`,
        });
      }
    }
  }

  // Validate keys is an array
  if (keys !== undefined && !Array.isArray(keys)) {
    return res.status(400).json({
      success: false,
      error: 'Keys must be an array of objects.',
    });
  }
  if (keys) {
    for (const item of keys) {
      if (typeof item !== 'object' || item === null || typeof item.kid !== 'string' || typeof item.key !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'Each key item must contain kid and key string properties.',
        });
      }
    }
  }

  // Validate URL length
  if (url.length > 4096) {
    return res.status(400).json({
      success: false,
      error: 'URL exceeds maximum length of 4096 characters.',
    });
  }

  const result = await castManager.startCast(url, ip, headers, deviceType || 'chromecast', deviceId || '', keys || []);

  if (!result.success) {
    return res.status(400).json(result);
  }

  res.json({
    success: true,
    message: 'Casting started',
    status: 'casting',
  });
});

// POST: Stop the active casting session
app.post('/api/cast/stop', (_req, res) => {
  castManager.stopCasting('User requested stop');
  res.json({ success: true, message: 'Casting stopped' });
});

// POST: Change volume of active cast session (Chromecast / AirPlay)
app.post('/api/cast/volume', async (req, res) => {
  const { action = 'set', level, step, isMuted } = req.body || {};

  const allowedActions = ['set', 'up', 'down', 'mute'];
  if (!allowedActions.includes(action)) {
    return res.status(400).json({
      success: false,
      error: `Invalid action "${action}". Allowed: ${allowedActions.join(', ')}`,
    });
  }

  if (action === 'set') {
    if (level === undefined || typeof level !== 'number' || isNaN(level) || level < 0 || level > 100) {
      return res.status(400).json({
        success: false,
        error: 'Level must be a number between 0 and 100 for action "set".',
      });
    }
  }

  if (action === 'mute' && typeof isMuted !== 'boolean') {
    return res.status(400).json({
      success: false,
      error: 'isMuted must be a boolean for action "mute".',
    });
  }

  if ((action === 'up' || action === 'down') && step !== undefined) {
    if (typeof step !== 'number' || isNaN(step) || step <= 0 || step > 50) {
      return res.status(400).json({
        success: false,
        error: 'Step must be a positive number up to 50.',
      });
    }
  }

  const result = await castManager.setVolume({ action, level, step, isMuted });

  if (!result.success) {
    const status = result.error && result.error.includes('No active') ? 400 : 500;
    return res.status(status).json(result);
  }

  res.json(result);
});

// GET: Current casting session status & logs
app.get('/api/cast/status', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json(castManager.getSessionStatus(since));
});

// POST: Start AirPlay device pairing (triggers TV to display 4-digit PIN)
app.post('/api/airplay/pair/start', async (req, res) => {
  const { ip, deviceId } = req.body || {};
  if (!ip) {
    return res.status(400).json({ success: false, error: 'Device IP is required.' });
  }
  if (!castManager.isValidIP(ip)) {
    return res.status(400).json({ success: false, error: 'Invalid IP address format.' });
  }

  try {
    castManager.appendLog('AirPlay', `Starting pairing process for ${ip} (${deviceId || 'no ID'})...`);
    const result = await airplayPairManager.startAirPlayPairing(ip, deviceId);
    castManager.appendLog('AirPlay', `Pairing initiated: PIN displayed on screen for ${ip}`);
    res.json(result);
  } catch (err) {
    castManager.appendLog('AirPlay-Error', `Failed to start pairing with ${ip}: ${err.message}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST: Finish AirPlay device pairing with user-entered PIN
app.post('/api/airplay/pair/finish', async (req, res) => {
  const { pin } = req.body || {};
  if (!pin || typeof pin !== 'string') {
    return res.status(400).json({ success: false, error: 'PIN code is required as a string.' });
  }

  try {
    castManager.appendLog('AirPlay', `Submitting PIN for pairing...`);
    const result = await airplayPairManager.finishAirPlayPairing(pin);
    castManager.appendLog('AirPlay', `Pairing succeeded! Credentials saved.`);
    scanCache.timestamp = 0; // Invalidate scan cache
    res.json(result);
  } catch (err) {
    castManager.appendLog('AirPlay-Error', `Pairing failed: ${err.message}`);
    res.status(400).json({ success: false, error: err.message });
  }
});

// POST: Cancel active AirPlay device pairing
app.post('/api/airplay/pair/cancel', (_req, res) => {
  airplayPairManager.cancelAirPlayPairing();
  castManager.appendLog('AirPlay', `Pairing session cancelled.`);
  res.json({ success: true, message: 'Pairing cancelled.' });
});

// GET: Local stream proxy for AirPlay
app.get(['/api/stream', '/api/stream.m3u8', '/api/stream.mp4', '/api/stream.ts'], async (req, res) => {
  const { url, token } = req.query;

  if (!url) {
    return res.status(400).send('URL query parameter is required.');
  }

  // Validate URL length
  if (url.length > 4096) {
    return res.status(400).send('URL exceeds maximum length of 4096 characters.');
  }

  // Validate URL scheme to prevent SSRF (only http/https allowed)
  if (!castManager.isValidURL(url)) {
    return res.status(400).send('Invalid URL. Only http/https URLs are supported.');
  }

  // Retrieve headers and keys from token store (secure, rolling token)
  let parsedHeaders = {};
  let parsedKeys = [];
  if (token) {
    const stored = castManager.retrieveHeaders(token);
    if (stored) {
      parsedHeaders = stored.headers || {};
      parsedKeys = stored.keys || [];
    }
  }

  // ── Native HLS Manifest Proxy for AirPlay/Smart TVs (Non-DRM) ─────────────
  // If the stream is an HLS playlist (.m3u8), proxy the text manifest directly
  // and rewrite child segment URLs to route through /api/hls/segment.
  // This avoids dumping raw MPEG-TS into an .m3u8 URL, which causes infinite loading spinners.
  const isHls = parsedKeys.length === 0 && (req.path.endsWith('.m3u8') || isHlsUrl(url));
  if (isHls) {
    castManager.appendLog('AirPlay', `Stream Proxy: Serving rewritten HLS manifest for ${url}`);
    const fetchHeaders = {};
    if (parsedHeaders && typeof parsedHeaders === 'object') {
      Object.entries(parsedHeaders).forEach(([k, v]) => {
        if (k.trim() && v.trim()) fetchHeaders[k.trim()] = v.trim();
      });
    }
    if (!fetchHeaders['User-Agent']) {
      fetchHeaders['User-Agent'] = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
    }

    try {
      const upstreamRes = await fetch(url, { headers: fetchHeaders });
      if (!upstreamRes.ok) {
        return res.status(upstreamRes.status).send(`Upstream manifest returned ${upstreamRes.status}`);
      }

      const playlistText = await upstreamRes.text();
      const host = req.get('host');
      const protocol = req.protocol;
      const baseUrl = url;

      const lines = playlistText.split('\n');
      const rewritten = [];

      for (let line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          rewritten.push(line);
          continue;
        }

        // Handle URI in tags: #EXT-X-KEY:...,URI="..." or #EXT-X-MAP:URI="..."
        if (trimmed.startsWith('#EXT-X-KEY:') || trimmed.startsWith('#EXT-X-MAP:')) {
          const rewrittenTag = trimmed.replace(/URI=["']([^"']+)["']/g, (_match, uri) => {
            try {
              const absUri = new URL(uri, baseUrl).toString();
              return `URI="${protocol}://${host}/api/hls/segment?url=${encodeURIComponent(absUri)}&token=${token || ''}"`;
            } catch {
              return _match;
            }
          });
          rewritten.push(rewrittenTag);
          continue;
        }

        if (trimmed.startsWith('#')) {
          rewritten.push(line);
          continue;
        }

        try {
          const absUri = new URL(trimmed, baseUrl).toString();
          const isSubPlaylist = absUri.includes('.m3u8') || absUri.includes('format=m3u8');
          const endpoint = isSubPlaylist ? '/api/stream.m3u8' : '/api/hls/segment';
          rewritten.push(`${protocol}://${host}${endpoint}?url=${encodeURIComponent(absUri)}&token=${token || ''}`);
        } catch {
          rewritten.push(line);
        }
      }

      const output = rewritten.join('\n');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.send(output);
    } catch (err) {
      castManager.appendLog('System-Error', `HLS Manifest proxy error: ${err.message}`);
      if (!res.headersSent) {
        return res.status(500).send(`Failed to proxy HLS manifest: ${err.message}`);
      }
      return;
    }
  }

  // Build yt-dlp arguments
  const ytdlpArgs = [];
  if (process.env.FFMPEG_BIN) {
    ytdlpArgs.push('--ffmpeg-location', process.env.FFMPEG_BIN);
  }
  const headerKeys = [];
  if (parsedHeaders && typeof parsedHeaders === 'object') {
    Object.entries(parsedHeaders).forEach(([key, value]) => {
      if (key.trim() && value.trim()) {
        ytdlpArgs.push('--add-header', `${key.trim()}: ${value.trim()}`);
        headerKeys.push(key.trim());
      }
    });
  }

  if (parsedKeys.length > 0) {
    if (!systemStatus.shakapackager) {
      castManager.appendLog('System', `⚠️ WARNING: ClearKey DRM decryption requested but shaka-packager is not installed.`);
    } else {
      ytdlpArgs.push('--allow-unplayable-formats');
      ytdlpArgs.push('-f', 'bestvideo');
      // NOTE: do NOT use --downloader dash:native with -o - (stdout): it creates
      // fragment temp files named '--FragN' which yt-dlp misinterprets as CLI flags.
    }
  }

  ytdlpArgs.push('-o', '-', url);

  if (parsedKeys.length > 0 && systemStatus.shakapackager) {
    castManager.appendLog('System', `Stream Proxy: Spawning decrypted pipeline for ${url} using shaka-packager`);

    let tempDir = null;
    let ytdlpProc = null;
    let shakaProc = null;
    let ffmpegProc = null;

    try {
      const crypto = require('crypto');
      tempDir = path.join('/tmp', `live-cast-${crypto.randomUUID()}`);
      fs.mkdirSync(tempDir, { recursive: true });

      const pipeIn = path.join(tempDir, 'input.mp4');
      const pipeOut = path.join(tempDir, 'output.mp4');

      execSync(`mkfifo "${pipeIn}" "${pipeOut}"`);

      const cleanup = () => {
        castManager.appendLog('System', `Stream Proxy: Cleaning up decryption pipeline.`);
        if (ytdlpProc) {
          try { ytdlpProc.kill('SIGKILL'); } catch (e) {}
        }
        if (shakaProc) {
          try { shakaProc.kill('SIGKILL'); } catch (e) {}
        }
        if (ffmpegProc) {
          try { ffmpegProc.kill('SIGKILL'); } catch (e) {}
        }
        if (tempDir && fs.existsSync(tempDir)) {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
        }
      };

      const shakaKeysArgs = parsedKeys.map(k => `key_id=${k.kid.trim()}:key=${k.key.trim()}`).join(',');
      const shakaArgs = [
        `input=${pipeIn},stream=0,output=${pipeOut}`,
        '--enable_raw_key_decryption',
        '--keys', shakaKeysArgs
      ];

      shakaProc = spawn(shakaBin, shakaArgs);
      castManager.registerProxyProc(shakaProc);

      ytdlpProc = spawn('yt-dlp', ytdlpArgs);
      castManager.registerProxyProc(ytdlpProc);

      // Pipe yt-dlp stdout into the input FIFO
      const pipeInStream = fs.createWriteStream(pipeIn);
      pipeInStream.on('error', (err) => {
        castManager.appendLog('System', `pipeInStream error: ${err.message}`);
        cleanup();
      });
      ytdlpProc.stdout.pipe(pipeInStream);

      const isTsRequest = req.path.endsWith('.ts');

      if (isTsRequest) {
        castManager.appendLog('System', `Stream Proxy: Spawning H.264 transcoding pipeline with silent audio track for AirPlay (HEVC/H.264 -> H.264 MPEG-TS with silent AAC)`);
        // Spawn ffmpeg to transcode video to H.264 via hardware acceleration, generate stereo silence, and package into MPEG-TS
        // NOTE: shaka-packager does NOT populate width/height in the fMP4 moov box
        // ("pixel width/height are not set"). Any ffmpeg filter that needs input dimensions
        // at init time (scale, format) will hang indefinitely waiting for valid dimension data.
        // ONLY use filters that are dimension-agnostic at init time (settb, setpts).
        // VideoToolbox handles the 10-bit yuv420p10le → 8-bit yuv420p conversion internally.
        ffmpegProc = spawn(getFfmpegBin(), [
          '-y',
          '-i', pipeOut,
          '-f', 'lavfi',
          '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-vf', 'settb=AVTB,setpts=PTS-STARTPTS',
          '-c:v', 'h264_videotoolbox',
          '-pix_fmt', 'yuv420p',
          '-b:v', '6000k',
          '-color_primaries', 'bt709',
          '-color_trc', 'bt709',
          '-colorspace', 'bt709',
          '-c:a', 'aac',
          '-shortest',
          '-f', 'mpegts',
          'pipe:1'
        ]);
        castManager.registerProxyProc(ffmpegProc);

        res.setHeader('Content-Type', 'video/mp2t');
        ffmpegProc.stdout.pipe(res);
      } else {
        castManager.appendLog('System', `Stream Proxy: Piping raw decrypted fMP4 stream`);
        if (isHlsUrl(url)) {
          res.setHeader('Content-Type', 'video/mp2t');
        } else {
          res.setHeader('Content-Type', 'video/mp4');
        }
        const pipeOutStream = fs.createReadStream(pipeOut);
        pipeOutStream.on('error', (err) => {
          castManager.appendLog('System', `pipeOutStream error: ${err.message}`);
          cleanup();
        });
        pipeOutStream.pipe(res);
      }

      shakaProc.stdout.on('data', (data) => castManager.appendLog('shaka-packager', data));
      shakaProc.stderr.on('data', (data) => castManager.appendLog('shaka-packager-err', data));
      ytdlpProc.stderr.on('data', (data) => castManager.appendLog('yt-dlp-proxy', data));

      ytdlpProc.on('exit', (code, signal) => {
        castManager.appendLog('yt-dlp-proxy', `Process exited with code ${code} and signal ${signal}`);
      });

      shakaProc.on('exit', (code, signal) => {
        castManager.appendLog('shaka-packager', `Process exited with code ${code} and signal ${signal}`);
      });

      req.on('close', () => {
        cleanup();
      });

      ytdlpProc.on('error', (err) => {
        castManager.appendLog('yt-dlp-proxy-error', err.message);
        cleanup();
        if (!res.headersSent) {
          res.status(500).send(`Streaming error: ${err.message}`);
        }
      });

      shakaProc.on('error', (err) => {
        castManager.appendLog('shaka-packager-error', err.message);
        cleanup();
        if (!res.headersSent) {
          res.status(500).send(`Decryption error: ${err.message}`);
        }
      });

      if (ffmpegProc) {
        ffmpegProc.stderr.on('data', (data) => castManager.appendLog('ffmpeg-transmux', data));
        ffmpegProc.on('exit', (code, signal) => {
          castManager.appendLog('ffmpeg-transmux', `Process exited with code ${code} and signal ${signal}`);
        });
        ffmpegProc.on('error', (err) => {
          castManager.appendLog('ffmpeg-transmux-error', err.message);
          cleanup();
          if (!res.headersSent) {
            res.status(500).send(`Transmuxing error: ${err.message}`);
          }
        });
      }

    } catch (err) {
      castManager.appendLog('System-Error', `Failed to start decrypted stream proxy: ${err.message}`);
      if (tempDir && fs.existsSync(tempDir)) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
      }
      if (!res.headersSent) {
        res.status(500).send(`Failed to start decrypted stream proxy: ${err.message}`);
      }
    }
  } else {
    castManager.appendLog('System', `Stream Proxy: Spawning yt-dlp for ${url} with headers: ${headerKeys.join(', ') || 'none'}`);

    try {
      const ytdlpProc = spawn('yt-dlp', ytdlpArgs);
      castManager.registerProxyProc(ytdlpProc);

      if (isHlsUrl(url)) {
        res.setHeader('Content-Type', 'video/mp2t');
      } else {
        res.setHeader('Content-Type', 'video/mp4');
      }

      // Pipe yt-dlp stdout directly to Express response
      ytdlpProc.stdout.pipe(res);

      // Capture stderr logs
      ytdlpProc.stderr.on('data', (data) => {
        castManager.appendLog('yt-dlp-proxy', data);
      });

      // Handle process exits
      ytdlpProc.on('exit', (code, signal) => {
        castManager.appendLog('yt-dlp-proxy', `Process exited with code ${code} and signal ${signal}`);
      });

      // Handle connection close (Apple TV disconnects or stops playing)
      req.on('close', () => {
        castManager.appendLog('System', `Stream Proxy: Client disconnected. Killing proxy yt-dlp process.`);
        ytdlpProc.kill('SIGKILL');
      });

      ytdlpProc.on('error', (err) => {
        castManager.appendLog('yt-dlp-proxy-error', err.message);
        if (!res.headersSent) {
          res.status(500).send(`Streaming error: ${err.message}`);
        }
      });
    } catch (err) {
      castManager.appendLog('System-Error', `Failed to start stream proxy: ${err.message}`);
      if (!res.headersSent) {
        res.status(500).send(`Failed to start stream proxy: ${err.message}`);
      }
    }
  }
});

// GET: Local HLS segment and key proxy for AirPlay
app.get(['/api/hls/segment', '/api/hls/segment.ts', '/api/hls/key'], async (req, res) => {
  const { url, token } = req.query;

  if (!url || !castManager.isValidURL(url)) {
    return res.status(400).send('Valid URL query parameter is required.');
  }

  const stored = token ? castManager.retrieveHeaders(token) : null;
  const headers = {};
  if (stored && stored.headers) {
    Object.entries(stored.headers).forEach(([k, v]) => {
      if (k.trim() && v.trim()) headers[k.trim()] = v.trim();
    });
  }
  if (!headers['User-Agent']) {
    headers['User-Agent'] = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
  }

  // Forward Range header if TV player sent one
  if (req.headers.range) {
    headers['Range'] = req.headers.range;
  }

  try {
    const upstreamRes = await fetch(url, { headers });
    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      return res.status(upstreamRes.status).send(`Upstream segment returned ${upstreamRes.status}`);
    }

    const contentType = upstreamRes.headers.get('content-type') || (req.path.includes('key') ? 'application/octet-stream' : 'video/mp2t');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (upstreamRes.headers.get('content-length')) {
      res.setHeader('Content-Length', upstreamRes.headers.get('content-length'));
    }
    if (upstreamRes.headers.get('content-range')) {
      res.setHeader('Content-Range', upstreamRes.headers.get('content-range'));
      res.status(206);
    } else {
      res.status(upstreamRes.status);
    }

    const { Readable } = require('stream');
    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on('error', (err) => {
      castManager.appendLog('System-Error', `Segment stream pipe error: ${err.message}`);
    });
    nodeStream.pipe(res);
  } catch (err) {
    castManager.appendLog('System-Error', `HLS Segment proxy error: ${err.message}`);
    if (!res.headersSent) {
      res.status(500).send(`Failed to proxy HLS segment: ${err.message}`);
    }
  }
});

// ── History CRUD ──────────────────────────────────────────────────────────────

// GET: All saved presets
app.get('/api/history', async (_req, res) => {
  try {
    const items = await historyStore.getAll();
    res.json(items);
  } catch (err) {
    console.error('Failed to read history:', err);
    res.status(500).json({ success: false, error: 'Failed to read history.' });
  }
});

// POST: Add a new preset
app.post('/api/history', async (req, res) => {
  const { name, url, headers, keys } = req.body;

  if (!name || !url) {
    return res.status(400).json({ success: false, error: 'Name and URL are required.' });
  }

  if (typeof name !== 'string' || typeof url !== 'string') {
    return res.status(400).json({ success: false, error: 'Name and URL must be strings.' });
  }

  if (name.length > 256 || url.length > 4096) {
    return res.status(400).json({ success: false, error: 'Name or URL exceeds maximum length.' });
  }

  if (keys !== undefined && !Array.isArray(keys)) {
    return res.status(400).json({ success: false, error: 'Keys must be an array.' });
  }

  try {
    const item = await historyStore.add({ name, url, headers, keys });
    res.status(201).json(item);
  } catch (err) {
    console.error('Failed to add history:', err);
    res.status(500).json({ success: false, error: 'Failed to save preset.' });
  }
});

// PUT: Update an existing preset
app.put('/api/history/:id', async (req, res) => {
  const { id } = req.params;
  const { name, url, headers, keys } = req.body;

  if (name !== undefined && typeof name !== 'string') {
    return res.status(400).json({ success: false, error: 'Name must be a string.' });
  }
  if (url !== undefined && typeof url !== 'string') {
    return res.status(400).json({ success: false, error: 'URL must be a string.' });
  }
  if (keys !== undefined && !Array.isArray(keys)) {
    return res.status(400).json({ success: false, error: 'Keys must be an array.' });
  }

  try {
    const updated = await historyStore.update(id, { name, url, headers, keys });
    if (!updated) {
      return res.status(404).json({ success: false, error: 'History item not found.' });
    }
    res.json(updated);
  } catch (err) {
    console.error('Failed to update history:', err);
    res.status(500).json({ success: false, error: 'Failed to update preset.' });
  }
});

// DELETE: Remove a preset
app.delete('/api/history/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const deleted = await historyStore.remove(id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'History item not found.' });
    }
    res.json({ success: true, message: 'History item deleted.' });
  } catch (err) {
    console.error('Failed to delete history:', err);
    res.status(500).json({ success: false, error: 'Failed to delete preset.' });
  }
});

// ── Graceful Shutdown ─────────────────────────────────────────────────────────

process.on('SIGINT', () => {
  console.log('SIGINT received, cleaning up...');
  airplayPairManager.cancelAirPlayPairing();
  castManager.shutdown();
  process.exit();
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, cleaning up...');
  airplayPairManager.cancelAirPlayPairing();
  castManager.shutdown();
  process.exit();
});

// Note: process.on('exit') removed — child processes are already dying during
// the exit phase; SIGINT/SIGTERM handlers above are sufficient for cleanup.

// ── Start Server ──────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Live Cast server running at http://localhost:${PORT}`);
});
