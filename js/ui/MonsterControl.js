import { esc, norm } from '../util/format.js';
import { SKILL_TARGETS, validMonsterStrategy } from '../core/monsterStrategy.js';

/** Ações possíveis por monstro (valor no protocolo → rótulo/ajuda na tela). */
export const MONSTER_ACTIONS = [
  { id: 'attack', label: 'Atacar', icon: '⚔︎', hint: 'Ataque básico' },
  { id: 'skill', label: 'Habilidade', icon: '✦', hint: 'Usa a habilidade configurada' },
  { id: 'ignore', label: 'Ignorar', icon: '⊘', hint: 'Não interage' },
  { id: 'avoid', label: 'Evitar', hint: 'Mantém distância e se afasta' },
  { id: 'retaliate', label: 'Revidar', hint: 'Só ataca se for atacado' },
];
const MOCK_ACTIONS = [
  { id: 'strategy', label: 'Estratégia', icon: '☷', hint: 'Seleciona uma sequência de ações' },
  { id: 'teleport', label: 'Teleportar', hint: 'Teleporta ao encontrar o monstro' },
];
const ENGAGES = new Set(['attack', 'skill', 'retaliate', 'strategy']);

const defaultRule = (mob) => ({
  action: 'attack',
  priority: 3,
  skill: null,
  loot: Object.fromEntries(mob.drops.map((d) => [d.itemId, true])),
});

