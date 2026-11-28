// Polso — WHOOP 4.0 (gen4) wire protocol, pure functions, no I/O.
// Ported to JavaScript from OpenStrap/protocol (AGPL-3.0, https://github.com/OpenStrap).
// Polso is not affiliated with WHOOP, Inc. or with OpenStrap.

export const GATT = {
  service: '61080001-8d6d-82b8-614a-1c8cb0f8dcc6',
  cmdTo: '61080002-8d6d-82b8-614a-1c8cb0f8dcc6',
  cmdFrom: '61080003-8d6d-82b8-614a-1c8cb0f8dcc6',
  events: '61080004-8d6d-82b8-614a-1c8cb0f8dcc6',
  data: '61080005-8d6d-82b8-614a-1c8cb0f8dcc6',
  memfault: '61080007-8d6d-82b8-614a-1c8cb0f8dcc6',
};

export const SOF = 0xaa;
export const REV1 = 0x01;

export const PacketType = {
  command: 0x23,
  commandResponse: 0x24,
  realtimeData: 0x28,
  realtimeRawData: 0x2b,
  historicalData: 0x2f,
  event: 0x30,
  metadata: 0x31,
  consoleLogs: 0x32,
  realtimeImu: 0x33,
  historicalImu: 0x34,
};

export const Cmd = {
  linkValid: 0x01,
  toggleRealtimeHr: 0x03,
  reportVersionInfo: 0x07,
  setClock: 0x0a,
  getClock: 0x0b,
  abortHistorical: 0x14,
  sendHistoricalData: 0x16,
  historicalDataResult: 0x17,
  getBatteryLevel: 0x1a,
  getDataRange: 0x22,
  getHelloHarvard: 0x23,
  getAlarmTime: 0x43,
  getAdvertisingName: 0x4c,
  sendR10R11Realtime: 0x3f,
};

// Opcodes this app must never send: bond erase, reboot/power cycle, flash trim,
// firmware update, persistent sensor saves, config writes.
export const FORBIDDEN = new Set([
  0x0f, 0x19, 0x1d, 0x20, 0x24, 0x25, 0x26, 0x2d, 0x4d, 0x63, 0x77, 0x78, 0x7b,
  0x8e, 0x8f, 0x90, 0x92, 0x95, 0x99, 0x9a,
]);

export const SyncMeta = { historyStart: 1, historyEnd: 2, historyComplete: 3 };

// ── CRC ────────────────────────────────────────────────────────────────────
const CRC8_TABLE = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
    t[i] = c;
  }
  return t;
})();

export function crc8(bytes) {
  let crc = 0;
  for (const b of bytes) crc = CRC8_TABLE[(crc ^ b) & 0xff];
  return crc;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) crc = CRC32_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ── Little-endian helpers ──────────────────────────────────────────────────
const dv = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
export const u16 = (u8, o) => (o + 2 <= u8.length ? dv(u8).getUint16(o, true) : 0);
export const u32 = (u8, o) => (o + 4 <= u8.length ? dv(u8).getUint32(o, true) : 0);
export const i16 = (u8, o) => (o + 2 <= u8.length ? dv(u8).getInt16(o, true) : 0);
export const f32 = (u8, o) => (o + 4 <= u8.length ? dv(u8).getFloat32(o, true) : NaN);
export const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join(' ');

// ── Framing ────────────────────────────────────────────────────────────────
// Frame = [0xAA][u16 LE declared][crc8(len bytes)] + inner(padded to 4) + crc32 LE.
// `declared` = padded inner length + 4.
export function buildFrame(inner) {
  const padLen = (4 - (inner.length % 4)) % 4;
  const innerP = new Uint8Array(inner.length + padLen);
  innerP.set(inner);
  const declared = innerP.length + 4;
  const lenBytes = [declared & 0xff, (declared >> 8) & 0xff];
  const out = new Uint8Array(4 + innerP.length + 4);
  out[0] = SOF;
  out[1] = lenBytes[0];
  out[2] = lenBytes[1];
  out[3] = crc8(lenBytes);
  out.set(innerP, 4);
  dv(out).setUint32(4 + innerP.length, crc32(innerP), true);
  return out;
}

