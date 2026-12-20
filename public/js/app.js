/**
 * Live Cast — Frontend Application
 *
 * Manages Chromecast device discovery, stream casting controls,
 * custom HTTP header configuration, live log terminal, and history presets.
 */

// ── App State ─────────────────────────────────────────────────────────────────

const state = {
  devices: [],
  history: [],
  castStatus: 'idle',
  logCount: 0,
  autoScroll: true,
  pollTimer: null,
  isScanning: false,
  volume: 50,
  isMuted: false,
  isVolumeChanging: false,
  pairingSession: null,
};

// ── DOM References ────────────────────────────────────────────────────────────

const el = {
  deps: {
    ytdlp: document.getElementById('dep-ytdlp'),
    ffmpeg: document.getElementById('dep-ffmpeg'),
    catt: document.getElementById('dep-catt'),
    atvremote: document.getElementById('dep-atvremote'),
    shakapackager: document.getElementById('dep-shakapackager'),
    vlc: document.getElementById('dep-vlc'),
  },

  controls: {
    deviceSelect: document.getElementById('device-select'),
    btnScan: document.getElementById('btn-scan'),
    scanIcon: document.getElementById('scan-icon'),
    btnPair: document.getElementById('btn-pair'),
    streamUrl: document.getElementById('stream-url'),
    headersList: document.getElementById('headers-list'),
    btnAddHeader: document.getElementById('btn-add-header'),
    keysList: document.getElementById('keys-list'),
    btnAddKey: document.getElementById('btn-add-key'),
    savePresetCheckbox: document.getElementById('save-preset-checkbox'),
    btnCast: document.getElementById('btn-cast'),
    btnStop: document.getElementById('btn-stop'),
  },

  status: {
    label: document.getElementById('cast-status-label'),
    ip: document.getElementById('cast-ip-label'),
    activeUrl: document.getElementById('active-url-display'),
  },

  volume: {
    panel: document.getElementById('volume-control-panel'),
    slider: document.getElementById('volume-slider'),
    btnMute: document.getElementById('btn-volume-mute'),
    muteIcon: document.getElementById('volume-mute-icon'),
    btnDown: document.getElementById('btn-volume-down'),
    btnUp: document.getElementById('btn-volume-up'),
    label: document.getElementById('volume-value-label'),
  },

  history: {
    list: document.getElementById('history-list'),
    btnCreate: document.getElementById('btn-create-preset'),
  },

  terminal: {
    body: document.getElementById('terminal-body'),
    btnClear: document.getElementById('btn-clear-logs'),
    btnCopy: document.getElementById('btn-copy-logs'),
    btnAutoscroll: document.getElementById('btn-toggle-autoscroll'),
  },

  modal: {
    overlay: document.getElementById('preset-modal'),
    form: document.getElementById('preset-form'),
    title: document.getElementById('modal-title'),
    idInput: document.getElementById('preset-id'),
    nameInput: document.getElementById('preset-name'),
    urlInput: document.getElementById('preset-url'),
    headersList: document.getElementById('modal-headers-list'),
    btnAddHeader: document.getElementById('btn-modal-add-header'),
    keysList: document.getElementById('modal-keys-list'),
    btnAddKey: document.getElementById('btn-modal-add-key'),
    btnClose: document.getElementById('btn-close-modal'),
    btnCancel: document.getElementById('btn-cancel-modal'),
  },

  pairModal: {
    overlay: document.getElementById('pair-modal'),
    title: document.getElementById('pair-modal-title'),
    btnClose: document.getElementById('btn-close-pair-modal'),
    stepLoading: document.getElementById('pair-step-loading'),
    loadingText: document.getElementById('pair-loading-text'),
    form: document.getElementById('pair-form'),
    deviceName: document.getElementById('pair-device-name'),
    deviceIp: document.getElementById('pair-device-ip'),
    pinInput: document.getElementById('pair-pin-input'),
    errorMsg: document.getElementById('pair-error-msg'),
    btnCancel: document.getElementById('btn-cancel-pair'),
    btnSubmit: document.getElementById('btn-submit-pair'),
  },
};

// ── Toast Notifications ───────────────────────────────────────────────────────

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const iconMap = { success: 'check-circle', error: 'alert-triangle', warning: 'alert-circle', info: 'info' };
  const iconName = iconMap[type] || 'info';

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;

  const icon = document.createElement('i');
  icon.setAttribute('data-lucide', iconName);
  icon.style.width = '18px';
  icon.style.height = '18px';
  icon.style.flexShrink = '0';

  const textSpan = document.createElement('span');
  textSpan.style.flexGrow = '1';
  textSpan.textContent = message;

  toast.appendChild(icon);
  toast.appendChild(textSpan);

  container.appendChild(toast);
  refreshIcons(toast);

  setTimeout(() => {
    toast.classList.add('fadeOut');
    toast.addEventListener('transitionend', () => toast.remove());
  }, 3500);
}

