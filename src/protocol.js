'use strict';

const APPLE_MIDI_SIGNATURE = 0xffff;
const PROTOCOL_VERSION = 2;
const RTP_PAYLOAD_TYPE = 0x61;

const COMMANDS = Object.freeze({
  INVITATION: 'IN',
  ACCEPTED: 'OK',
  REJECTED: 'NO',
  END_SESSION: 'BY',
  SYNC: 'CK',
  RECEIVER_FEEDBACK: 'RS',
});

function randomUint32() {
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

function commandCode(command) {
  return (command.charCodeAt(0) << 8) | command.charCodeAt(1);
}

function readCommand(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.readUInt16BE(0) !== APPLE_MIDI_SIGNATURE) {
    return null;
  }
  return String.fromCharCode(buffer[2], buffer[3]);
}

function buildExchange(command, token, ssrc, name = '') {
  const safeName = Buffer.from(String(name), 'utf8');
  const packet = Buffer.alloc(17 + safeName.length);
  packet.writeUInt16BE(APPLE_MIDI_SIGNATURE, 0);
  packet.writeUInt16BE(commandCode(command), 2);
  packet.writeUInt32BE(PROTOCOL_VERSION, 4);
  packet.writeUInt32BE(token >>> 0, 8);
  packet.writeUInt32BE(ssrc >>> 0, 12);
  safeName.copy(packet, 16);
  packet[packet.length - 1] = 0;
  return packet;
}

function parseExchange(buffer) {
  const command = readCommand(buffer);
  if (!command || buffer.length < 16) return null;
  let end = buffer.indexOf(0, 16);
  if (end < 0) end = buffer.length;
  return {
    command,
    version: buffer.readUInt32BE(4),
    token: buffer.readUInt32BE(8),
    ssrc: buffer.readUInt32BE(12),
    name: buffer.subarray(16, end).toString('utf8'),
  };
}

function writeUInt64BE(buffer, value, offset) {
  buffer.writeBigUInt64BE(BigInt.asUintN(64, BigInt(value)), offset);
}

function buildSync(ssrc, count, timestamps = []) {
  const packet = Buffer.alloc(36);
  packet.writeUInt16BE(APPLE_MIDI_SIGNATURE, 0);
  packet.writeUInt16BE(commandCode(COMMANDS.SYNC), 2);
  packet.writeUInt32BE(ssrc >>> 0, 4);
  packet[8] = count & 0xff;
  for (let index = 0; index < 3; index += 1) {
    writeUInt64BE(packet, timestamps[index] || 0n, 12 + index * 8);
  }
  return packet;
}

function parseSync(buffer) {
  if (readCommand(buffer) !== COMMANDS.SYNC || buffer.length < 36) return null;
  return {
    command: COMMANDS.SYNC,
    ssrc: buffer.readUInt32BE(4),
    count: buffer[8],
    timestamps: [
      buffer.readBigUInt64BE(12),
      buffer.readBigUInt64BE(20),
      buffer.readBigUInt64BE(28),
    ],
  };
}

function buildFeedback(ssrc, sequence) {
  const packet = Buffer.alloc(12);
  packet.writeUInt16BE(APPLE_MIDI_SIGNATURE, 0);
  packet.writeUInt16BE(commandCode(COMMANDS.RECEIVER_FEEDBACK), 2);
  packet.writeUInt32BE(ssrc >>> 0, 4);
  packet.writeUInt16BE(sequence & 0xffff, 8);
  return packet;
}

function parseFeedback(buffer) {
  if (readCommand(buffer) !== COMMANDS.RECEIVER_FEEDBACK || buffer.length < 10) return null;
  return {
    command: COMMANDS.RECEIVER_FEEDBACK,
    ssrc: buffer.readUInt32BE(4),
    sequence: buffer.readUInt16BE(8),
  };
}

function encodeRtpMidi({ sequence, timestamp, ssrc, midi, marker = false }) {
  const command = Buffer.from(midi);
  if (!command.length || command.length > 0x0fff) {
    throw new RangeError('Un paquet RTP-MIDI doit contenir entre 1 et 4095 octets MIDI.');
  }
  const longHeader = command.length > 0x0f;
  const packet = Buffer.alloc(12 + (longHeader ? 2 : 1) + command.length);
  packet[0] = 0x80;
  // Les implémentations embarquées AppleMIDI courantes (notamment la
  // bibliothèque Arduino AppleMIDI) ignorent certains paquets marqués,
  // malgré l'indication historique de la documentation Apple. Elles
  // transmettent donc 0x61 par défaut et non 0xE1.
  packet[1] = (marker ? 0x80 : 0) | RTP_PAYLOAD_TYPE;
  packet.writeUInt16BE(sequence & 0xffff, 2);
  packet.writeUInt32BE(timestamp >>> 0, 4);
  packet.writeUInt32BE(ssrc >>> 0, 8);
  let cursor = 12;
  if (longHeader) {
    packet[cursor] = 0x80 | ((command.length >>> 8) & 0x0f);
    packet[cursor + 1] = command.length & 0xff;
    cursor += 2;
  } else {
    packet[cursor] = command.length & 0x0f;
    cursor += 1;
  }
  command.copy(packet, cursor);
  return packet;
}

