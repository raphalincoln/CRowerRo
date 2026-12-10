import { fmtTime, SEV_LABEL, STATE_LABEL } from '../util/format.js';

const SEVERITIES = ['INFO', 'WARN', 'CRITICAL'];
const MAX_ROWS = 800;          // limite de nós no DOM (ring buffer visual)
const ANIMATE_MAX_BATCH = 40;  // lotes maiores (resync, aba em background) entram sem animação

/** Projeta eventos do core em linhas de log. Retorna null para eventos não-logáveis. */
function toLine(e) {
  const d = e.data;
  switch (e.type) {
    case 'log:entry':
      return { ts: e.ts, sev: SEVERITIES.includes(d.severity) ? d.severity : 'INFO', src: d.source ?? 'core', msg: d.message ?? '' };
    case 'system:state':
      return {
        ts: e.ts,
        sev: d.state === 'ERROR' ? 'CRITICAL' : d.state === 'PAUSED' ? 'WARN' : 'INFO',
        src: 'system',
        msg: `Estado → ${STATE_LABEL[d.state] ?? d.state}${d.reason ? ` · ${d.reason}` : ''}`,
      };
    case 'agent:action_completed':
      return d.success
        ? { ts: e.ts, sev: 'INFO', src: `agente.${d.agentId}`, msg: `${d.action} ${d.targetId} concluído · ${d.durationMs} ms` }
        : { ts: e.ts, sev: 'WARN', src: `agente.${d.agentId}`, msg: `${d.action} ${d.targetId} falhou · ${d.reason ?? 'sem motivo'}` };
    case 'strategy:applied':
      return { ts: e.ts, sev: 'INFO', src: 'estratégia', msg: `Estratégia aplicada · rev. ${d.revision}` };
    case 'monsters:applied':
      return { ts: e.ts, sev: 'INFO', src: 'monstros', msg: `Regras de ${d.map} aplicadas · ${Object.keys(d.rules ?? {}).length} monstros · rev. ${d.revision}` };
    default:
      return null;
  }
}

/**
 * Event Stream.
 * - Inserção em lote por frame (DocumentFragment): 1 reflow por frame, não por evento.
 * - Filtro por severidade via classe no container (CSS), sem re-render.
 * - "Follow": acompanha o fim; desliga sozinho quando o operador rola para cima.
 */
export class EventConsole {
  #list; #scroller; #chips; #followBtn;
  #counts = { INFO: 0, WARN: 0, CRITICAL: 0 };
  #follow = true;

  constructor(panel) {
    this.#list = panel.querySelector('#log-list');
    this.#scroller = panel.querySelector('#console');
    this.#followBtn = panel.querySelector('#log-follow');
    this.#chips = Object.fromEntries(SEVERITIES.map((s) => [s, panel.querySelector(`[data-sev="${s}"]`)]));

    for (const [sev, chip] of Object.entries(this.#chips)) {
      chip.addEventListener('click', () => {
        const on = chip.getAttribute('aria-pressed') !== 'true';
        chip.setAttribute('aria-pressed', String(on));
        this.#scroller.classList.toggle(`hide-${sev}`, !on);
        if (this.#follow) this.#scrollToEnd();
      });
    }

    const filters = [...panel.querySelectorAll('[data-event-filter]')];
    for (const filter of filters) {
      filter.addEventListener('click', () => {
        this.#scroller.dataset.filter = filter.dataset.eventFilter;
        for (const button of filters) button.setAttribute('aria-pressed', String(button === filter));
        if (this.#follow) this.#scrollToEnd();
      });
    }

    this.#followBtn.addEventListener('click', () => this.#setFollow(!this.#follow));
    panel.querySelector('#log-clear').addEventListener('click', () => {
      this.#list.replaceChildren();
      for (const s of SEVERITIES) this.#counts[s] = 0;
      this.#renderCounts();
    });

    this.#scroller.addEventListener('scroll', () => {
      const atEnd = this.#scroller.scrollHeight - this.#scroller.scrollTop - this.#scroller.clientHeight < 24;
      if (atEnd !== this.#follow) this.#setFollow(atEnd);
    }, { passive: true });

    // remove a classe de entrada: senão a animação reinicia quando um filtro re-exibe a linha
    this.#list.addEventListener('animationend', (e) => e.target.classList.remove('row--enter'));
  }

  /** Recebe o lote de eventos do frame. */
  ingest(events) {
    const lines = [];
    for (const e of events) {
      const l = toLine(e);
      if (l) lines.push(l);
    }
    if (lines.length) this.#append(lines);
  }

  /** Linha gerada pela própria UI (erros de comando, bridge etc.). */
  log(sev, msg, src = 'ui') {
    this.#append([{ ts: Date.now(), sev, src, msg }]);
  }

  #append(lines) {
    if (lines.length > MAX_ROWS) lines = lines.slice(-MAX_ROWS);
    const animate = lines.length <= ANIMATE_MAX_BATCH;
    const frag = document.createDocumentFragment();
    for (const l of lines) {
      const li = document.createElement('li');
      li.className = `row row--${l.sev}${animate ? ' row--enter' : ''}`;
      if (['combate', 'derrota'].includes(l.src) || l.src.startsWith('agente.')) li.dataset.category = 'combat';
      if (['drop', 'coleta'].includes(l.src)) li.dataset.category = 'loot';
      const time = document.createElement('time');
      time.textContent = fmtTime(l.ts);
      const sev = document.createElement('span');
      sev.className = 'sev';
      sev.textContent = SEV_LABEL[l.sev];
      const src = document.createElement('span');
      src.className = 'src';
      src.textContent = l.src;
      const msg = document.createElement('span');
      msg.className = 'msg';
      msg.textContent = l.msg;                 // textContent: payload do core nunca vira HTML
      li.append(time, sev, src, msg);
      frag.append(li);
      this.#counts[l.sev]++;
    }
    this.#list.append(frag);
    let excess = this.#list.childElementCount - MAX_ROWS;
    while (excess-- > 0) this.#list.firstElementChild.remove();
    this.#renderCounts();
    if (this.#follow) this.#scrollToEnd();
  }

  #renderCounts() {
    for (const s of SEVERITIES) this.#chips[s].querySelector('b').textContent = this.#counts[s];
  }

  #setFollow(on) {
    this.#follow = on;
    this.#followBtn.textContent = on ? 'Seguir' : 'Ver novos eventos';
    this.#followBtn.setAttribute('aria-pressed', String(on));
    if (on) this.#scrollToEnd();
  }

  #scrollToEnd() { this.#scroller.scrollTop = this.#scroller.scrollHeight; }
}