// ── Icon Refresh (scoped to a subtree) ────────────────────────────────────────

function refreshIcons(scope = document) {
  // Lucide handles re-scanning — passing a node constrains the scope
  if (scope === document) {
    lucide.createIcons();
  } else {
    // Re-render icons within the given subtree
    const icons = scope.querySelectorAll('[data-lucide]');
    icons.forEach((el) => {
      const name = el.getAttribute('data-lucide');
      if (name) {
        lucide.createIcons({ icons: { [name]: lucide.icons[name] } });
      }
    });
    // Fallback: full scan is safe for small scopes
    lucide.createIcons();
  }
}

// ── Skeleton Loader ──────────────────────────────────────────────────────────

function renderHistorySkeletons() {
  el.history.list.innerHTML = `
    <div class="skeleton-list">
      <div class="skeleton-item" aria-hidden="true"></div>
      <div class="skeleton-item" aria-hidden="true"></div>
      <div class="skeleton-item" aria-hidden="true"></div>
    </div>
  `;
}

// ── Dependency Status ─────────────────────────────────────────────────────────

async function checkSystemStatus() {
  try {
    const res = await fetch('/api/status');
    const status = await res.json();
    const errors = status.errors || {};
    updateBadge(el.deps.ytdlp, status.ytdlp, errors.ytdlp);
    updateBadge(el.deps.ffmpeg, status.ffmpeg, errors.ffmpeg);
    updateBadge(el.deps.catt, status.catt, errors.catt);
    updateBadge(el.deps.atvremote, status.atvremote, errors.atvremote);
    updateBadge(el.deps.shakapackager, status.shakapackager, errors.shakapackager);
    updateBadge(el.deps.vlc, status.vlc, errors.vlc);
  } catch (err) {
    console.error('Failed to get system dependency status:', err);
  }
}

function updateBadge(element, isOk, errorDetail) {
  if (!element) return;
  if (!element.dataset.defaultTitle) {
    element.dataset.defaultTitle = element.title || '';
  }
  element.classList.toggle('active', Boolean(isOk));
  element.classList.toggle('inactive', !isOk);
  element.title = !isOk && errorDetail
    ? `Unavailable: ${errorDetail}`
    : element.dataset.defaultTitle;
}

// ── Device Discovery ──────────────────────────────────────────────────────────

async function scanDevices() {
  if (state.isScanning) return;

  state.isScanning = true;
  el.controls.btnScan.disabled = true;
  el.controls.scanIcon.classList.add('spinner');

  el.controls.deviceSelect.innerHTML = '<option value="" disabled selected>Scanning for devices...</option>';
  appendSystemLog('Scanning for Chromecasts and AirPlay devices...');

  try {
    const res = await fetch('/api/devices');
    const data = await res.json();

    if (data.success) {
      state.devices = data.devices;
      populateDeviceSelect();
      appendSystemLog(`Scan complete. Found ${data.devices.length} device(s).`);
      const msg = data.devices.length > 0
        ? `Discovered ${data.devices.length} device(s)`
        : 'No devices found.';
      showToast(msg, data.devices.length > 0 ? 'success' : 'info');
    } else {
      appendErrorLog(`Scan failed: ${data.error || 'Unknown error'}`);
      showToast('Device scan failed.', 'error');
      populateDeviceSelect();
    }
  } catch (err) {
    appendErrorLog('Scan failed: Connection error.');
    showToast('Network error scanning devices.', 'error');
    populateDeviceSelect();
  } finally {
    state.isScanning = false;
    el.controls.btnScan.disabled = false;
    el.controls.scanIcon.classList.remove('spinner');
  }
}

function updatePairButtonVisibility() {
  if (!el.controls.btnPair) return;
  const val = el.controls.deviceSelect.value;
  if (!val) {
    el.controls.btnPair.style.display = 'none';
    return;
  }
  try {
    const parsed = JSON.parse(val);
    if (parsed.type === 'airplay') {
      el.controls.btnPair.style.display = 'inline-flex';
      const dev = state.devices.find((d) => d.ip === parsed.ip && d.type === 'airplay');
      if (dev && dev.requiresPairing) {
        el.controls.btnPair.classList.add('required');
        el.controls.btnPair.innerHTML = '<i data-lucide="key-round"></i> Pair (Required)';
      } else {
        el.controls.btnPair.classList.remove('required');
        el.controls.btnPair.innerHTML = '<i data-lucide="key-round"></i> Re-Pair';
      }
      refreshIcons(el.controls.btnPair);
    } else {
      el.controls.btnPair.style.display = 'none';
    }
  } catch {
    el.controls.btnPair.style.display = 'none';
  }
}

