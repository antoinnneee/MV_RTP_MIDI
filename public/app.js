'use strict';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const dom = {
  statusBeacon: $('#statusBeacon'), headerStatus: $('#headerStatus'), sessionPill: $('#sessionPill'),
  sessionForm: $('#sessionForm'), sessionName: $('#sessionName'), sessionPort: $('#sessionPort'),
  dataPort: $('#dataPort'), autoAccept: $('#autoAccept'), sessionToggle: $('#sessionToggle'),
  localAddress: $('#localAddress'), localSsrc: $('#localSsrc'), discoveredList: $('#discoveredList'),
  connectForm: $('#connectForm'), remoteHost: $('#remoteHost'), remotePort: $('#remotePort'),
  peerList: $('#peerList'), peerCount: $('#peerCount'), targetSelect: $('#targetSelect'),
  channelSelect: $('#channelSelect'), velocityInput: $('#velocityInput'), velocityValue: $('#velocityValue'),
  octaveValue: $('#octaveValue'), piano: $('#piano'), messageForm: $('#messageForm'),
  pitchValue: $('#pitchValue'), pitchOutput: $('#pitchOutput'), logList: $('#logList'),
  inCount: $('#inCount'), outCount: $('#outCount'), monitorPeerCount: $('#monitorPeerCount'),
  toastStack: $('#toastStack'), panicButton: $('#panicButton'), clearLog: $('#clearLog'),
};

let state = null;
let activeTab = 'cc';
let octave = 3;
let initialLogsLoaded = false;
const heldNotes = new Map();
const keyboardLayout = [
  ['q', 0], ['z', 1], ['s', 2], ['e', 3], ['d', 4], ['f', 5], ['t', 6],
  ['g', 7], ['y', 8], ['h', 9], ['u', 10], ['j', 11], ['k', 12],
];
const keyMap = new Map(keyboardLayout);
const keyLabelByOffset = new Map(keyboardLayout.map(([key, offset]) => [offset, key.toUpperCase()]));

for (let channel = 1; channel <= 16; channel += 1) {
  const option = document.createElement('option');
  option.value = channel;
  option.textContent = `Canal ${channel}`;
  dom.channelSelect.append(option);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  })[character]);
}

