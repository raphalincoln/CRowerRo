/**
 * Barra de comandos + badge de estado.
 *
 * Fluxo otimista: no clique, um evento local "ui:command_pending" entra na
 * fila do frame → o badge e o painel reagem no frame seguinte (< 16 ms),
 * antes da resposta do core. A confirmação real chega por "system:state";
 * em erro, "ui:command_failed" reverte o pendente.
 */
const ENABLED = {
  IDLE:    { 'sequence.start': true,  'sequence.pause': false, 'sequence.stop': false, 'system.reset': true },
  RUNNING: { 'sequence.start': false, 'sequence.pause': true,  'sequence.stop': true,  'system.reset': true },
  PAUSED:  { 'sequence.start': true,  'sequence.pause': false, 'sequence.stop': true,  'system.reset': true },
  ERROR:   { 'sequence.start': false, 'sequence.pause': false, 'sequence.stop': false, 'system.reset': true },
};

import { STATE_LABEL } from '../util/format.js';

const PENDING_SHORT = {
  'sequence.start': '→ INICIAR', 'sequence.pause': '→ PAUSAR', 'sequence.stop': '→ PARAR', 'system.reset': '→ REINICIAR',
};

export class Controls {
  #buttons; #badge; #label; #pending; #start;
  #bridge; #enqueue; #log;
  #last = null;
  #connected = false;
  #planSequence;

  constructor({ bar, badge, bridge, enqueue, log, planSequence }) {
    this.#buttons = [...bar.querySelectorAll('[data-cmd]')];
    this.#start = bar.querySelector('[data-cmd="sequence.start"]');
    this.#badge = badge;
    this.#label = badge.querySelector('#sys-state-label');
    this.#pending = badge.querySelector('#sys-state-pending');
    this.#bridge = bridge;
    this.#enqueue = enqueue;
    this.#log = log;
    this.#planSequence = planSequence;

    for (const btn of this.#buttons) btn.addEventListener('click', () => this.#run(btn));
    this.#buttons.forEach((b) => { b.disabled = true; });
  }

  setConnected(on) {
    this.#connected = on;
    this.#last = null; // força re-render dos botões
  }

  async #run(btn) {
    const cmd = btn.dataset.cmd;
    if (cmd === 'sequence.start' && this.#planSequence) {
      this.#planSequence();
      return;
    }
    // reinicia a animação de "press" mesmo em cliques seguidos
    btn.classList.remove('is-pressed');
    void btn.offsetWidth;
    btn.classList.add('is-pressed');
    btn.addEventListener('animationend', () => btn.classList.remove('is-pressed'), { once: true });

    this.#enqueue({ type: 'ui:command_pending', ts: Date.now(), data: { cmd } });
    try {
      await this.#bridge.invoke(cmd);
      this.#enqueue({ type: 'ui:command_settled', ts: Date.now(), data: { cmd } });
    } catch (err) {
      this.#enqueue({ type: 'ui:command_failed', ts: Date.now(), data: { cmd } });
      this.#log('CRITICAL', `${cmd} rejeitado [${err.code}]: ${err.message}`, 'command');
    }
  }

  update(state) {
    const sys = state.system;
    if (sys === this.#last) return;
    this.#last = sys;

    document.body.dataset.state = sys.state;
    this.#label.textContent = STATE_LABEL[sys.state] ?? sys.state;
    this.#pending.textContent = sys.pending ? PENDING_SHORT[sys.pending] ?? '…' : '';
    this.#badge.classList.toggle('is-pending', !!sys.pending);

    const rules = ENABLED[sys.state];
    for (const b of this.#buttons) {
      const unsupported = this.#planSequence && b !== this.#start;
      b.disabled = !this.#connected || !!sys.pending || !rules[b.dataset.cmd] || !!unsupported;
    }
    this.#start.textContent = sys.state === 'PAUSED' ? '▶ Retomar' : '▶ Iniciar Sequência';
  }
}