function populateDeviceSelect() {
  const currentVal = el.controls.deviceSelect.value;
  el.controls.deviceSelect.innerHTML = '<option value="" disabled selected>Select a device...</option>';

  if (state.devices.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No devices found';
    option.disabled = true;
    el.controls.deviceSelect.appendChild(option);
    updatePairButtonVisibility();
    return;
  }

  state.devices.forEach((dev) => {
    const option = document.createElement('option');
    option.value = JSON.stringify({ ip: dev.ip, type: dev.type, id: dev.id || '' });
    let label = `${dev.name} (${dev.ip}) [${dev.type === 'airplay' ? 'AirPlay' : 'Chromecast'}]`;
    if (dev.type === 'airplay' && dev.requiresPairing) {
      label += ' ⚠️ [Pairing Required]';
    }
    option.textContent = label;
    el.controls.deviceSelect.appendChild(option);
  });

  if (currentVal && state.devices.some((d) => JSON.stringify({ ip: d.ip, type: d.type, id: d.id || '' }) === currentVal)) {
    el.controls.deviceSelect.value = currentVal;
  }
  updatePairButtonVisibility();
}

// ── Custom Headers Manager ────────────────────────────────────────────────────

function addHeaderRow(container, key = '', value = '') {
  const row = document.createElement('div');
  row.className = 'header-row';

  const keyInput = document.createElement('input');
  keyInput.type = 'text';
  keyInput.placeholder = 'Header-Name (e.g. Referer)';
  keyInput.value = key;
  keyInput.required = true;

  const valInput = document.createElement('input');
  valInput.type = 'text';
  valInput.placeholder = 'Value';
  valInput.value = value;
  valInput.required = true;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'btn-icon';
  removeBtn.setAttribute('aria-label', 'Remove custom header');
  removeBtn.innerHTML = '<i data-lucide="trash-2" style="width: 16px; height: 16px;"></i>';
  removeBtn.addEventListener('click', () => row.remove());

  row.appendChild(keyInput);
  row.appendChild(valInput);
  row.appendChild(removeBtn);

  container.appendChild(row);
  refreshIcons(container);
}

function serializeHeaders(container) {
  const headers = {};
  container.querySelectorAll('.header-row').forEach((row) => {
    const inputs = row.querySelectorAll('input');
    const key = inputs[0].value.trim();
    const val = inputs[1].value.trim();
    if (key && val) headers[key] = val;
  });
  return headers;
}

function renderHeaders(container, headersObj) {
  container.innerHTML = '';
  if (!headersObj) return;
  Object.entries(headersObj).forEach(([key, val]) => addHeaderRow(container, key, val));
}

function addKeyRow(container, kid = '', key = '') {
  const row = document.createElement('div');
  row.className = 'header-row';

  const kidInput = document.createElement('input');
  kidInput.type = 'text';
  kidInput.placeholder = 'Key ID (KID) e.g. eb1e6c51...';
  kidInput.value = kid;
  kidInput.required = true;

  const keyInput = document.createElement('input');
  keyInput.type = 'text';
  keyInput.placeholder = 'DRM Key e.g. 1b278aee...';
  keyInput.value = key;
  keyInput.required = true;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'btn-icon';
  removeBtn.setAttribute('aria-label', 'Remove DRM key');
  removeBtn.innerHTML = '<i data-lucide="trash-2" style="width: 16px; height: 16px;"></i>';
  removeBtn.addEventListener('click', () => row.remove());

  row.appendChild(kidInput);
  row.appendChild(keyInput);
  row.appendChild(removeBtn);

  container.appendChild(row);
  refreshIcons(container);
}

function serializeKeys(container) {
  const keys = [];
  container.querySelectorAll('.header-row').forEach((row) => {
    const inputs = row.querySelectorAll('input');
    const kid = inputs[0].value.trim();
    const key = inputs[1].value.trim();
    if (kid && key) keys.push({ kid, key });
  });
  return keys;
}

function renderKeys(container, keysArr) {
  container.innerHTML = '';
  if (!keysArr || !Array.isArray(keysArr)) return;
  keysArr.forEach(({ kid, key }) => addKeyRow(container, kid, key));
}

// ── Casting Controls ──────────────────────────────────────────────────────────