export function buildCommand(seq, opcode, payload = [0x00]) {
  if (FORBIDDEN.has(opcode)) throw new Error(`Comando 0x${opcode.toString(16)} bloccato per sicurezza`);
  return buildFrame(Uint8Array.from([PacketType.command, seq & 0xff, opcode & 0xff, ...payload]));
}

// Positive history-batch result: [0x23][seq][0x17][0x01] + 8-byte token.
export function buildHistoryAck(seq, token) {
  if (!token || token.length !== 8) throw new Error('token di 8 byte richiesto');
  return buildFrame(Uint8Array.from([PacketType.command, seq & 0xff, Cmd.historicalDataResult, REV1, ...token]));
}

// SET_CLOCK: [u32 epoch sec][u32 subsec in 1/32768 s] — 8 bytes exactly.
export function cmdSetClock(seq, nowMs = Date.now()) {
  const sec = Math.floor(nowMs / 1000);
  const sub = Math.floor(((nowMs % 1000) * 32768) / 1000);
  const p = new Uint8Array(8);
  const v = dv(p);
  v.setUint32(0, sec, true);
  v.setUint32(4, sub, true);
  return buildCommand(seq, Cmd.setClock, Array.from(p));
}

export const cmd = {
  hello: (s) => buildCommand(s, Cmd.getHelloHarvard, [0x00]),
  advName: (s) => buildCommand(s, Cmd.getAdvertisingName, [0x00]),
  dataRange: (s) => buildCommand(s, Cmd.getDataRange, [0x00]),
  alarmTime: (s) => buildCommand(s, Cmd.getAlarmTime, [REV1]),
  sendHistory: (s) => buildCommand(s, Cmd.sendHistoricalData, [0x00]),
  abortHistory: (s) => buildCommand(s, Cmd.abortHistorical, [0x00]),
  battery: (s) => buildCommand(s, Cmd.getBatteryLevel, []),
  getClock: (s) => buildCommand(s, Cmd.getClock, []),
  linkValid: (s) => buildCommand(s, Cmd.linkValid, [0x00]),
  realtimeHr: (s, on) => buildCommand(s, Cmd.toggleRealtimeHr, [on ? 0x01 : 0x00]),
  // Persistent raw-flood OFF switch on gen4 (only ever sent with "off").
  rawStreamOff: (s) => buildCommand(s, Cmd.sendR10R11Realtime, [0x00]),
};

export function parseFrame(raw) {
  if (raw.length < 8 || raw[0] !== SOF) return null;
  const declared = raw[1] | (raw[2] << 8);
  if (declared < 4) return null;
  const total = 4 + declared;
  if (raw.length < total) return null;
  const inner = raw.slice(4, 4 + declared - 4);
  const stored = u32(raw, 4 + declared - 4);
  return {
    inner,
    crc8Ok: crc8([raw[1], raw[2]]) === raw[3],
    crc32Ok: stored === crc32(inner),
    get valid() { return this.crc8Ok && this.crc32Ok; },
    get type() { return inner[0]; },
    get seq() { return inner[1]; },
    get opcode() { return inner[2]; },
  };
}

// Reassembles frames that are split across BLE notifications.
// One instance per notifying characteristic.
export class FrameReassembler {
  constructor() { this.buf = []; this.lost = 0; this.resyncs = 0; }
  reset() { this.buf = []; }
  _resync() {
    this.resyncs++;
    const next = this.buf.indexOf(SOF, 1);
    if (next < 0) { this.buf = []; return false; }
    this.buf.splice(0, next);
    return true;
  }
  feed(chunk) {
    const out = [];
    for (const b of chunk) this.buf.push(b);
    while (this.buf.length >= 8) {
      if (this.buf[0] !== SOF) { if (!this._resync()) break; continue; }
      const declared = this.buf[1] | (this.buf[2] << 8);
      const total = 4 + declared;
      if (declared < 4 || total > 4096 || crc8([this.buf[1], this.buf[2]]) !== this.buf[3]) {
        if (!this._resync()) break;
        continue;
      }
      if (this.buf.length < total) break; // wait for the rest
      const frame = parseFrame(Uint8Array.from(this.buf.slice(0, total)));
      if (frame && !frame.crc32Ok) {
        this.lost++;
        if (!this._resync()) break;
        continue;
      }
      if (frame) out.push(frame);
      this.buf.splice(0, total);
      let i = 0;
      while (i < this.buf.length && this.buf[i] === 0) i++;
      if (i) this.buf.splice(0, i);
    }
    if (this.buf.length > 8192) this.buf = [];
    return out;
  }
}

