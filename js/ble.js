// Polso — Web Bluetooth session with a WHOOP 4.0 strap.
// Connection and history-drain sequence follow OpenStrap edge (AGPL-3.0).

import {
  GATT, PacketType, Cmd, SyncMeta, FrameReassembler, parseMetadata, parseRecord,
  buildHistoryAck, cmd, cmdSetClock, u16, u32, i16, hex,
} from './protocol.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const MIN_TS = 1_700_000_000;

export const bluetoothAvailable = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

export class Strap extends EventTarget {
  constructor({ store, log }) {
    super();
    this.store = store;               // async (samples[]) => number added
    this.log = log || (() => {});
    this.device = null;
    this.chars = {};
    this.asm = { cmdFrom: new FrameReassembler(), events: new FrameReassembler(), data: new FrameReassembler() };
    this.liveSeq = 0xa0;
    this.syncSeq = 5;
    this.writeChain = Promise.resolve();
    this.pending = new Map();         // opcode -> [resolve]
    this.info = { battery: null, charging: null, wrist: null, serial: null, clockDrift: null, range: null };
    this.offload = null;              // active drain state
    this.liveOn = false;
    this.timers = [];
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  get connected() { return !!this.device?.gatt?.connected; }

  nextLive() { const s = this.liveSeq; this.liveSeq = this.liveSeq >= 0xff ? 0xa0 : this.liveSeq + 1; return s; }
  nextSync() { const s = this.syncSeq; this.syncSeq = this.syncSeq >= 0xff ? 5 : this.syncSeq + 1; return s; }

  // ── Connection ──────────────────────────────────────────────────────────
  // Reconnect to a strap this browser was already allowed to use, without the
  // device chooser. Returns false when the browser cannot do that.
  async knownDevice() {
    if (!bluetoothAvailable() || typeof navigator.bluetooth.getDevices !== 'function') return null;
    try {
      const list = await navigator.bluetooth.getDevices();
      return list.find((d) => (d.name || '').toUpperCase().startsWith('WHOOP')) || list[0] || null;
    } catch { return null; }
  }

  async connect(known = null) {
    if (!bluetoothAvailable()) throw new Error('Questo browser non supporta il Bluetooth. Su iPhone usa Bluefy.');
    if (this.connected) return;
    this.userClosed = false;
    const device = known || await navigator.bluetooth.requestDevice({
      filters: [{ services: [GATT.service] }, { namePrefix: 'WHOOP' }],
      optionalServices: [GATT.service],
    });
    if (device !== this.device) {
      this.device = device;
      this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected());
    }
    this.log(`Dispositivo: ${this.device.name || '(senza nome)'}`);
    this.emit('status', { state: 'connecting' });

    const server = await withTimeout(this.device.gatt.connect(), 20000, 'Connessione scaduta');
    const svc = await server.getPrimaryService(GATT.service);
    this.chars.cmdTo = await svc.getCharacteristic(GATT.cmdTo);
    for (const [role, uuid] of [['cmdFrom', GATT.cmdFrom], ['events', GATT.events], ['data', GATT.data]]) {
      const c = await svc.getCharacteristic(uuid);
      c.addEventListener('characteristicvaluechanged', (e) => this.onNotify(role, e.target.value));
      await withTimeout(c.startNotifications(), 15000, `Iscrizione ${role} scaduta`);
      this.chars[role] = c;
    }
    for (const a of Object.values(this.asm)) a.reset();
    this.liveSeq = 0xa0;
    this.syncSeq = 5;
    this.log('Notifiche attive');

    await this.syncClock();
    await this.sendInit();
    this.armTimers();
    this.emit('status', { state: 'connected' });
    this.requestBattery();
  }

  async disconnect() {
    this.userClosed = true;
    this.clearTimers();
    try { if (this.liveOn) await this.setLive(false); } catch {}
    try { this.device?.gatt?.disconnect(); } catch {}
  }

  onDisconnected() {
    this.clearTimers();
    this.liveOn = false;
    this.liveWanted = false;
    clearTimeout(this.liveWd);
    if (this.offload && !this.offload.finished) this.finishOffload('Bracciale scollegato durante lo scarico');
    this.log('Scollegato');
    this.emit('status', { state: 'disconnected' });
  }

