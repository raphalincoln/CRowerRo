import { Sparkline } from './Sparkline.js';
import { fmtDuration, healthColor, clamp, STATE_LABEL } from '../util/format.js';

const RING_LEN = 2 * Math.PI * 50; // r=50 no SVG

const PENDING_LABEL = {
  'sequence.start': 'iniciando…',
  'sequence.pause': 'pausando…',
  'sequence.stop': 'parando…',
  'system.reset': 'reiniciando…',
};

/** Card "hero": health composto, barras vitais e sparkline. */
export class StatusPanel {
  #el = {};
  #last = {};
  #spark;

  constructor(root) {
    const q = (s) => root.querySelector(s);
    this.#el = {
      id: q('#agent-id'),
      arc: q('#health-arc'),
      health: q('.health'),
      healthValue: q('#health-value'),
      state: q('#meta-state'),
      uptime: q('#meta-uptime'),
      actions: q('#meta-actions'),
      reason: q('#meta-reason'),
      sparkValue: q('#spark-value'),
      metrics: Object.fromEntries(
        [...root.querySelectorAll('[data-metric]')].map((m) => [
          m.dataset.metric,
          { bar: m.querySelector('.bar i'), value: m.querySelector('.metric__value') },
        ])
      ),
    };
    this.#el.arc.style.strokeDasharray = RING_LEN;
    this.#spark = new Sparkline(q('#sparkline'));
  }

  update(state) {
    const { agent, system, actions, stats } = state;
    const last = this.#last;

    if (agent !== last.agent) this.#renderAgent(agent);

    if (system !== last.system) {
      const label = STATE_LABEL[system.state] ?? system.state;
      this.#el.state.textContent = system.pending ? `${label} → ${PENDING_LABEL[system.pending] ?? '…'}` : label;
      this.#el.reason.textContent = system.reason ?? '—';
      this.#el.reason.title = system.reason ?? '';
    }

    if (actions !== last.actions) {
      this.#spark.render(actions);
      const ok = actions.filter((a) => a.ok).length;
      const pct = actions.length ? Math.round((ok / actions.length) * 100) : null;
      this.#el.sparkValue.textContent = pct == null ? '—' : `${pct}% · ${ok}/${actions.length}`;
      this.#el.sparkValue.style.color = pct == null ? '' : healthColor(pct);
    }

    if (stats !== last.stats) this.#el.actions.textContent = `${stats.ok}/${stats.total}`;

    this.#last = { agent, system, actions, stats };
  }

  #renderAgent(a) {
    const tpPct = clamp((a.throughput / (a.throughputMax || 1000)) * 100, 0, 100);
    this.#setMetric('integrity', a.integrity, `${a.integrity.toFixed(1)}%`);
    this.#setMetric('energy', a.energy, `${a.energy.toFixed(1)}%`);
    this.#setMetric('throughput', tpPct, `${Math.round(a.throughput)} ops/s`);

    // health = média ponderada; integridade domina
    const health = Math.round(a.integrity * 0.5 + a.energy * 0.3 + tpPct * 0.2);
    const color = healthColor(health);
    this.#el.health.style.setProperty('--health-color', color);
    this.#el.arc.style.strokeDashoffset = RING_LEN * (1 - health / 100);
    this.#el.healthValue.textContent = health;
    this.#el.id.textContent = a.id;
    this.#el.uptime.textContent = fmtDuration(a.uptimeMs);
  }

  #setMetric(key, pct, label) {
    const m = this.#el.metrics[key];
    m.bar.style.setProperty('--v', (clamp(pct, 0, 100) / 100).toFixed(4));
    m.bar.style.setProperty('--c', healthColor(pct));
    m.value.textContent = label;
  }
}
