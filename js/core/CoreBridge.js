/**
 * CoreBridge — única camada da UI que conhece o transporte nativo.
 *
 * Contrato de transporte (implementado pelo host C++/Rust em window.nativeCore):
 *   nativeCore.postMessage(json: string): void          UI → native
 *   nativeCore.onMessage(cb: (json: string) => void)    native → UI (registrado uma vez)
 *
 * Formato no fio (JSON, protocolo v1):
 *   command  UI → native : { v, kind:"command",  id, cmd, args }
 *   response native → UI : { v, kind:"response", id, ok, result? , error?: { code, message } }
 *   event    native → UI : { v, kind:"event",    seq, ts, type, data }
 *
 * `seq` é monotônico (u64 no core). A bridge descarta duplicatas (seq <= último)
 * e emite "bridge:gap" quando detecta perda, para a UI pedir um snapshot.
 */

import timeouts from '../../data/command-timeouts.json' with { type: 'json' };

export const PROTOCOL_VERSION = 1;

export function operationArgs(args, timeoutMs) {
  return { ...args, operationId: crypto.randomUUID(), deadlineMs: Date.now() + Math.min(timeoutMs, timeouts.bridgeMs) };
}

export class BridgeError extends Error {
  constructor(message, code = 'CORE_ERROR') {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export class CoreBridge {
  #core;
  #timeoutMs;
  #listeners = new Map();   // type -> Set<fn>
  #pending = new Map();     // id -> { resolve, reject, timer, cmd }
  #nextId = 1;
  #lastSeq = 0;
  #buffer = null;
  #status = 'disconnected';

  /**
   * @param {{ core?: object, timeoutMs?: number }} [opts]
   *   core: objeto de transporte; padrão window.nativeCore (resolvido em connect()).
   */
  constructor({ core = null, timeoutMs = timeouts.bridgeMs } = {}) {
    this.#core = core;
    this.#timeoutMs = timeoutMs;
  }

  get status() { return this.#status; }
  get lastSeq() { return this.#lastSeq; }

  /** Registra o listener no core e faz o handshake. Retorna { protocol, core, snapshot }. */
  async connect(applySnapshot) {
    const core = this.#core ?? globalThis.nativeCore;
    if (!core || typeof core.postMessage !== 'function' || typeof core.onMessage !== 'function') {
      this.#setStatus('down');
      throw new BridgeError('window.nativeCore ausente ou sem postMessage/onMessage', 'NO_CORE');
    }
    this.#core = core;
    this.#buffer = [];
    core.onMessage((raw) => this.#receive(raw));
    this.#setStatus('connecting');

    try {
      const hello = await this.invoke('session.hello', { protocol: PROTOCOL_VERSION });
      if (hello?.protocol !== PROTOCOL_VERSION) {
        throw new BridgeError(`Protocolo incompatível: core=${hello?.protocol} ui=${PROTOCOL_VERSION}`, 'PROTOCOL');
      }
      this.applySnapshot(hello.snapshot, applySnapshot);
      this.#setStatus('connected');
      return hello;
    } catch (err) {
      this.#buffer = [];
      this.#setStatus('down');
      throw err;
    }
  }

  /** RPC: envia um comando e resolve com `result` (ou rejeita com BridgeError). */
  invoke(cmd, args = {}) {
    if (!this.#core) return Promise.reject(new BridgeError('Bridge não conectada', 'NOT_CONNECTED'));
    const id = this.#nextId++;
    args = operationArgs(args, this.#timeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#cancel(args);
        reject(new BridgeError(`Bridge: sem resposta em ${this.#timeoutMs} ms para "${cmd}".`, 'TIMEOUT'));
      }, this.#timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, cmd, args, started: performance.now() });
      try {
        this.#core.postMessage(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'command', id, cmd, args }));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new BridgeError(err.message, 'TRANSPORT'));
      }
    });
  }

  /**
   * Assina eventos. `type` pode ser um tipo do core ("agent:status_update"),
   * "*" (todo evento do core) ou interno ("bridge:gap", "bridge:status").
   * Retorna a função de cancelamento.
   */
  on(type, fn) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(fn);
    return () => this.#listeners.get(type)?.delete(fn);
  }

  bufferEvents() { this.#buffer ??= []; }

  applySnapshot(snapshot, apply) {
    apply(snapshot);
    this.#lastSeq = snapshot.seq;
    const buffered = this.#buffer ?? [];
    this.#buffer = null;
    buffered.sort((a, b) => a.seq - b.seq);
    for (const event of buffered) this.#event(event);
  }

  #cancel({ operationId, deadlineMs }) {
    try {
      this.#core.postMessage(JSON.stringify({
        v: PROTOCOL_VERSION, kind: 'command', id: this.#nextId++, cmd: 'session.cancel',
        args: { operationId, deadlineMs },
      }));
    } catch {
      // O prazo também é validado no Core.
    }
  }