  armTimers() {
    this.clearTimers();
    // LINK_VALID heartbeat every 10 s, skipped during an offload.
    this.timers.push(setInterval(() => { if (this.connected && !this.offload) this.write(cmd.linkValid(this.nextLive())).catch(() => {}); }, 10000));
    // Battery every 5 min.
    this.timers.push(setInterval(() => this.requestBattery(), 300000));
    // Live HR re-arm if silent for 60 s.
    this.timers.push(setInterval(() => {
      if (this.liveOn && Date.now() - (this.lastLiveAt || 0) > 60000) this.write(cmd.realtimeHr(this.nextLive(), true)).catch(() => {});
    }, 30000));
  }

  clearTimers() { this.timers.forEach(clearInterval); this.timers = []; }

  // Serialized write-with-response.
  write(frame) {
    const p = this.writeChain.then(async () => {
      if (!this.chars.cmdTo) throw new Error('Non collegato');
      const c = this.chars.cmdTo;
      if (c.writeValueWithResponse) await withTimeout(c.writeValueWithResponse(frame), 8000, 'Scrittura scaduta');
      else await withTimeout(c.writeValue(frame), 8000, 'Scrittura scaduta');
    });
    this.writeChain = p.catch(() => {});
    return p;
  }

  // Send a command and wait for its COMMAND_RESPONSE (matched by opcode).
  request(frame, opcode, timeout = 3000) {
    return new Promise((resolve) => {
      const list = this.pending.get(opcode) || [];
      const entry = (inner) => { clearTimeout(t); resolve(inner); };
      const t = setTimeout(() => {
        const l = this.pending.get(opcode) || [];
        this.pending.set(opcode, l.filter((x) => x !== entry));
        resolve(null);
      }, timeout);
      list.push(entry);
      this.pending.set(opcode, list);
      this.write(frame).catch(() => { clearTimeout(t); resolve(null); });
    });
  }

  // ── Clock ───────────────────────────────────────────────────────────────
  async readClock() {
    const r = await this.request(cmd.getClock(this.nextLive()), Cmd.getClock, 3000);
    if (!r || r.length < 9) return null;
    const v = u32(r, 5);
    return v > 1_500_000_000 && v < 2_200_000_000 ? v : null;
  }

  async syncClock() {
    const strap = await this.readClock();
    const phone = nowS();
    this.log(`Orologio bracciale: ${strap ? new Date(strap * 1000).toLocaleString() : 'non leggibile'}`);
    // Never overwrite a correct strap with a wrong phone clock.
    if (strap && strap >= MIN_TS && strap > phone + 86400) {
      this.log('ATTENZIONE: l\'orologio del telefono sembra indietro di oltre un giorno. Orologio del bracciale non modificato.');
      this.phoneClockSuspect = true;
      return;
    }
    this.phoneClockSuspect = false;
    await this.write(cmdSetClock(this.nextLive()));
    await sleep(150);
    const back = await this.readClock();
    if (back) {
      this.info.clockDrift = nowS() - back;
      this.log(`Orologio impostato (scarto ${this.info.clockDrift}s)`);
    } else this.log('Orologio impostato, verifica non riuscita');
  }

  // ── INIT (5 packets, seq 0..4, 120 ms apart). The 5th starts the drain. ─
  async sendInit() {
    const pk = [cmd.hello(0), cmd.advName(1), cmd.dataRange(2), cmd.alarmTime(3)];
    for (const f of pk) { await this.write(f); await sleep(120); }
    if (!this.phoneClockSuspect) {
      this.startOffload({ initial: true });
      this.lastSendHistoryAt = Date.now();
      await this.write(cmd.sendHistory(4));
      await sleep(120);
    }
  }

  async requestBattery() {
    if (!this.connected) return;
    const r = await this.request(cmd.battery(this.nextLive()), Cmd.getBatteryLevel, 3000);
    if (r && r.length >= 7) {
      const pct = Math.round(u16(r, 5)) / 10;
      if (pct >= 0 && pct <= 100) { this.info.battery = pct; this.emit('info', this.info); }
    }
  }