async function handleCastStart() {
  const url = el.controls.streamUrl.value.trim();
  const deviceVal = el.controls.deviceSelect.value;

  if (!deviceVal) {
    showToast('Please select a target cast device first.', 'warning');
    return;
  }
  if (!url) {
    showToast('Please enter a stream URL.', 'warning');
    return;
  }

  let ip, deviceType, deviceId;
  try {
    const parsed = JSON.parse(deviceVal);
    ip = parsed.ip;
    deviceType = parsed.type;
    deviceId = parsed.id || '';
  } catch {
    showToast('Invalid device selection. Please re-scan.', 'error');
    return;
  }
  const headers = serializeHeaders(el.controls.headersList);
  const keys = serializeKeys(el.controls.keysList);

  el.controls.btnCast.disabled = true;
  el.controls.btnCast.innerHTML = '<span class="spinner"></span> Casting...';

  try {
    const res = await fetch('/api/cast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, ip, deviceType, deviceId, headers, keys }),
    });
    const data = await res.json();

    if (data.success) {
      state.castStatus = 'casting';
      state.logCount = 0;
      el.controls.btnStop.disabled = false;
      setVolumeControlsEnabled(true);
      startStatusPolling();

      if (el.controls.savePresetCheckbox.checked) {
        saveUrlToHistory(url, headers, keys);
      }
    } else {
      appendErrorLog(`Casting failed to start: ${data.error}`);
      showToast(`Cast failed: ${data.error}`, 'error');
      resetCastButtons();
      checkSystemStatus();

      if (data.error && data.error.toLowerCase().includes('pairing required')) {
        openPairModal(ip, deviceId, true);
      }
    }
  } catch (err) {
    appendErrorLog('Casting failed: Server connection error.');
    showToast('Server connection error.', 'error');
    resetCastButtons();
  }
}

async function handleCastStop() {
  try {
    const res = await fetch('/api/cast/stop', { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      appendSystemLog('Casting session stopped.');
      state.castStatus = 'idle';
      resetCastButtons();
      stopStatusPolling();
    }
  } catch (err) {
    console.error('Failed to stop casting:', err);
  }
}

function resetCastButtons() {
  el.controls.btnCast.disabled = false;
  el.controls.btnCast.innerHTML = '<i data-lucide="play-circle"></i> Start Cast';
  el.controls.btnStop.disabled = true;
  refreshIcons(el.controls.btnCast);
  setVolumeControlsEnabled(false);
}

// ── Status Polling (only while casting) ───────────────────────────────────────

function startStatusPolling() {
  stopStatusPolling(); // Clear any existing timer
  state.logCount = 0; // Reset cursor for new session

  state.pollTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/cast/status?since=${state.logCount}`);
      const data = await res.json();
      updateSessionStatusUI(data);

      // Stop polling if session ended server-side
      if (data.status !== 'casting') {
        stopStatusPolling();
        resetCastButtons();
      }
    } catch (e) {
      console.error('Status poll error:', e);
    }
  }, 1500);
}

function stopStatusPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

let hlsInstance = null;
let activePlayerUrl = null;

async function updatePlayerPreview(url, headers, keys) {
  const playerCard = document.getElementById('player-card');
  const video = document.getElementById('preview-player');
  if (!playerCard || !video) return;

  if (!url) {
    playerCard.style.display = 'none';
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
    video.src = '';
    activePlayerUrl = null;
    return;
  }

  if (activePlayerUrl === url) return;
  activePlayerUrl = url;

  playerCard.style.display = 'block';

  // Store headers server-side and get a single-use token (never in query string)
  let headerToken = '';
  try {
    const tokenRes = await fetch('/api/headers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ headers: headers || {}, keys: keys || [] }),
    });
    const tokenData = await tokenRes.json();
    if (tokenData.success) {
      headerToken = tokenData.token;
    }
  } catch (e) {
    console.error('Failed to store headers:', e);
  }

  // Construct local HLS proxy URL with token
  const localIp = window.location.hostname;
  const port = window.location.port || '3000';
  const encodedUrl = encodeURIComponent(url);
  const tokenParam = headerToken ? `&token=${headerToken}` : '';
  const proxyUrl = `http://${localIp}:${port}/api/stream?url=${encodedUrl}${tokenParam}`;

  if (url.includes('m3u8')) {
    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
      if (hlsInstance) {
        hlsInstance.destroy();
      }
      hlsInstance = new Hls({
        maxMaxBufferLength: 10,
        enableWorker: true,
      });
      hlsInstance.loadSource(proxyUrl);
      hlsInstance.attachMedia(video);
      hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch((e) => console.log('Autoplay blocked:', e));
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = proxyUrl;
      video.addEventListener('loadedmetadata', () => {
        video.play().catch((e) => console.log('Autoplay blocked:', e));
      });
    } else {
      video.src = proxyUrl;
    }
  } else {
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
    video.src = proxyUrl;
    video.play().catch((e) => console.log('Autoplay blocked:', e));
  }
}