// ── METADATA (0x31) sync markers ───────────────────────────────────────────
const plausibleUnix = (t) => t > 1_500_000_000 && t < 2_200_000_000;

export function parseMetadata(inner) {
  if (inner.length < 3 || inner[0] !== PacketType.metadata) return null;
  const sub = inner[2];
  const m = { sub, name: ['?', 'HISTORY_START', 'HISTORY_END', 'HISTORY_COMPLETE'][sub] || `META_${sub}` };
  if (sub === SyncMeta.historyEnd && inner.length >= 13) {
    m.expectedPacketCount = u32(inner, 9);
    const clk = u32(inner, 3);
    if (plausibleUnix(clk)) m.strapClock = clk;
  }
  if (sub === SyncMeta.historyEnd && inner.length >= 21) {
    m.token = inner.slice(13, 21);
    m.batchId = u32(inner, 17);
  }
  return m;
}

// ── Historical / realtime 1 Hz record (R24 family) ─────────────────────────
const HR_OFFSET_BY_VERSION = { 7: 27, 9: 17, 12: 17, 18: 14, 24: 17 };
const MIN_RR = 200, MAX_RR = 2500;

function plausible(accel, hr) {
  if (hr < 25 || hr > 230 || accel.length !== 3) return false;
  const m = accel[0] ** 2 + accel[1] ** 2 + accel[2] ** 2;
  return m >= 0.25 && m <= 3.24;
}

function parseV24Layout(inner, version, hrOffset, validate, minLength) {
  if (inner.length < minLength) return null;
  const rrDeclared = validate ? 0 : inner[18];
  const rr = [];
  if (rrDeclared <= 4) {
    for (let i = 0; i < rrDeclared && 19 + 2 * i + 2 <= inner.length; i++) {
      const v = i16(inner, 19 + 2 * i);
      if (v >= MIN_RR && v <= MAX_RR) rr.push(v);
    }
  }
  const hr = inner[hrOffset];
  const accel = [f32(inner, 36), f32(inner, 40), f32(inner, 44)].map((x) => Math.round(x * 1e4) / 1e4);
  if (accel.some((x) => !Number.isFinite(x))) return null;
  if (validate && !plausible(accel, hr)) return null;
  const optical = !validate;
  return {
    v: version,
    ts: u32(inner, 7),
    sub: u16(inner, 11),
    counter: u32(inner, 3),
    hr,
    rr,
    ax: accel[0], ay: accel[1], az: accel[2],
    ppg: optical ? u16(inner, 29) : 0,
    red: optical ? u16(inner, 64) : 0,
    ir: optical ? u16(inner, 66) : 0,
    amb: optical ? u16(inner, 70) : 0,
  };
}

// Firmware-aware: full 89-byte layout first, then the 72-byte floor used by
// older firmware. Unknown versions go through the plausibility gate.
export function parseRecord(inner) {
  if (inner.length < 2) return null;
  if (inner[0] !== PacketType.historicalData && inner[0] !== PacketType.realtimeData) return null;
  const version = inner[1];
  if (version === 25) return null; // IMU-only record, no HR
  const trusted = version === 24 || version === 12;
  const hrOffset = HR_OFFSET_BY_VERSION[version] ?? 17;
  return (
    parseV24Layout(inner, version, hrOffset, !trusted, 89) ||
    parseV24Layout(inner, version, hrOffset, !trusted, 72)
  );
}