  async requestDataRange() {
    const r = await this.request(cmd.dataRange(this.nextLive()), Cmd.getDataRange, 3000);
    this.parseDataRange(r);
    return this.info.range;
  }

  parseDataRange(r) {
    if (!r || r.length < 66) return;
    const oldest = u32(r, 3 + 35), newest = u32(r, 3 + 59);
    if (newest > MIN_TS) {
      const first = !this.info.range;
      this.info.range = { oldest, newest };
      if (first) this.log(`Dati sul bracciale: dal ${new Date(oldest * 1000).toLocaleString()} al ${new Date(newest * 1000).toLocaleString()}`);
      this.emit('info', this.info);
    }
  }

  // ── History drain ───────────────────────────────────────────────────────
  // Public: download everything the strap still holds.
  async syncHistory() {
    if (!this.connected) throw new Error('Non collegato');
    if (this.offload && !this.offload.finished) return this.offload.promise;
    await this.requestDataRange();
    await sleep(120);
    await this.syncClock();
    this.startOffload({ initial: false });
    this.lastSendHistoryAt = Date.now();
    await this.write(cmd.sendHistory(this.nextLive()));
    return this.offload.promise;
  }

  startOffload({ initial }) {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    this.offload = {
      initial, promise, resolve, finished: false, answered: false,
      burst: [], saved: 0, received: 0, valid: 0, rejected: 0, versions: {}, sampleHex: null,
      firstTs: null, batches: 0, lastTs: null,
      idleRetries: 0, firstRetries: 0, rounds: 0, lastFrameAt: Date.now(),
    };
    this.emit('sync', { phase: 'start' });
    this.armFirstAnswerWatchdog();
  }

  armFirstAnswerWatchdog() {
    clearTimeout(this.firstWd);
    this.firstWd = setTimeout(async () => {
      const o = this.offload;
      if (!o || o.finished || o.answered) return;
      if (o.firstRetries >= 1) return this.finishOffload('Il bracciale non risponde alla richiesta dei dati');
      o.firstRetries++;
      this.log('Nessuna risposta in 10s: annullo e riprovo');
      await this.write(cmd.abortHistory(this.nextLive())).catch(() => {});
      await sleep(3000);
      await this.resend();
      this.armFirstAnswerWatchdog();
    }, 10000);
  }

  armIdleWatchdog() {
    clearTimeout(this.idleWd);
    this.idleWd = setTimeout(async () => {
      const o = this.offload;
      if (!o || o.finished) return;
      o.burst = [];
      if (o.idleRetries >= 3) return this.finishOffload('Scarico bloccato: riprova più tardi');
      o.idleRetries++;
      this.log('Scarico fermo da 60s: annullo il blocco corrente e riprovo');
      await this.write(cmd.abortHistory(this.nextLive())).catch(() => {});
      await sleep(3000);
      await this.resend();
      this.armIdleWatchdog();
    }, 60000);
  }

  async resend() {
    const wait = 5000 - (Date.now() - (this.lastSendHistoryAt || 0));
    if (wait > 0) await sleep(wait);
    this.lastSendHistoryAt = Date.now();
    await this.write(cmd.sendHistory(this.nextLive())).catch(() => {});
  }

  plausibleTs(ts) {
    if (ts < MIN_TS || ts > nowS() + 86400) return false;
    const r = this.info.range;
    if (r && (ts < r.oldest - 7 * 86400 || ts > r.newest + 7 * 86400)) return false;
    return true;
  }