function updateSessionStatusUI(session) {
  state.castStatus = session.status;

  el.status.label.textContent = session.status.toUpperCase();
  el.status.label.className = `status-value ${session.status}`;
  el.status.ip.textContent = session.ip || '-';
  el.status.activeUrl.value = session.url || '-';

  if (session.status === 'casting') {
    el.controls.btnCast.disabled = true;
    el.controls.btnCast.innerHTML = '<span class="spinner"></span> Casting...';
    el.controls.btnStop.disabled = false;

    if (!el.controls.streamUrl.value.trim()) {
      el.controls.streamUrl.value = session.url;
    }

    // Trigger local player preview
    updatePlayerPreview(session.url, session.headers, session.keys);

    // Enable volume controls and sync state if not actively dragging
    setVolumeControlsEnabled(true);
    if (session.volume !== undefined && !state.isVolumeChanging) {
      updateVolumeUI(session.volume, session.isMuted);
    }
  } else {
    resetCastButtons();
    updatePlayerPreview(null);
    setVolumeControlsEnabled(false);
  }

  // Render new log lines (server already returns only new ones)
  if (session.logs && session.logs.length > 0) {
    state.logCount = session.logCount || (state.logCount + session.logs.length);
    appendLogsToTerminal(session.logs);
  }
}

// ── Volume Controls ──────────────────────────────────────────────────────────

function debounce(func, wait) {
  let timeout;
  return function (...args) {
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(this, args), wait);
  };
}

function setVolumeControlsEnabled(enabled) {
  if (!el.volume || !el.volume.panel) return;
  el.volume.panel.classList.toggle('disabled', !enabled);
  if (el.volume.slider) el.volume.slider.disabled = !enabled;
  if (el.volume.btnMute) el.volume.btnMute.disabled = !enabled;
  if (el.volume.btnDown) el.volume.btnDown.disabled = !enabled;
  if (el.volume.btnUp) el.volume.btnUp.disabled = !enabled;
}

function updateVolumeUI(level, isMuted) {
  state.volume = level;
  state.isMuted = Boolean(isMuted);

  if (el.volume.slider && document.activeElement !== el.volume.slider) {
    el.volume.slider.value = level;
  }
  if (el.volume.label) {
    el.volume.label.textContent = `${level}%`;
  }
  if (el.volume.btnMute && el.volume.muteIcon) {
    el.volume.btnMute.classList.toggle('is-muted', state.isMuted);
    const iconName = state.isMuted ? 'volume-x' : (level > 50 ? 'volume-2' : (level > 0 ? 'volume-1' : 'volume-x'));
    el.volume.muteIcon.setAttribute('data-lucide', iconName);
    refreshIcons(el.volume.btnMute);
  }
}

async function sendVolumeCommand(payload) {
  try {
    state.isVolumeChanging = true;
    const res = await fetch('/api/cast/volume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.success) {
      updateVolumeUI(data.level, data.isMuted);
    } else {
      showToast(`Volume error: ${data.error}`, 'error');
      updateVolumeUI(state.volume, state.isMuted);
    }
  } catch (err) {
    console.error('Failed to change volume:', err);
    showToast('Failed to change volume.', 'error');
    updateVolumeUI(state.volume, state.isMuted);
  } finally {
    setTimeout(() => {
      state.isVolumeChanging = false;
    }, 300);
  }
}

// ── Terminal Log Rendering ────────────────────────────────────────────────────

function appendLogsToTerminal(logLines) {
  const frag = document.createDocumentFragment();

  logLines.forEach((line) => {
    const logEl = document.createElement('div');
    logEl.className = 'log-line';

    if (line.includes('[System]')) logEl.classList.add('log-system');
    else if (line.includes('[yt-dlp]') || line.includes('[yt-dlp-error]')) logEl.classList.add('log-ytdlp');
    else if (line.includes('[VLC]') || line.includes('[VLC-error]')) logEl.classList.add('log-vlc');
    else if (line.includes('Error') || line.includes('error') || line.includes('[System-Error]')) logEl.classList.add('log-error');

    logEl.textContent = line;
    frag.appendChild(logEl);
  });

  el.terminal.body.appendChild(frag);

  if (state.autoScroll) {
    el.terminal.body.scrollTop = el.terminal.body.scrollHeight;
  }
}

function appendSystemLog(message) {
  const timestamp = new Date().toLocaleTimeString();
  appendLogsToTerminal([`[${timestamp}] [System] ${message}`]);
}

function appendErrorLog(message) {
  const timestamp = new Date().toLocaleTimeString();
  appendLogsToTerminal([`[${timestamp}] [Error] ${message}`]);
}

function clearTerminal() {
  el.terminal.body.innerHTML = '<div class="log-line log-system">[System] Console cleared.</div>';
  state.logCount = 0;
}

