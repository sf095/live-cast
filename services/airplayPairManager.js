/**
 * AirPlay Pair Manager
 * Manages the interactive pairing lifecycle with Apple TV / AirPlay devices.
 */
const { spawn } = require('child_process');
const path = require('path');

let activePairingSession = null;

/**
 * Cancel any ongoing pairing session.
 */
function cancelAirPlayPairing() {
  if (activePairingSession) {
    try {
      if (activePairingSession.timer) clearTimeout(activePairingSession.timer);
      if (activePairingSession.proc && !activePairingSession.proc.killed) {
        activePairingSession.proc.stdin.write('CANCEL\n');
        setTimeout(() => {
          try { activePairingSession.proc.kill('SIGKILL'); } catch (e) {}
        }, 1000);
      }
    } catch (e) {}
    activePairingSession = null;
  }
}

/**
 * Start an interactive pairing process for an AirPlay device.
 * Triggers the TV to display a 4-digit PIN.
 *
 * @param {string} ip - Device IP
 * @param {string} [deviceId] - Device identifier (MAC / ID)
 * @returns {Promise<{success: boolean, message: string, name?: string, ip?: string}>}
 */
function startAirPlayPairing(ip, deviceId = '') {
  cancelAirPlayPairing();

  const scriptPath = path.join(__dirname, 'pairAirplay.py');
  const args = [scriptPath, ip, deviceId];

  return new Promise((resolve, reject) => {
    let resolved = false;
    let proc;
    try {
      proc = spawn('python3', args);
    } catch (err) {
      return reject(err);
    }

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        cancelAirPlayPairing();
        reject(new Error('Pairing timed out waiting for device to display PIN.'));
      }
    }, 15000);

    let stdoutBuffer = '';
    let stderrBuffer = '';

    const session = {
      proc,
      ip,
      deviceId,
      timer,
      pinResolver: null,
      pinRejecter: null,
    };
    activePairingSession = session;

    proc.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop(); // keep trailing incomplete line

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const data = JSON.parse(trimmed);
          if (data.status === 'pin_displayed' && !resolved) {
            resolved = true;
            clearTimeout(timer);
            resolve({
              success: true,
              message: 'PIN code displayed on device screen.',
              deviceProvidesPin: data.device_provides_pin,
              name: data.name,
              ip: data.ip,
            });
          } else if (data.status === 'success') {
            if (session.pinResolver) {
              session.pinResolver({ success: true, message: data.message });
            }
          } else if (data.status === 'error') {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              reject(new Error(data.error || 'Pairing error'));
            } else if (session.pinRejecter) {
              session.pinRejecter(new Error(data.error || 'Pairing error'));
            }
          }
        } catch (e) {
          // Ignore non-JSON lines (e.g. python warnings)
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuffer += chunk.toString();
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (!resolved) {
        resolved = true;
        reject(new Error(stderrBuffer.trim() || `Pairing process exited with code ${code}`));
      } else if (session.pinRejecter) {
        session.pinRejecter(new Error(stderrBuffer.trim() || `Pairing process exited with code ${code}`));
      }
      if (activePairingSession === session) {
        activePairingSession = null;
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (!resolved) {
        resolved = true;
        reject(err);
      } else if (session.pinRejecter) {
        session.pinRejecter(err);
      }
      if (activePairingSession === session) {
        activePairingSession = null;
      }
    });
  });
}

/**
 * Submit the PIN entered by the user.
 *
 * @param {string} pin - 4-digit PIN code
 * @returns {Promise<{success: boolean, message: string}>}
 */
function finishAirPlayPairing(pin) {
  if (!activePairingSession || !activePairingSession.proc) {
    return Promise.reject(new Error('No active pairing session. Please start pairing first.'));
  }

  const session = activePairingSession;

  return new Promise((resolve, reject) => {
    session.pinResolver = resolve;
    session.pinRejecter = reject;

    try {
      session.proc.stdin.write(`PIN:${pin.trim()}\n`);
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  startAirPlayPairing,
  finishAirPlayPairing,
  cancelAirPlayPairing,
};