  async onHistoryFrame(f) {
    const o = this.offload;
    if (!o || o.finished) return; // markers we did not ask for (another client): ignore
    o.answered = true;
    o.lastFrameAt = Date.now();
    this.armIdleWatchdog();

    if (f.type === PacketType.historicalData) {
      o.received++;
      const v = f.inner[1];
      o.versions[v] = (o.versions[v] || 0) + 1;
      const r = parseRecord(f.inner);
      if (r && this.plausibleTs(r.ts)) {
        o.valid++;
        o.burst.push({ ts: r.ts, hr: r.hr, rr: r.rr, ax: r.ax, ay: r.ay, az: r.az, red: r.red, ir: r.ir, amb: r.amb });
        if (o.firstTs == null || r.ts < o.firstTs) o.firstTs = r.ts;
        o.lastTs = r.ts;
      } else {
        o.rejected++;
        if (!o.sampleHex && v !== 25) o.sampleHex = `v${v} len${f.inner.length} ${hex(f.inner.slice(0, 48))}`;
      }
      if (o.received === 1) this.log('Il bracciale ha iniziato a inviare i dati');
      return;
    }
    const m = parseMetadata(f.inner);
    if (!m) return;
    if (m.sub === SyncMeta.historyStart) {
      o.burst = [];
      return;
    }
    if (m.sub === SyncMeta.historyEnd) {
      // Commit first, then ACK with the token so the strap can free that batch.
      const burst = o.burst; o.burst = [];
      try {
        o.saved += await this.store(burst);
      } catch (e) {
        this.log(`Errore salvataggio: ${e.message}. Il blocco non viene confermato.`);
        return this.finishOffload('Errore di salvataggio');
      }
      o.batches++;
      if (!m.token) { this.log('HISTORY_END senza token: nessuna conferma'); return; }
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        try { await this.write(buildHistoryAck(this.nextSync(), m.token)); ok = true; }
        catch { await sleep(500 * (i + 1)); }
      }
      if (!ok) return this.finishOffload('Conferma al bracciale non riuscita');
      this.emitProgress();
      return;
    }
    if (m.sub === SyncMeta.historyComplete) {
      const burst = o.burst; o.burst = [];
      if (burst.length) o.saved += await this.store(burst);
      this.emitProgress();
      // Continue if the strap still holds newer data than what we stored.
      const range = await this.requestDataRange();
      if (range && o.lastTs && range.newest > o.lastTs + 120 && o.rounds < 20) {
        o.rounds++;
        this.log('Altri dati disponibili: continuo');
        await this.resend();
        return;
      }
      this.finishOffload(null);
    }
  }

  emitProgress() {
    const o = this.offload;
    const r = this.info.range;
    let pct = null;
    if (r && o.lastTs && r.newest > r.oldest) pct = Math.max(0, Math.min(100, ((o.lastTs - r.oldest) / (r.newest - r.oldest)) * 100));
    this.emit('sync', { phase: 'progress', saved: o.saved, batches: o.batches, lastTs: o.lastTs, pct });
  }

  finishOffload(error) {
    const o = this.offload;
    if (!o || o.finished) return;
    o.finished = true;
    clearTimeout(this.firstWd);
    clearTimeout(this.idleWd);
    if (o.answered && o.received > 0 && o.saved === 0 && !error) {
      this.log('Ricevuti dati ma nessun record valido: possibile orologio del bracciale perso. Riprovo a impostarlo alla prossima connessione.');
    }
    const vers = Object.entries(o.versions).map(([k, n]) => `v${k}:${n}`).join(' ') || 'nessuno';
    this.log(`Record ricevuti ${o.received}, validi ${o.valid}, scartati ${o.rejected}, blocchi ${o.batches} (versioni ${vers})`);
    if (o.firstTs) this.log(`Periodo scaricato: ${new Date(o.firstTs * 1000).toLocaleString()} → ${new Date(o.lastTs * 1000).toLocaleString()}`);
    if (o.sampleHex) this.log(`Esempio record scartato: ${o.sampleHex}`);
    this.log(error ? `Scarico interrotto: ${error}` : `Scarico completato: ${o.saved} secondi nuovi salvati`);
    if (this.liveWanted && this.connected) setTimeout(() => this.setLive(true).catch(() => {}), 300);
    this.emit('sync', { phase: 'done', error, saved: o.saved, lastTs: o.lastTs, firstTs: o.firstTs,
      received: o.received, valid: o.valid, rejected: o.rejected, batches: o.batches, versions: o.versions });
    o.resolve({ error, saved: o.saved });
    this.offload = null;
  }

  // ── Live heart rate ─────────────────────────────────────────────────────
  // Returns 'on' | 'off' | 'queued' (an offload is running: live starts when it ends).
  async setLive(on) {
    clearTimeout(this.liveWd);
    if (on && this.offload) {
      this.liveWanted = true;
      this.log('Battito live: partirà alla fine dello scarico dati');
      this.emit('live', { state: 'queued' });
      return 'queued';
    }
    this.liveWanted = false;
    await this.write(cmd.realtimeHr(this.nextLive(), on));
    if (!on) { await sleep(60); this.liveOn = false; this.emit('live', { state: 'off' }); return 'off'; }
    this.liveOn = true;
    this.liveStartedAt = Date.now();
    this.liveCount = 0;
    this.log('Battito live richiesto al bracciale');
    this.emit('live', { state: 'waiting' });
    this.liveWd = setTimeout(async () => {
      if (!this.liveOn || this.liveCount) return;
      this.log('Battito live: nessun pacchetto in 10 s, ripeto la richiesta');
      this.emit('live', { state: 'silent' });
      await this.write(cmd.realtimeHr(this.nextLive(), true)).catch(() => {});
    }, 10000);
    return 'on';
  }

  // ── Incoming notifications ──────────────────────────────────────────────
  onNotify(role, dataView) {
    const chunk = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
    const frames = this.asm[role].feed(chunk);
    for (const f of frames) {
      try { this.handleFrame(role, f); } catch (e) { this.log(`Errore pacchetto: ${e.message}`); }
    }
  }

  handleFrame(role, f) {
    const t = f.type;
    if ((t === PacketType.historicalData || t === PacketType.metadata) && role === 'data') {
      // Serialize in arrival order.
      this.dataQueue = (this.dataQueue || Promise.resolve()).then(() => this.onHistoryFrame(f)).catch((e) => this.log(`Errore scarico: ${e.message}`));
      return;
    }
    if (t === PacketType.commandResponse) {
      const op = f.inner[2];
      const list = this.pending.get(op);
      if (list?.length) { const cb = list.shift(); cb(f.inner); }
      if (op === Cmd.getHelloHarvard) this.parseHello(f.inner);
      if (op === Cmd.getDataRange) this.parseDataRange(f.inner);
      return;
    }
    if (t === PacketType.realtimeData) {
      const inner = f.inner;
      if (inner.length < 10) return;
      const hr = inner[8];
      const n = inner[9];
      const rr = [];
      if (n <= 4) for (let i = 0; i < n; i++) { const v = i16(inner, 10 + 2 * i); if (v >= 200 && v <= 2500) rr.push(v); }
      this.lastLiveAt = Date.now();
      this.liveCount = (this.liveCount || 0) + 1;
      const wearing = inner.length > 18 ? inner[18] !== 0 : hr > 0;
      if (this.liveCount === 1) this.log(`Battito live: primo pacchetto (battito ${hr}, ${wearing ? 'al polso' : 'non al polso'})`);
      this.emit('live', { state: 'data', ts: u32(inner, 2), hr, rr, wearing });
      return;
    }
    if (t === PacketType.event) {
      this.parseEvent(f.inner);
      return;
    }
  }

  parseEvent(inner) {
    if (inner.length < 12) return;
    const id = u16(inner, 2);
    if (id === 3 && inner.length >= 22) {
      const pct = u32(inner, 13) / 10;
      if (pct >= 0 && pct <= 100) this.info.battery = Math.round(pct * 10) / 10;
      this.info.charging = inner[21] === 1;
    } else if (id === 7) this.info.charging = true;
    else if (id === 8) this.info.charging = false;
    else if (id === 9) this.info.wrist = true;
    else if (id === 10) this.info.wrist = false;
    else if (id === 13) this.log('Evento: orologio del bracciale perso');
    else return;
    this.emit('info', this.info);
  }

  parseHello(inner) {
    if (inner.length < 20 || inner[4] !== 1) return;
    let s = '';
    for (let i = 19; i < inner.length && inner[i] !== 0; i++) {
      const c = inner[i];
      if (c < 0x30 || c > 0x7a) { s = ''; break; }
      s += String.fromCharCode(c);
    }
    if (/^[A-Za-z0-9]{6,13}$/.test(s)) this.info.serial = s;
    if (inner[5] === 0x04 && inner.length >= 10) {
      const pct = u32(inner, 6) / 10;
      if (pct >= 0 && pct <= 100) this.info.battery = pct;
    }
    this.emit('info', this.info);
  }
}

function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}

export { hex };