function copyLogs() {
  const lines = el.terminal.body.querySelectorAll('.log-line');
  const text = Array.from(lines).map(l => l.textContent).join('\n');
  navigator.clipboard.writeText(text).then(() => {
    const btn = el.terminal.btnCopy;
    const original = btn.innerHTML;
    btn.innerHTML = '<i data-lucide="check" class="icon-sm"></i> Copied!';
    lucide.createIcons();
    setTimeout(() => {
      btn.innerHTML = original;
      lucide.createIcons();
    }, 2000);
  }).catch(() => {
    alert('Failed to copy logs to clipboard.');
  });
}

function toggleAutoscroll() {
  state.autoScroll = !state.autoScroll;
  el.terminal.btnAutoscroll.classList.toggle('active', state.autoScroll);
  el.terminal.btnAutoscroll.innerHTML = state.autoScroll
    ? '<i data-lucide="check" class="icon-sm"></i> Auto Scroll'
    : '<i data-lucide="x" class="icon-sm"></i> Manual Scroll';
  refreshIcons(el.terminal.btnAutoscroll);
}

// ── History Presets ──────────────────────────────────────────────────────────

async function fetchHistory() {
  renderHistorySkeletons();
  try {
    const res = await fetch('/api/history');
    state.history = await res.json();
    renderHistoryList();
  } catch (err) {
    console.error('Failed to fetch history presets:', err);
    el.history.list.innerHTML = '<div class="empty-state">Failed to load presets.</div>';
  }
}

function renderHistoryList() {
  el.history.list.innerHTML = '';

  if (state.history.length === 0) {
    el.history.list.innerHTML = '<div class="empty-state">No presets saved yet.</div>';
    return;
  }

  const frag = document.createDocumentFragment();

  state.history.forEach((item) => {
    const card = document.createElement('div');
    card.className = 'history-item';

    const meta = document.createElement('div');
    meta.className = 'history-meta';

    const name = document.createElement('div');
    name.className = 'history-name';
    name.textContent = item.name;

    const url = document.createElement('div');
    url.className = 'history-url';
    url.textContent = item.url;

    meta.appendChild(name);
    meta.appendChild(url);

    const actions = document.createElement('div');
    actions.className = 'history-actions';

    // Quick-load and Cast
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'btn-history-play';
    playBtn.setAttribute('aria-label', `Cast preset ${item.name}`);
    playBtn.innerHTML = '<i data-lucide="play"></i> Cast';
    playBtn.addEventListener('click', () => {
      el.controls.streamUrl.value = item.url;
      renderHeaders(el.controls.headersList, item.headers);
      renderKeys(el.controls.keysList, item.keys);
      el.controls.savePresetCheckbox.checked = false;
      el.controls.streamUrl.scrollIntoView({ behavior: 'smooth' });
      if (el.controls.deviceSelect.value) {
        handleCastStart();
      } else {
        appendSystemLog(`Loaded preset "${item.name}". Select a device and start casting.`);
        showToast(`Loaded preset: ${item.name}`, 'info');
      }
    });

    // Edit
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-icon';
    editBtn.setAttribute('aria-label', `Edit preset ${item.name}`);
    editBtn.innerHTML = '<i data-lucide="edit-2"></i>';
    editBtn.addEventListener('click', () => openPresetModal(item));

    // Delete
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn-icon';
    deleteBtn.setAttribute('aria-label', `Delete preset ${item.name}`);
    deleteBtn.innerHTML = '<i data-lucide="trash-2"></i>';
    deleteBtn.addEventListener('click', () => deletePreset(item.id));

    actions.appendChild(playBtn);
    actions.appendChild(editBtn);
    actions.appendChild(deleteBtn);

    card.appendChild(meta);
    card.appendChild(actions);
    frag.appendChild(card);
  });

  el.history.list.appendChild(frag);
  refreshIcons(el.history.list);
}

async function saveUrlToHistory(url, headers, keys) {
  if (state.history.some((item) => item.url === url)) {
    showToast('URL already exists in presets.', 'info');
    return;
  }

  const name = `Stream - ${new Date().toLocaleDateString()}`;
  try {
    const res = await fetch('/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, url, headers, keys }),
    });
    if (res.ok) {
      await fetchHistory();
    }
  } catch (err) {
    console.error('Failed to auto-save preset:', err);
  }
}

// ── Preset Modal ──────────────────────────────────────────────────────────────

function openPresetModal(item = null) {
  if (item) {
    el.modal.title.textContent = 'Edit Stream Preset';
    el.modal.idInput.value = item.id;
    el.modal.nameInput.value = item.name;
    el.modal.urlInput.value = item.url;
    renderHeaders(el.modal.headersList, item.headers);
    renderKeys(el.modal.keysList, item.keys);
  } else {
    el.modal.title.textContent = 'Add Stream Preset';
    el.modal.idInput.value = '';
    el.modal.nameInput.value = '';
    el.modal.urlInput.value = '';
    el.modal.headersList.innerHTML = '';
    el.modal.keysList.innerHTML = '';
  }
  el.modal.overlay.classList.add('open');
}