  // ---------------------------------------------------------------------------

  #emit(type, payload, wildcard = true) {
    const targets = wildcard ? [type, '*'] : [type];
    for (const key of targets) {
      const set = this.#listeners.get(key);
      if (!set) continue;
      for (const fn of set) {
        try { fn(payload); } catch (err) { console.error(`[CoreBridge] listener de "${type}" falhou`, err); }
      }
    }
  }

  #setStatus(status) {
    if (status === this.#status) return;
    this.#status = status;
    this.#emit('bridge:status', { status }, false);
  }

  #receive(raw) {
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      console.warn('[CoreBridge] JSON inválido do core:', raw);
      return;
    }
    if (msg?.kind === 'response') this.#resolve(msg);
    else if (msg?.kind === 'event') this.#event(msg);
    else console.warn('[CoreBridge] mensagem desconhecida:', msg);
  }

  #resolve(msg) {
    const p = this.#pending.get(msg.id);
    if (!p) return; // resposta tardia (já expirou)
    clearTimeout(p.timer);
    this.#pending.delete(msg.id);
    if (msg.error?.code === 'TRANSPORT') this.#cancel(p.args);
    if (msg.error?.code !== 'TRANSPORT') {
      this.#emit('bridge:rtt', { ms: performance.now() - p.started }, false);
    }
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new BridgeError(msg.error?.message ?? `Falha em "${p.cmd}"`, msg.error?.code));
  }

  #event(msg) {
    if (typeof msg.type !== 'string') return;
    if (this.#buffer) {
      this.#buffer.push(msg);
      return;
    }
    if (typeof msg.seq === 'number') {
      if (msg.seq <= this.#lastSeq) return; // duplicata ou já contida no snapshot
      if (msg.seq !== this.#lastSeq + 1) {
        this.#buffer = [msg];
        this.#emit('bridge:gap', { expected: this.#lastSeq + 1, received: msg.seq }, false);
        return;
      }
      this.#lastSeq = msg.seq;
    }
    this.#emit(msg.type, { type: msg.type, seq: msg.seq, ts: msg.ts ?? Date.now(), data: msg.data ?? {} });
  }
}

export function resyncOnGap(bridge, applySnapshot, log) {
  let resyncing = false;
  let pendingGap = null;
  async function resync() {
    if (resyncing) return;
    resyncing = true;
    try {
      while (pendingGap) {
        const gap = pendingGap;
        pendingGap = null;
        try {
          const snap = await bridge.invoke('state.snapshot');
          if (snap.seq < gap.expected) throw new Error('O snapshot ainda não cobre a sequência ausente.');
          bridge.applySnapshot(snap, applySnapshot);
          log('INFO', `Snapshot aplicado (seq ${snap.seq})`, 'bridge');
        } catch (err) {
          pendingGap ??= gap;
          throw err;
        }
      }
    } catch (err) {
      log('CRITICAL', `Falha na ressincronização: ${err.message}`, 'bridge');
      setTimeout(resync, 3000);
    } finally {
      resyncing = false;
    }
  }
  bridge.on('bridge:gap', gap => {
    log('WARN', `Gap de sequência (esperado ${gap.expected}, recebido ${gap.received}); ressincronizando`, 'bridge');
    pendingGap = gap;
    void resync();
  });
  return {
    get pending() { return resyncing || pendingGap !== null; },
    recover() {
      if (bridge.status !== 'connected' || resyncing || pendingGap) return;
      bridge.bufferEvents();
      pendingGap = { expected: bridge.lastSeq };
      void resync();
    },
  };
}
