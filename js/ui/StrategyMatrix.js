import { esc, norm } from '../util/format.js';

/** Catálogo de perfis (a fonte única: o DOM é gerado daqui). */
export const TARGET_PROFILES = [
  { id: 'high-density', label: 'Priorizar alvos de alta densidade' },
  { id: 'nearest-first', label: 'Alvo mais próximo primeiro' },
  { id: 'low-latency', label: 'Priorizar alvos de baixa latência' },
  { id: 'avoid-congestion', label: 'Evitar zonas congestionadas' },
  { id: 'high-value', label: 'Priorizar alvos de alto valor' },
  { id: 'stale', label: 'Revisitar alvos inativos' },
  { id: 'cluster', label: 'Agrupar alvos por cluster' },
  { id: 'deadline', label: 'Respeitar deadlines de tarefa' },
  { id: 'balanced', label: 'Balancear carga entre agentes' },
  { id: 'retry', label: 'Reprocessar falhas recentes' },
  { id: 'perimeter', label: 'Cobrir perímetro primeiro' },
  { id: 'energy', label: 'Preservar energia (rotas curtas)' },
];

export const MODULES = [
  { id: 'autoRepair', label: 'Auto-Repair', hint: 'Restaura integridade abaixo de 70%' },
  { id: 'optimizedPathfinding', label: 'Pathfinding Otimizado', hint: 'Rotas suavizadas, +35% velocidade' },
  { id: 'adaptiveThrottle', label: 'Throttle Adaptativo', hint: 'Reduz agressividade com energia < 25%' },
  { id: 'verboseTelemetry', label: 'Telemetria Detalhada', hint: 'Emite vitais no Event Stream' },
];

const FORMATTERS = {
  aggressiveness: (v) => `${v}%`,
  jitterMs: (v) => `${v} ms`,
};

const sameConfig = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Formulário controlado localmente: o operador edita um rascunho; "Aplicar"
 * envia strategy.apply. A configuração efetiva vem do evento strategy:applied
 * (fonte de verdade = core). O rascunho só é sobrescrito se não estiver sujo.
 */
export class StrategyMatrix {
  #form; #bridge; #log;
  #applied = null;
  #lastSlice = null;
  #el = {};

  constructor(form, bridge, log) {
    this.#form = form;
    this.#bridge = bridge;
    this.#log = log;
    const q = (s) => form.querySelector(s);
    this.#el = {
      list: q('#target-list'),
      search: q('#target-search'),
      count: q('#target-count'),
      dirty: q('#strategy-dirty'),
      rev: q('#strategy-rev'),
      apply: q('#strategy-apply'),
      revert: q('#strategy-revert'),
      modules: q('#module-list'),
    };
    this.#build();
    this.#bind();
    this.#syncOutputs();
  }

  #build() {
    // cada perfil é uma chave liga/desliga (checkbox com role="switch" por baixo)
    this.#el.list.innerHTML =
      TARGET_PROFILES.map(
        (p) => `<label class="switch target" data-label="${esc(norm(p.label))}">
          <input type="checkbox" role="switch" name="targets" value="${esc(p.id)}" />
          <span class="switch__track" aria-hidden="true"></span>
          <span class="switch__label">${esc(p.label)}</span></label>`
      ).join('') + '<div class="target-list__empty" hidden>Nenhum perfil corresponde ao filtro.</div>';

    this.#el.modules.innerHTML = MODULES.map(
      (m) => `<label class="switch">
        <input type="checkbox" role="switch" name="mod:${esc(m.id)}" />
        <span class="switch__track" aria-hidden="true"></span>
        <span class="switch__label">${esc(m.label)}<small>${esc(m.hint)}</small></span></label>`
    ).join('');
  }

  #bind() {
    const f = this.#form;
    f.addEventListener('input', (e) => {
      if (e.target === this.#el.search) return this.#filter();
      this.#syncOutputs();
      this.#syncDirty();
    });
    // Enter no campo de busca não deve submeter
    this.#el.search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

    f.querySelectorAll('[data-select]').forEach((b) =>
      b.addEventListener('click', () => {
        const all = b.dataset.select === 'all';
        this.#el.list.querySelectorAll('.target:not([hidden]) input').forEach((i) => { i.checked = all; });
        this.#syncOutputs();
        this.#syncDirty();
      })
    );

    this.#el.revert.addEventListener('click', () => {
      if (this.#applied) this.#write(this.#applied);
      this.#syncDirty();
    });

    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const config = this.read();
      const btn = this.#el.apply;
      btn.disabled = true;
      btn.classList.add('is-busy');
      btn.textContent = 'Aplicando…';
      try {
        await this.#bridge.invoke('strategy.apply', { config });
        // o estado efetivo chega via strategy:applied → update()
      } catch (err) {
        this.#log('CRITICAL', `strategy.apply rejeitado: ${err.message}`, 'strategy');
      } finally {
        btn.disabled = false;
        btn.classList.remove('is-busy');
        btn.textContent = 'Aplicar estratégia';
      }
    });
  }

  /** Lê o formulário como objeto de configuração (formato enviado ao core). */
  read() {
    const f = this.#form;
    return {
      targets: [...f.querySelectorAll('input[name="targets"]:checked')].map((i) => i.value),
      aggressiveness: Number(f.elements.aggressiveness.value),
      jitterMs: Number(f.elements.jitterMs.value),
      modules: Object.fromEntries(MODULES.map((m) => [m.id, f.elements[`mod:${m.id}`].checked])),
    };
  }

  #write(cfg) {
    const f = this.#form;
    const set = new Set(cfg.targets);
    f.querySelectorAll('input[name="targets"]').forEach((i) => { i.checked = set.has(i.value); });
    f.elements.aggressiveness.value = cfg.aggressiveness;
    f.elements.jitterMs.value = cfg.jitterMs;
    for (const m of MODULES) f.elements[`mod:${m.id}`].checked = !!cfg.modules?.[m.id];
    this.#syncOutputs();
  }

  #syncOutputs() {
    const f = this.#form;
    for (const input of f.querySelectorAll('input[type="range"]')) {
      const pct = ((input.value - input.min) / (input.max - input.min)) * 100;
      input.style.setProperty('--fill', `${pct}%`);
      f.querySelector(`output[data-for="${input.name}"]`).textContent = FORMATTERS[input.name](Number(input.value));
    }
    const checked = f.querySelectorAll('input[name="targets"]:checked').length;
    this.#el.count.textContent = `${checked}/${TARGET_PROFILES.length}`;
  }

  #filter() {
    const q = norm(this.#el.search.value.trim());
    let visible = 0;
    this.#el.list.querySelectorAll('.target').forEach((row) => {
      const match = !q || row.dataset.label.includes(q);
      row.hidden = !match;
      if (match) visible++;
    });
    this.#el.list.querySelector('.target-list__empty').hidden = visible > 0;
  }

  #syncDirty() {
    const dirty = !!this.#applied && !sameConfig(this.read(), this.#applied);
    this.#el.dirty.hidden = !dirty;
    this.#form.classList.toggle('is-dirty', dirty);
    this.#el.revert.disabled = !dirty;
    return dirty;
  }

  update(state) {
    const slice = state.strategy;
    if (slice === this.#lastSlice) return;
    this.#lastSlice = slice;
    if (!slice.applied) return;

    const wasDirty = this.#applied && !sameConfig(this.read(), this.#applied);
    this.#applied = slice.applied;
    if (!wasDirty) this.#write(slice.applied);
    this.#el.rev.textContent = `rev. ${slice.revision}`;
    this.#syncDirty();
  }
}