function hexBytes(bytes) {
  return (bytes || []).map((byte) => Number(byte).toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

function toast(message, isError = false) {
  const element = document.createElement('div');
  element.className = `toast${isError ? ' error' : ''}`;
  element.textContent = message;
  dom.toastStack.append(element);
  setTimeout(() => element.remove(), 4200);
}

async function api(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Erreur HTTP ${response.status}`);
  return payload;
}

function phaseLabel(phase) {
  return ({
    connected: 'Connecté',
    'inviting-control': 'Invitation · contrôle',
    'inviting-midi': 'Invitation · MIDI',
    'awaiting-midi': 'Attente du canal MIDI',
    timeout: 'Sans réponse',
    rejected: 'Refusé',
  })[phase] || phase;
}

const networkIcon = `
  <span class="device-icon"><svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 1 8.4 0M5 5a10 10 0 0 1 14 0M7.8 16.2a6 6 0 0 0 8.4 0M5 19a10 10 0 0 0 14 0"/>
  </svg></span>`;

function renderDiscovered(items) {
  if (!items.length) {
    dom.discoveredList.className = 'device-list empty-list';
    dom.discoveredList.innerHTML = '<p>Aucun appareil annoncé pour le moment.</p>';
    return;
  }
  dom.discoveredList.className = 'device-list';
  dom.discoveredList.innerHTML = items.map((device) => `
    <div class="device">
      ${networkIcon}
      <span class="device-copy"><strong>${escapeHtml(device.name)}</strong><small>${escapeHtml(device.host)}:${device.port}</small></span>
      <button class="device-action connect-device" type="button" data-host="${escapeHtml(device.host)}" data-port="${device.port}" title="Se connecter" aria-label="Se connecter à ${escapeHtml(device.name)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
      </button>
    </div>`).join('');
}

function renderPeers(peers) {
  dom.peerCount.textContent = peers.length;
  dom.monitorPeerCount.textContent = peers.filter((peer) => peer.connected).length;
  if (!peers.length) {
    dom.peerList.className = 'device-list empty-list';
    dom.peerList.innerHTML = '<p>Aucune connexion active.</p>';
  } else {
    dom.peerList.className = 'device-list';
    dom.peerList.innerHTML = peers.map((peer) => {
      const detail = peer.connected && peer.latencyMs !== null
        ? `${peer.host}:${peer.controlPort} · ${peer.latencyMs.toFixed(1)} ms`
        : `${peer.host}:${peer.controlPort}`;
      return `<div class="device">
        ${networkIcon}
        <span class="device-copy"><strong>${escapeHtml(peer.name)}</strong><small class="peer-state ${peer.connected ? 'connected' : ''}">${escapeHtml(phaseLabel(peer.phase))} · ${escapeHtml(detail)}</small></span>
        <button class="device-action disconnect disconnect-peer" type="button" data-id="${peer.id}" title="Déconnecter" aria-label="Déconnecter ${escapeHtml(peer.name)}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>
        </button>
      </div>`;
    }).join('');
  }
  const selected = dom.targetSelect.value;
  dom.targetSelect.innerHTML = '<option value="all">Tous les pairs</option>' + peers.filter((peer) => peer.connected)
    .map((peer) => `<option value="${peer.id}">${escapeHtml(peer.name)}</option>`).join('');
  if ([...dom.targetSelect.options].some((option) => option.value === selected)) dom.targetSelect.value = selected;
}

function renderState(next) {
  state = next;
  const session = next.session;
  dom.statusBeacon.className = `status-beacon${session.running ? ' online' : next.lastError ? ' error' : ''}`;
  dom.headerStatus.textContent = session.running
    ? `${session.peers.filter((peer) => peer.connected).length} pair(s) · UDP ${session.port}/${session.dataPort}`
    : next.lastError ? 'Session en erreur' : 'Session arrêtée';
  dom.sessionPill.textContent = session.running ? 'En ligne' : 'Arrêtée';
  dom.sessionPill.className = `state-pill${session.running ? ' online' : ''}`;
  dom.sessionToggle.textContent = session.running ? 'Arrêter la session' : 'Démarrer la session';
  dom.sessionToggle.className = `primary-action${session.running ? ' stop' : ''}`;
  dom.sessionName.value = session.name;
  dom.sessionPort.value = session.port;
  dom.dataPort.textContent = session.dataPort;
  dom.autoAccept.checked = session.autoAccept;
  dom.sessionName.disabled = session.running;
  dom.sessionPort.disabled = session.running;
  dom.autoAccept.disabled = session.running;
  dom.localSsrc.textContent = session.ssrc;
  dom.localAddress.textContent = next.addresses.length
    ? next.addresses.map((entry) => `${entry.address}:${session.port}`).join(' · ')
    : `127.0.0.1:${session.port}`;
  renderDiscovered(next.discovered || []);
  renderPeers(session.peers || []);
  if (!initialLogsLoaded) {
    initialLogsLoaded = true;
    dom.logList.replaceChildren();
    for (const log of next.logs || []) appendLog(log, false);
    updateLogStats();
  }
}

function appendLog(entry, animate = true) {
  const item = document.createElement('li');
  item.className = 'log-entry';
  if (!animate) item.style.animation = 'none';
  const date = new Date(entry.time);
  const label = ({ in: 'IN', out: 'OUT', system: 'SYS', warning: '!', error: 'ERR' })[entry.direction] || 'SYS';
  item.innerHTML = `
    <time datetime="${date.toISOString()}">${date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
    <span class="direction ${escapeHtml(entry.direction)}">${label}</span>
    <span class="log-copy"><strong>${escapeHtml(entry.message)}</strong><small>${entry.peerName ? `${escapeHtml(entry.peerName)} · ` : ''}${hexBytes(entry.bytes) || 'APPLE MIDI'}</small></span>`;
  dom.logList.prepend(item);
  while (dom.logList.children.length > 160) dom.logList.lastElementChild.remove();
  updateLogStats();
}

function updateLogStats() {
  dom.inCount.textContent = dom.logList.querySelectorAll('.direction.in').length;
  dom.outCount.textContent = dom.logList.querySelectorAll('.direction.out').length;
}

function createPiano() {
  dom.piano.replaceChildren();
  const start = (octave + 1) * 12;
  const notes = Array.from({ length: 25 }, (_, index) => start + index);
  const blackClasses = new Set([1, 3, 6, 8, 10]);
  const whiteNotes = notes.filter((note) => !blackClasses.has(note % 12));
  const whiteWidth = 100 / whiteNotes.length;
  let whiteIndex = 0;
  for (const note of notes) {
    const semitone = note % 12;
    const keyboardLabel = keyLabelByOffset.get(note - start);
    const isBlack = blackClasses.has(semitone);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `key ${isBlack ? 'black' : 'white'}`;
    button.dataset.note = note;
    button.setAttribute('aria-label', `Note MIDI ${note}${keyboardLabel ? `, touche ${keyboardLabel}` : ''}`);
    if (isBlack) {
      const width = whiteWidth * 0.62;
      button.style.width = `${width}%`;
      button.style.left = `${whiteIndex * whiteWidth - width / 2}%`;
    } else {
      button.style.width = `${whiteWidth}%`;
      button.style.left = `${whiteIndex * whiteWidth}%`;
      whiteIndex += 1;
    }
    if (keyboardLabel) button.insertAdjacentHTML('beforeend', `<span class="computer-key">${keyboardLabel}</span>`);
    if (!isBlack && semitone === 0) button.insertAdjacentHTML('beforeend', `<span class="key-note">C${Math.floor(note / 12) - 1}</span>`);
    button.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      noteOn(note, `pointer-${event.pointerId}`);
    });
    const release = (event) => noteOff(note, `pointer-${event.pointerId}`);
    button.addEventListener('pointerup', release);
    button.addEventListener('pointercancel', release);
    dom.piano.append(button);
  }
  dom.octaveValue.textContent = octave;
}

function sendBytes(bytes, quiet = false) {
  return api('/api/send', { bytes, target: dom.targetSelect.value }).catch((error) => {
    if (!quiet) toast(error.message, true);
    throw error;
  });
}

function noteOn(note, source) {
  if (heldNotes.has(source)) return;
  heldNotes.set(source, note);
  dom.piano.querySelector(`[data-note="${note}"]`)?.classList.add('active');
  const channel = Number(dom.channelSelect.value) - 1;
  sendBytes([0x90 | channel, note, Number(dom.velocityInput.value)]).catch(() => {});
}

function noteOff(note, source) {
  if (!heldNotes.has(source)) return;
  heldNotes.delete(source);
  if (![...heldNotes.values()].includes(note)) dom.piano.querySelector(`[data-note="${note}"]`)?.classList.remove('active');
  const channel = Number(dom.channelSelect.value) - 1;
  sendBytes([0x80 | channel, note, 0], true).catch(() => {});
}

dom.sessionPort.addEventListener('input', () => {
  dom.dataPort.textContent = Number(dom.sessionPort.value || 0) + 1;
});

dom.sessionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  dom.sessionToggle.disabled = true;
  try {
    if (state?.session.running) {
      await api('/api/session/stop');
      toast('Session arrêtée.');
    } else {
      await api('/api/session/start', {
        name: dom.sessionName.value,
        port: Number(dom.sessionPort.value),
        autoAccept: dom.autoAccept.checked,
      });
      toast('Session visible sur le réseau local.');
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    dom.sessionToggle.disabled = false;
  }
});

dom.connectForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api('/api/connect', { host: dom.remoteHost.value.trim(), port: Number(dom.remotePort.value) });
    toast('Invitation AppleMIDI envoyée.');
  } catch (error) { toast(error.message, true); }
});

dom.discoveredList.addEventListener('click', async (event) => {
  const button = event.target.closest('.connect-device');
  if (!button) return;
  try {
    await api('/api/connect', { host: button.dataset.host, port: Number(button.dataset.port) });
    toast(`Invitation envoyée à ${button.dataset.host}.`);
  } catch (error) { toast(error.message, true); }
});

dom.peerList.addEventListener('click', async (event) => {
  const button = event.target.closest('.disconnect-peer');
  if (!button) return;
  try { await api('/api/disconnect', { id: button.dataset.id }); }
  catch (error) { toast(error.message, true); }
});

dom.velocityInput.addEventListener('input', () => { dom.velocityValue.textContent = dom.velocityInput.value; });
dom.pitchValue.addEventListener('input', () => { dom.pitchOutput.textContent = dom.pitchValue.value; });
$('#octaveDown').addEventListener('click', () => { octave = Math.max(0, octave - 1); releaseAllNotes(); createPiano(); });
$('#octaveUp').addEventListener('click', () => { octave = Math.min(7, octave + 1); releaseAllNotes(); createPiano(); });

function releaseAllNotes() {
  for (const [source, note] of [...heldNotes]) noteOff(note, source);
}

$$('.tab').forEach((tab) => tab.addEventListener('click', () => {
  activeTab = tab.dataset.tab;
  $$('.tab').forEach((item) => {
    const active = item === tab;
    item.classList.toggle('active', active);
    item.setAttribute('aria-selected', String(active));
  });
  $$('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === activeTab));
}));

dom.messageForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const channel = Number(dom.channelSelect.value) - 1;
  let bytes;
  if (activeTab === 'cc') bytes = [0xb0 | channel, Number($('#ccNumber').value), Number($('#ccValue').value)];
  else if (activeTab === 'program') bytes = [0xc0 | channel, Number($('#programValue').value)];
  else if (activeTab === 'pitch') {
    const value = Number(dom.pitchValue.value);
    bytes = [0xe0 | channel, value & 0x7f, (value >>> 7) & 0x7f];
  } else {
    const tokens = $('#rawValue').value.trim().replace(/0x/gi, '').split(/[\s,;:-]+/).filter(Boolean);
    if (!tokens.length || tokens.some((token) => !/^[0-9a-fA-F]{1,2}$/.test(token))) {
      toast('Saisissez des octets hexadécimaux, par exemple 90 3C 64.', true);
      return;
    }
    bytes = tokens.map((token) => parseInt(token, 16));
  }
  try { await sendBytes(bytes); }
  catch { /* sendBytes already reports the error */ }
});

dom.panicButton.addEventListener('click', async () => {
  releaseAllNotes();
  try {
    await api('/api/panic', { target: dom.targetSelect.value });
    toast('Toutes les notes et tous les contrôleurs ont été coupés.');
  } catch (error) { toast(error.message, true); }
});

dom.clearLog.addEventListener('click', () => {
  dom.logList.replaceChildren();
  updateLogStats();
});

window.addEventListener('keydown', (event) => {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  const offset = keyMap.get(event.key.toLowerCase());
  if (offset === undefined) return;
  event.preventDefault();
  noteOn((octave + 1) * 12 + offset, `key-${event.key.toLowerCase()}`);
});

window.addEventListener('keyup', (event) => {
  const offset = keyMap.get(event.key.toLowerCase());
  if (offset === undefined) return;
  noteOff((octave + 1) * 12 + offset, `key-${event.key.toLowerCase()}`);
});

window.addEventListener('blur', releaseAllNotes);

async function initialise() {
  createPiano();
  try {
    const response = await fetch('/api/state');
    renderState(await response.json());
  } catch (error) {
    toast(`Interface locale inaccessible: ${error.message}`, true);
  }
  const events = new EventSource('/api/events');
  events.addEventListener('state', (event) => renderState(JSON.parse(event.data)));
  events.addEventListener('log', (event) => appendLog(JSON.parse(event.data)));
  events.addEventListener('error', () => {
    dom.statusBeacon.className = 'status-beacon error';
    dom.headerStatus.textContent = 'Reconnexion à l’application…';
  });
  events.addEventListener('open', () => {
    if (state) renderState(state);
  });
}

initialise();