const fmtChance = (c) => (c < 1 ? `${c.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%` : `${Math.round(c * 10) / 10}%`.replace('.', ','));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Controle de Monstros: mapa → monstros → ação/prioridade/habilidade + drops a pegar.
 *
 * Dados (mapas, monstros, drops) vêm do core por RPC e ficam em cache por mapa.
 * Regras seguem o mesmo padrão da Matriz de Estratégia:
 *   - rascunho local por mapa (#drafts);
 *   - "Aplicar regras do mapa" → monsters.apply { map, rules };
 *   - estado efetivo chega por "monsters:applied" (store.monsterRules).
 *
 * rules = { [mobId]: { action, priority, skill, loot: { [itemId]: bool }, sell?: { [itemId]: bool } } }
 */
export class MonsterControl {
  #bridge; #log;
  #strategies;
  #readOnly;
  #saveLabel;
  #el = {};
  #maps = [];
  #monsters = new Map();   // mapId -> monsters[] (cache de world.mapMonsters)
  #drafts = new Map();     // mapId -> rules (rascunho)
  #applied = {};           // espelho de state.monsterRules
  #lastSlice = null;
  #mapId = null;
  #mobId = null;
  #favorites = new Set();
  #favoritesOnly = false;

  constructor(root, bridge, log, strategies = null, readOnly = false, saveLabel = 'Aplicar regras do mapa') {
    this.#bridge = bridge;
    this.#log = log;
    this.#strategies = strategies;
    this.#readOnly = readOnly;
    this.#saveLabel = saveLabel;
    const q = (s) => root.querySelector(s);
    this.#el = {
      mapSearch: q('#map-search'),
      mapList: q('#map-list'),
      mobSearch: q('#mob-search'),
      mobCount: q('#mob-count'),
      table: q('#mob-table'),
      detail: q('#mob-detail'),
      dirty: q('#mon-dirty'),
      dirtyMap: q('#mon-dirty-map'),
      rev: q('#mon-rev'),
      apply: q('#mon-apply'),
      revert: q('#mon-revert'),
    };
    this.#el.table.tabIndex = 0;
    this.#el.table.setAttribute('role', 'region');
    this.#el.table.setAttribute('aria-label', 'Monstros do mapa');
    try {
      const saved = JSON.parse(localStorage.getItem('sapd.favorite-maps'));
      if (Array.isArray(saved)) this.#favorites = new Set(saved.filter(id => typeof id === 'string'));
    } catch {
      // A lista pode ser usada durante a sessão mesmo sem armazenamento.
    }
    this.#el.favorites = document.createElement('button');
    this.#el.favorites.type = 'button';
    this.#el.favorites.className = 'btn map-favorites-filter';
    this.#el.favorites.textContent = '★ Favoritos';
    this.#el.favorites.setAttribute('aria-pressed', 'false');
    this.#el.mapSearch.after(this.#el.favorites);
    this.#bind();
    this.#el.apply.textContent = this.#saveLabel;
    this.#syncFooter();
  }

  /** Chamado após o handshake: carrega a lista de mapas. */
  async init() {
    try {
      this.#maps = await this.#bridge.invoke('world.listMaps');
      this.#renderMaps();
      this.#el.mapSearch.placeholder = `Buscar entre ${this.#maps.length} mapas…`;
      // Origem do catálogo de monstros, quando informada pelo Core.
      const src = await this.#bridge.invoke('world.source').catch(() => null);
      if (src) {
        this.#el.mapSearch.title = `Catálogo de monstros: ${src.repo}${src.commit ? ` @ ${src.commit} (${src.date})` : ''}`;
      }
    } catch (err) {
      this.#log('CRITICAL', `Falha ao carregar mapas: ${err.message}`, 'monstros');
    }
  }

  /** Recebe o estado global; reage só a mudanças em monsterRules. */
  update(state) {
    const slice = state.monsterRules;
    if (slice === this.#lastSlice) return;
    this.#lastSlice = slice;
    for (const [mapId, entry] of Object.entries(slice)) {
      const prev = this.#applied[mapId];
      if (prev === entry) continue;
      const draft = this.#drafts.get(mapId);
      const wasDirty = draft && prev && !same(draft, prev.rules);
      this.#applied[mapId] = entry;
      // rascunho só é substituído se o operador não tinha mudanças pendentes nele
      if (draft && !wasDirty) this.#drafts.set(mapId, this.#withDefaults(mapId, structuredClone(entry.rules)));
    }
    this.#renderMaps();
    if (this.#mapId) { this.#renderTable(); this.#renderDetail(); }
    this.#syncFooter();
  }

  // ---------------------------------------------------------------- eventos

  #bind() {
    const el = this.#el;

    el.mapSearch.addEventListener('input', () => this.#renderMaps());
    el.favorites.addEventListener('click', () => {
      this.#favoritesOnly = !this.#favoritesOnly;
      el.favorites.setAttribute('aria-pressed', String(this.#favoritesOnly));
      this.#renderMaps();
    });
    el.mapList.addEventListener('click', (e) => {
      const star = e.target.closest('[data-favorite-map]');
      if (star) {
        const id = star.dataset.favoriteMap;
        if (this.#favorites.has(id)) this.#favorites.delete(id);
        else this.#favorites.add(id);
        try {
          localStorage.setItem('sapd.favorite-maps', JSON.stringify([...this.#favorites]));
        } catch {
          this.#log('WARN', 'Favoritos disponíveis apenas nesta sessão.', 'monstros');
        }
        this.#renderMaps();
        const updatedStar = [...el.mapList.querySelectorAll('[data-favorite-map]')]
          .find(button => button.dataset.favoriteMap === id);
        (updatedStar ?? el.favorites).focus();
        return;
      }
      const btn = e.target.closest('[data-map]');
      if (btn) this.selectMap(btn.dataset.map);
    });

    el.mobSearch.addEventListener('input', () => this.#filterMobs());

    // tabela: seleção, ação e prioridade (delegação: um listener para todas as linhas)
    el.table.addEventListener('click', (e) => {
      const row = e.target.closest('.mob');
      if (row && !e.target.closest('.mob-actions, .prio')) this.#selectMob(Number(row.dataset.mob));
    });
    el.table.addEventListener('change', (e) => {
      if (this.#readOnly) return;
      const row = e.target.closest('.mob');
      if (!row) return;
      const rule = this.#rule(Number(row.dataset.mob));
      if (e.target.matches('input[type="radio"]')) {
        rule.action = e.target.value;
        if (rule.action === 'skill' && !rule.skill) rule.skill = { name: '', level: 1 };
        this.#selectMob(Number(row.dataset.mob)); // mostra detalhes (ex.: campo de habilidade)
      } else if (e.target.matches('[data-prio]')) {
        rule.priority = Number(e.target.value);
      }
      this.#refreshRow(row);
      this.#changed();
    });

    // detalhe: habilidade e drops
    el.detail.addEventListener('input', (e) => {
      if (!e.target.matches('[data-skill-name]')) return;
      const rule = this.#rule(this.#mobId);
      rule.skill = { ...(rule.skill ?? { level: 1 }), name: e.target.value.trim() };
      e.target.classList.toggle('is-invalid', !rule.skill.name);
      this.#changed();
    });
    el.detail.addEventListener('change', (e) => {
      const rule = this.#rule(this.#mobId);
      if (e.target.matches('[data-skill-level]')) {
        rule.skill = { ...(rule.skill ?? { name: '' }), level: Number(e.target.value) };
      } else if (e.target.matches('[data-strategy]')) {
        const selected = this.#strategies.items.find(({ name }) => name === e.target.value)
          ?? (rule.strategy?.name === e.target.value ? rule.strategy : null);
        rule.strategy = selected ? structuredClone(selected) : null;
        this.#renderDetail();
        el.detail.querySelector('[data-strategy]').focus();
      } else if (e.target.matches('[data-item]')) {
        rule.loot[e.target.dataset.item] = e.target.checked;
        this.#refreshRow(el.table.querySelector(`.mob[data-mob="${this.#mobId}"]`));
      } else if (e.target.matches('[data-sell-item]')) {
        const item = e.target.dataset.sellItem;
        if (e.target.checked) (rule.sell ??= {})[item] = true;
        else if (rule.sell) {
          delete rule.sell[item];
          if (!Object.keys(rule.sell).length) delete rule.sell;
        }
      }
      this.#changed();
    });
    el.detail.addEventListener('click', (e) => {
      if (e.target.closest('[data-create-strategy], [data-edit-strategy]')) {
        const rule = this.#rule(this.#mobId);
        const editing = e.target.closest('[data-edit-strategy]') ? rule.strategy : null;
        this.#strategies.open((strategy) => {
          rule.strategy = structuredClone(strategy);
          this.#renderDetail();
          el.detail.querySelector('[data-strategy]')?.focus();
          this.#changed();
        }, editing);
        return;
      }
      const btn = e.target.closest('[data-loot]');
      if (!btn) return;
      const rule = this.#rule(this.#mobId);
      const on = btn.dataset.loot === 'all';
      for (const k of Object.keys(rule.loot)) rule.loot[k] = on;
      this.#renderDetail();
      this.#refreshRow(el.table.querySelector(`.mob[data-mob="${this.#mobId}"]`));
      this.#changed();
    });

    el.revert.addEventListener('click', () => {
      if (!this.#mapId) return;
      this.#drafts.set(this.#mapId, this.#baseRules(this.#mapId));
      this.#renderTable();
      this.#renderDetail();
      this.#changed();
    });

    el.apply.addEventListener('click', () => this.#apply());
  }

  // ---------------------------------------------------------------- ações

  async selectMap(mapId) {
    if (mapId === this.#mapId) return;
    this.#mapId = mapId;
    this.#el.table.scrollTop = 0;
    this.#mobId = null;
    this.#renderMaps();
    this.#el.table.innerHTML = '<p class="empty-hint">Carregando monstros…</p>';
    this.#el.detail.innerHTML = '<p class="empty-hint">Selecione um monstro para ver detalhes e drops.</p>';

    try {
      if (!this.#monsters.has(mapId)) {
        const res = await this.#bridge.invoke('world.mapMonsters', { map: mapId });
        this.#monsters.set(mapId, res.monsters);
      }
    } catch (err) {
      this.#el.table.innerHTML = `<p class="empty-hint">Falha ao carregar: ${esc(err.message)}</p>`;
      return;
    }
    if (this.#mapId !== mapId) return; // usuário trocou de mapa durante o carregamento
    if (!this.#drafts.has(mapId)) this.#drafts.set(mapId, this.#baseRules(mapId));
    this.#renderTable();
    const first = this.#monsters.get(mapId)[0];
    if (first) this.#selectMob(first.id);
    this.#syncFooter();
  }

  #selectMob(mobId) {
    this.#mobId = mobId;
    for (const r of this.#el.table.querySelectorAll('.mob')) r.classList.toggle('is-selected', Number(r.dataset.mob) === mobId);
    this.#renderDetail();
  }

  async #apply() {
    const map = this.#mapId;
    if (!map) return;
    const rules = this.#drafts.get(map);
    const missing = Object.entries(rules).find(([, r]) =>
      (r.action === 'skill' && !r.skill?.name) || (r.action === 'strategy' && !validMonsterStrategy(r.strategy)));
    if (missing) {
      this.#selectMob(Number(missing[0]));
      const isStrategy = missing[1].action === 'strategy';
      this.#log('WARN', isStrategy ? 'Selecione ou crie uma estratégia antes de aplicar'
        : 'Informe o nome da habilidade antes de aplicar', 'monstros');
      this.#el.detail.querySelector(isStrategy ? '[data-strategy]' : '[data-skill-name]')?.focus();
      return;
    }
    const btn = this.#el.apply;
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.textContent = 'Salvando…';
    try {
      await this.#bridge.invoke('monsters.apply', { map, rules: structuredClone(rules) });
    } catch (err) {
      this.#log('CRITICAL', `monsters.apply rejeitado: ${err.message}`, 'monstros');
    } finally {
      btn.classList.remove('is-busy');
      btn.textContent = this.#saveLabel;
      this.#syncFooter();
    }
  }

  // ---------------------------------------------------------------- dados

  #rule(mobId) { return this.#drafts.get(this.#mapId)[mobId]; }

  /** Regras efetivas do mapa (ou padrão), completadas para todos os monstros do mapa. */
  #baseRules(mapId) {
    const applied = this.#applied[mapId]?.rules;
    return this.#withDefaults(mapId, applied ? structuredClone(applied) : {});
  }

  #withDefaults(mapId, rules) {
    for (const mob of this.#monsters.get(mapId) ?? []) {
      const r = (rules[mob.id] ??= defaultRule(mob));
      for (const d of mob.drops) if (!(d.itemId in r.loot)) r.loot[d.itemId] = true;
    }
    return rules;
  }

  #isDirty(mapId) {
    const draft = this.#drafts.get(mapId);
    if (!draft) return false;
    return !same(draft, this.#baseRules(mapId));
  }

  #changed() {
    this.#renderMaps();
    this.#syncFooter();
  }

  // ---------------------------------------------------------------- render

  #renderMaps() {
    const q = norm(this.#el.mapSearch.value.trim());
    const items = this.#maps.filter(m => (!this.#favoritesOnly || this.#favorites.has(m.id))
      && (!q || norm(`${m.name} ${m.id}`).includes(q)));
    this.#el.mapList.innerHTML = items.length
      ? items.map((m) => {
          const cls = ['map-item', this.#isDirty(m.id) && 'is-dirty', this.#applied[m.id] && 'is-applied'].filter(Boolean).join(' ');
          const favorite = this.#favorites.has(m.id);
          return `<li class="map-list__row"><button type="button" class="${cls}" data-map="${esc(m.id)}" aria-current="${m.id === this.#mapId}">
            <span class="map-item__name">${esc(m.name)}</span>
          <span class="map-item__meta">${m.name !== m.id ? `${esc(m.id)} · ` : ''}${m.monsterCount} ${m.monsterCount === 1 ? 'monstro' : 'monstros'}</span></button>
          <button type="button" class="btn map-favorite" data-favorite-map="${esc(m.id)}"
            aria-label="Favoritar ${esc(m.name)}" aria-pressed="${favorite}">${favorite ? '★' : '☆'}</button></li>`;
        }).join('')
      : `<li class="empty-hint">${this.#favoritesOnly ? 'Nenhum favorito corresponde à busca.' : 'Nenhum mapa encontrado.'}</li>`;
  }

  #renderTable() {
    const mobs = this.#monsters.get(this.#mapId) ?? [];
    const rules = this.#drafts.get(this.#mapId);
    const actions = this.#strategies ? [...MONSTER_ACTIONS, ...MOCK_ACTIONS] : MONSTER_ACTIONS;
    this.#el.table.innerHTML = mobs.map((m) => {
      const r = rules[m.id];
      const actionLabel = `Ação para ${esc(m.name)}`;
      const available = actions.filter((a) => a.id !== 'avoid' && a.id !== 'retaliate' && a.id !== 'teleport'
        && (!this.#strategies || a.id !== 'skill' || r.action === 'skill'));
      const actionControl = `<div class="mob-actions" role="radiogroup" aria-label="${actionLabel}">${available.map((a) => `<label title="${esc(a.hint)}">
          <input type="radio" name="act-${m.id}" value="${a.id}" ${r.action === a.id ? 'checked' : ''} ${this.#readOnly ? 'disabled' : ''} />
          <span class="mob-actions__tile"><span class="mob-actions__icon" aria-hidden="true">${a.icon}</span>${esc(a.label)}</span></label>`).join('')}</div>`;
      const prio = [1, 2, 3, 4, 5].map((p) => `<option value="${p}" ${r.priority === p ? 'selected' : ''}>${p}</option>`).join('');
      return `<div class="mob${m.id === this.#mobId ? ' is-selected' : ''}" data-mob="${m.id}" data-action="${r.action}" data-label="${esc(norm(m.name))}">
        <button type="button" class="mob__name"><strong>${esc(m.name)}</strong>
          <span>ID ${m.id} · Nv ${m.level} · ×${m.count}${m.boss ? ' · <b class="boss">★ chefe</b>' : ''}</span></button>
        ${actionControl}
        <label class="prio" title="1 = mais alta">Prioridade
          <select data-prio aria-label="Prioridade de ${esc(m.name)}" ${!this.#readOnly && ENGAGES.has(r.action) ? '' : 'disabled'}>${prio}</select></label>
        <span class="mob__loot mono" title="Itens marcados para pegar">${this.#lootLabel(m, r)}</span>
      </div>`;
    }).join('') || '<p class="empty-hint">Nenhum monstro registrado no catálogo para este mapa.</p>';
    this.#filterMobs();
  }

  /** Atualiza só os indicadores de uma linha (sem re-render, mantém o foco). */
  #refreshRow(row) {
    if (!row) return;
    const mob = this.#monsters.get(this.#mapId).find((m) => m.id === Number(row.dataset.mob));
    const r = this.#rule(mob.id);
    row.dataset.action = r.action;
    row.querySelector('[data-prio]').disabled = !ENGAGES.has(r.action);
    row.querySelector('.mob__loot').textContent = this.#lootLabel(mob, r);
  }

  #lootLabel(mob, r) {
    const on = mob.drops.filter((d) => r.loot[d.itemId]).length;
    return `pega ${on}/${mob.drops.length}`;
  }

  #filterMobs() {
    const q = norm(this.#el.mobSearch.value.trim());
    let visible = 0;
    const rows = this.#el.table.querySelectorAll('.mob');
    rows.forEach((row) => {
      const match = !q || row.dataset.label.includes(q);
      row.hidden = !match;
      if (match) visible++;
    });
    this.#el.mobCount.textContent = rows.length ? `${visible}/${rows.length}` : '';
  }

  #renderDetail() {
    const mob = this.#mobId != null && this.#monsters.get(this.#mapId)?.find((m) => m.id === this.#mobId);
    if (!mob) {
      this.#el.detail.innerHTML = '<p class="empty-hint">Selecione um monstro para ver detalhes e drops.</p>';
      return;
    }
    const r = this.#rule(mob.id);
    const action = [...MONSTER_ACTIONS, ...MOCK_ACTIONS].find((a) => a.id === r.action);
    const strategy = r.action === 'strategy' && this.#strategies ? this.#renderStrategy(r.strategy) : '';
    const skill = r.action === 'skill'
      ? `<div class="mob-skill">
          <label>Habilidade
            <input type="text" class="input${r.skill?.name ? '' : ' is-invalid'}" data-skill-name
              value="${esc(r.skill?.name ?? '')}" placeholder="Nome da habilidade" maxlength="60" /></label>
          <label>Nível
            <select data-skill-level>${Array.from({ length: 10 }, (_, i) => i + 1)
              .map((l) => `<option value="${l}" ${r.skill?.level === l ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        </div>`
      : '';
    const drops = mob.drops.map((d) => `<li class="drop-rule"><label class="switch">
        <input type="checkbox" role="switch" data-item="${d.itemId}" aria-label="Pegar ${esc(d.name)}" ${r.loot[d.itemId] ? 'checked' : ''} ${this.#readOnly ? 'disabled' : ''} />
        <span class="switch__track" aria-hidden="true"></span>
        <span class="switch__label"><span>${esc(d.name)}</span>
          <span class="chance${d.chance < 1 ? ' is-rare' : ''}"${d.rolls ? ` title="Chance combinada de ${d.rolls} sorteios"` : ''}>${fmtChance(d.chance)}${d.rolls ? ` (${d.rolls}×)` : ''}</span></span></label>
        <label class="drop-rule__sell">
          <input type="checkbox" data-sell-item="${d.itemId}" aria-label="Vender ${esc(d.name)} no NPC" ${r.sell?.[d.itemId] ? 'checked' : ''} ${this.#readOnly ? 'disabled' : ''} />
          <span>Vender no NPC</span>
        </label></li>`).join('');

    this.#el.detail.innerHTML = `
      <div class="mob-head">
        <strong>${esc(mob.name)}${mob.boss ? ' <b class="boss">★ chefe</b>' : ''}</strong>
        <span>ID ${mob.id} · Nv ${mob.level} · HP ${mob.hp.toLocaleString('pt-BR')} · ×${mob.count} no mapa</span>
        <span>${esc(mob.element)} · ${esc(mob.race)} · ${esc(mob.size)}</span>
        <span>Ação: ${esc(action?.label ?? r.action)}${ENGAGES.has(r.action) ? ` · prioridade ${r.priority}` : ''}</span>
      </div>
      ${skill}
      ${strategy}
      <div class="drops-head">
        <h3>Drops · pegar?</h3>
        <button type="button" class="link-btn" data-loot="all" ${this.#readOnly ? 'disabled' : ''}>Pegar todos</button>
        <button type="button" class="link-btn" data-loot="none" ${this.#readOnly ? 'disabled' : ''}>Nenhum</button>
      </div>
      <ul class="drops">${drops}</ul>`;
  }

  #renderStrategy(strategy) {
    const items = this.#strategies.items;
    const choices = strategy && !items.some(({ name }) => name === strategy.name)
      ? [...items, strategy] : items;
    const steps = validMonsterStrategy(strategy) ? strategy.steps.map((step) => `<li>${step.repeat}×
      ${step.type === 'attack' ? 'Ataque normal'
        : step.slot == null ? `${esc(step.skill)} (nível ${step.level})` : `F${step.slot + 1} · ${SKILL_TARGETS[step.target ?? 'none']}`}</li>`).join('') : '';
    return `<div class="mob-strategy">
      <label>Estratégia salva
        <select data-strategy>
          <option value="">Selecione uma estratégia</option>
          ${choices.map(({ name }) => `<option value="${esc(name)}"${name === strategy?.name ? ' selected' : ''}>${esc(name)}</option>`).join('')}
        </select>
      </label>
      <button class="btn" type="button" data-create-strategy>Definir estratégia</button>
      ${steps ? '<button class="btn" type="button" data-edit-strategy>Editar estratégia</button>' : ''}
      ${steps ? `<ol>${steps}</ol>` : ''}
    </div>`;
  }

  #syncFooter() {
    const map = this.#mapId;
    const dirty = !!map && this.#isDirty(map);
    this.#el.dirty.hidden = !dirty;
    this.#el.dirtyMap.textContent = map ?? '';
    this.#el.apply.disabled = !map || this.#readOnly;
    this.#el.revert.disabled = !dirty;
    this.#el.apply.closest('.panel').classList.toggle('is-dirty', dirty);
    const rev = map && this.#applied[map]?.revision;
    this.#el.rev.textContent = map ? `${map} · ${rev ? `rev. ${rev}` : 'sem regras salvas'}` : '—';
  }
}