function decodeRtpMidi(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 13 || (buffer[0] >>> 6) !== 2) return null;
  const csrcCount = buffer[0] & 0x0f;
  const hasExtension = (buffer[0] & 0x10) !== 0;
  let cursor = 12 + csrcCount * 4;
  if (cursor >= buffer.length) return null;
  if (hasExtension) {
    if (cursor + 4 > buffer.length) return null;
    cursor += 4 + buffer.readUInt16BE(cursor + 2) * 4;
  }
  if (cursor >= buffer.length) return null;
  const flags = buffer[cursor];
  const longHeader = (flags & 0x80) !== 0;
  const hasJournal = (flags & 0x40) !== 0;
  const zeroDelta = (flags & 0x20) !== 0;
  let commandLength = flags & 0x0f;
  cursor += 1;
  if (longHeader) {
    if (cursor >= buffer.length) return null;
    commandLength = (commandLength << 8) | buffer[cursor];
    cursor += 1;
  }
  if (cursor + commandLength > buffer.length) return null;
  const commandSection = buffer.subarray(cursor, cursor + commandLength);
  return {
    payloadType: buffer[1] & 0x7f,
    marker: (buffer[1] & 0x80) !== 0,
    sequence: buffer.readUInt16BE(2),
    timestamp: buffer.readUInt32BE(4),
    ssrc: buffer.readUInt32BE(8),
    hasJournal,
    zeroDelta,
    commandSection,
    messages: splitMidiCommands(commandSection, zeroDelta),
  };
}

function readVariableLength(bytes, start) {
  let cursor = start;
  let value = 0;
  for (let count = 0; count < 4 && cursor < bytes.length; count += 1) {
    const byte = bytes[cursor++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return { value, cursor };
  }
  return { value, cursor };
}

function midiDataLength(status) {
  if (status >= 0x80 && status <= 0xef) {
    const family = status & 0xf0;
    return family === 0xc0 || family === 0xd0 ? 1 : 2;
  }
  const systemLengths = {
    0xf1: 1, 0xf2: 2, 0xf3: 1, 0xf4: 0, 0xf5: 0, 0xf6: 0,
    0xf7: 0, 0xf8: 0, 0xf9: 0, 0xfa: 0, 0xfb: 0, 0xfc: 0,
    0xfd: 0, 0xfe: 0, 0xff: 0,
  };
  return systemLengths[status] ?? 0;
}

function splitMidiCommands(section, firstHasDelta = false) {
  const messages = [];
  let cursor = 0;
  let runningStatus = null;
  let first = true;
  while (cursor < section.length) {
    let delta = 0;
    if (!first || firstHasDelta) {
      const parsed = readVariableLength(section, cursor);
      delta = parsed.value;
      cursor = parsed.cursor;
      if (cursor >= section.length) break;
    }
    first = false;
    let status = section[cursor];
    const bytes = [];
    if (status >= 0x80) {
      cursor += 1;
      bytes.push(status);
      if (status < 0xf0) runningStatus = status;
      else if (status < 0xf8) runningStatus = null;
    } else if (runningStatus !== null) {
      status = runningStatus;
      bytes.push(status);
    } else {
      break;
    }
    if (status === 0xf0) {
      while (cursor < section.length) {
        const byte = section[cursor++];
        bytes.push(byte);
        if (byte === 0xf7) break;
      }
    } else {
      const count = midiDataLength(status);
      while (bytes.length <= count && cursor < section.length) bytes.push(section[cursor++]);
      if (bytes.length !== count + 1) break;
    }
    messages.push({ delta, bytes });
  }
  if (!messages.length && section.length) messages.push({ delta: 0, bytes: [...section] });
  return messages;
}

function describeMidi(bytes) {
  if (!bytes || !bytes.length) return 'Message vide';
  const status = bytes[0];
  const channel = (status & 0x0f) + 1;
  const family = status & 0xf0;
  if (family === 0x80) return `Note Off · ch ${channel} · note ${bytes[1]} · vél ${bytes[2]}`;
  if (family === 0x90) return `${bytes[2] === 0 ? 'Note Off' : 'Note On'} · ch ${channel} · note ${bytes[1]} · vél ${bytes[2]}`;
  if (family === 0xa0) return `Aftertouch poly · ch ${channel} · note ${bytes[1]} · ${bytes[2]}`;
  if (family === 0xb0) return `Control Change · ch ${channel} · CC ${bytes[1]} · ${bytes[2]}`;
  if (family === 0xc0) return `Programme · ch ${channel} · ${bytes[1]}`;
  if (family === 0xd0) return `Aftertouch · ch ${channel} · ${bytes[1]}`;
  if (family === 0xe0) return `Pitch bend · ch ${channel} · ${(bytes[2] << 7) | bytes[1]}`;
  if (status === 0xf0) return `SysEx · ${bytes.length} octets`;
  const system = { 0xf8: 'Horloge MIDI', 0xfa: 'Start', 0xfb: 'Continue', 0xfc: 'Stop', 0xfe: 'Active sensing', 0xff: 'Reset' };
  return system[status] || `MIDI ${bytes.map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ')}`;
}

module.exports = {
  COMMANDS,
  RTP_PAYLOAD_TYPE,
  randomUint32,
  readCommand,
  buildExchange,
  parseExchange,
  buildSync,
  parseSync,
  buildFeedback,
  parseFeedback,
  encodeRtpMidi,
  decodeRtpMidi,
  splitMidiCommands,
  describeMidi,
};