function closePresetModal() {
  el.modal.overlay.classList.remove('open');
}

async function savePreset() {
  const id = el.modal.idInput.value;
  const name = el.modal.nameInput.value.trim();
  const url = el.modal.urlInput.value.trim();
  const headers = serializeHeaders(el.modal.headersList);
  const keys = serializeKeys(el.modal.keysList);

  try {
    let res;
    if (id) {
      res = await fetch(`/api/history/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url, headers, keys }),
      });
    } else {
      res = await fetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url, headers, keys }),
      });
    }

    if (res.ok) {
      closePresetModal();
      await fetchHistory();
      appendSystemLog(`Preset "${name}" saved successfully.`);
      showToast(`Preset "${name}" saved!`, 'success');
    } else {
      const errData = await res.json();
      showToast(`Failed to save preset: ${errData.error}`, 'error');
    }
  } catch (err) {
    console.error('Failed to save preset:', err);
    showToast('Server error saving preset.', 'error');
  }
}

async function deletePreset(id) {
  if (!confirm('Are you sure you want to delete this preset?')) return;

  try {
    const res = await fetch(`/api/history/${id}`, { method: 'DELETE' });
    if (res.ok) {
      await fetchHistory();
      appendSystemLog('Preset deleted.');
      showToast('Preset deleted.', 'success');
    } else {
      showToast('Failed to delete preset.', 'error');
    }
  } catch (err) {
    console.error('Failed to delete preset:', err);
    showToast('Error deleting preset.', 'error');
  }
}

// ── AirPlay Pairing Functions ─────────────────────────────────────────────────

async function openPairModal(ip, deviceId = '', autoResumeCast = false) {
  state.pairingSession = { ip, deviceId, autoResumeCast };

  const dev = state.devices.find((d) => d.ip === ip && d.type === 'airplay');
  const devName = dev ? dev.name : 'AirPlay Device';

  el.pairModal.deviceName.textContent = devName;
  el.pairModal.deviceIp.textContent = ip;
  el.pairModal.pinInput.value = '';
  el.pairModal.errorMsg.style.display = 'none';
  el.pairModal.errorMsg.textContent = '';
  el.pairModal.stepLoading.style.display = 'block';
  el.pairModal.form.style.display = 'none';
  el.pairModal.loadingText.textContent = `Connecting to ${devName} & requesting PIN...`;
  el.pairModal.overlay.classList.add('open');
  refreshIcons(el.pairModal.overlay);

  try {
    const res = await fetch('/api/airplay/pair/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip, deviceId }),
    });
    const data = await res.json();

    if (data.success) {
      el.pairModal.stepLoading.style.display = 'none';
      el.pairModal.form.style.display = 'block';
      el.pairModal.pinInput.focus();
      appendSystemLog(`AirPlay pairing initiated for ${devName} (${ip}). PIN displayed on screen.`);
    } else {
      el.pairModal.stepLoading.style.display = 'none';
      el.pairModal.form.style.display = 'block';
      el.pairModal.errorMsg.textContent = data.error || 'Failed to start pairing.';
      el.pairModal.errorMsg.style.display = 'block';
      showToast(`Pairing failed to start: ${data.error}`, 'error');
    }
  } catch (err) {
    el.pairModal.stepLoading.style.display = 'none';
    el.pairModal.form.style.display = 'block';
    el.pairModal.errorMsg.textContent = 'Server connection error during pairing.';
    el.pairModal.errorMsg.style.display = 'block';
    showToast('Server connection error.', 'error');
  }
}

async function handlePairSubmit(e) {
  if (e) e.preventDefault();
  const pin = el.pairModal.pinInput.value.trim();

  if (!pin) {
    el.pairModal.errorMsg.textContent = 'Please enter the 4-digit PIN code.';
    el.pairModal.errorMsg.style.display = 'block';
    return;
  }

  el.pairModal.btnSubmit.disabled = true;
  el.pairModal.btnSubmit.innerHTML = '<span class="spinner"></span> Verifying...';
  el.pairModal.errorMsg.style.display = 'none';

  try {
    const res = await fetch('/api/airplay/pair/finish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json();

    if (data.success) {
      const { ip, autoResumeCast } = state.pairingSession || {};
      appendSystemLog(`AirPlay device successfully paired: ${data.message}`);
      showToast('Device paired successfully!', 'success');

      // Mark device as paired in state
      if (ip) {
        state.devices.forEach((d) => {
          if (d.ip === ip && d.type === 'airplay') {
            d.paired = true;
            d.requiresPairing = false;
          }
        });
        populateDeviceSelect();
      }

      closePairModal(false);

      if (autoResumeCast) {
        appendSystemLog('Automatically resuming cast after pairing...');
        handleCastStart();
      }
    } else {
      el.pairModal.errorMsg.textContent = data.error || 'Pairing verification failed. Check PIN and try again.';
      el.pairModal.errorMsg.style.display = 'block';
      el.pairModal.pinInput.select();
    }
  } catch (err) {
    el.pairModal.errorMsg.textContent = 'Server connection error verifying PIN.';
    el.pairModal.errorMsg.style.display = 'block';
  } finally {
    el.pairModal.btnSubmit.disabled = false;
    el.pairModal.btnSubmit.innerHTML = '<i data-lucide="check"></i> Confirm & Pair';
    refreshIcons(el.pairModal.btnSubmit);
  }
}

function closePairModal(sendCancel = true) {
  if (sendCancel) {
    fetch('/api/airplay/pair/cancel', { method: 'POST' }).catch(() => {});
  }
  el.pairModal.overlay.classList.remove('open');
  state.pairingSession = null;
}

// ── Initialization ────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  checkSystemStatus();
  fetchHistory();
  scanDevices();

  // Event listeners
  el.controls.btnScan.addEventListener('click', scanDevices);
  el.controls.deviceSelect.addEventListener('change', updatePairButtonVisibility);
  if (el.controls.btnPair) {
    el.controls.btnPair.addEventListener('click', () => {
      const val = el.controls.deviceSelect.value;
      if (!val) return;
      try {
        const parsed = JSON.parse(val);
        openPairModal(parsed.ip, parsed.id);
      } catch (e) {}
    });
  }
  el.controls.btnAddHeader.addEventListener('click', () => addHeaderRow(el.controls.headersList));
  el.modal.btnAddHeader.addEventListener('click', () => addHeaderRow(el.modal.headersList));
  el.controls.btnAddKey.addEventListener('click', () => addKeyRow(el.controls.keysList));
  el.modal.btnAddKey.addEventListener('click', () => addKeyRow(el.modal.keysList));
  el.controls.btnCast.addEventListener('click', handleCastStart);
  el.controls.btnStop.addEventListener('click', handleCastStop);
  el.terminal.btnClear.addEventListener('click', clearTerminal);
  el.terminal.btnCopy.addEventListener('click', copyLogs);
  el.terminal.btnAutoscroll.addEventListener('click', toggleAutoscroll);

  // Volume event listeners
  if (el.volume.slider) {
    const debouncedSetVolume = debounce((val) => {
      sendVolumeCommand({ action: 'set', level: val });
    }, 200);

    el.volume.slider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      if (el.volume.label) {
        el.volume.label.textContent = `${val}%`;
      }
      state.volume = val;
      state.isMuted = val === 0;
      if (el.volume.btnMute && el.volume.muteIcon) {
        el.volume.btnMute.classList.toggle('is-muted', state.isMuted);
        const iconName = state.isMuted ? 'volume-x' : (val > 50 ? 'volume-2' : (val > 0 ? 'volume-1' : 'volume-x'));
        el.volume.muteIcon.setAttribute('data-lucide', iconName);
        refreshIcons(el.volume.btnMute);
      }
      debouncedSetVolume(val);
    });
  }

  if (el.volume.btnDown) {
    el.volume.btnDown.addEventListener('click', () => {
      const nextVal = Math.max(0, state.volume - 5);
      updateVolumeUI(nextVal, nextVal === 0);
      sendVolumeCommand({ action: 'down', step: 5 });
    });
  }

  if (el.volume.btnUp) {
    el.volume.btnUp.addEventListener('click', () => {
      const nextVal = Math.min(100, state.volume + 5);
      updateVolumeUI(nextVal, false);
      sendVolumeCommand({ action: 'up', step: 5 });
    });
  }

  if (el.volume.btnMute) {
    el.volume.btnMute.addEventListener('click', () => {
      const targetMute = !state.isMuted;
      sendVolumeCommand({ action: 'mute', isMuted: targetMute });
    });
  }

  // Modal events
  el.history.btnCreate.addEventListener('click', () => openPresetModal());
  el.modal.btnClose.addEventListener('click', closePresetModal);
  el.modal.btnCancel.addEventListener('click', closePresetModal);
  el.modal.form.addEventListener('submit', savePreset);

  // Pair modal events
  if (el.pairModal.btnClose) {
    el.pairModal.btnClose.addEventListener('click', () => closePairModal(true));
  }
  if (el.pairModal.btnCancel) {
    el.pairModal.btnCancel.addEventListener('click', () => closePairModal(true));
  }
  if (el.pairModal.form) {
    el.pairModal.form.addEventListener('submit', handlePairSubmit);
  }
});
