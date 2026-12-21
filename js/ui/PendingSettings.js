import { SKILL_TARGETS } from '../core/monsterStrategy.js';

const toggled = value => value ? 'Ativado' : 'Desativado';
const keyName = value => 'F' + (value + 1);
const percent = value => value + '%';
const seconds = value => value + (value === 1 ? ' segundo' : ' segundos');
const actions = { attack: 'Atacar', ignore: 'Ignorar', strategy: 'Estratégia', skill: 'Habilidade' };
const describeSteps = steps => steps.map(step =>
  (step.type === 'attack' ? 'Ataque normal' : keyName(step.slot) + ' · ' + SKILL_TARGETS[step.target ?? 'none']) + ' ×' + step.repeat
).join(' → ');

const groups = [
  ['death-recovery', 'Ao morrer', [
    ['automatic', 'Ação', value => value ? 'Voltar e retomar' : 'Parar a caça', false],
    ['minHp', 'HP mínimo', percent, 80],
  ]],
  ['cura', 'Cura por atalho', [
    ['enabled', 'Cura automática', toggled], ['threshold', 'Limite de HP', percent], ['slot', 'Atalho', keyName],
  ]],
  ['atalho-caca', 'Atalho sem monstros', [
    ['enabled', 'Usar atalho', toggled], ['slot', 'Atalho', keyName],
    ['delaySeconds', 'Tempo de espera', seconds, 3], ['confirm', 'Confirmar com Enter', toggled],
  ]],
  ['recovery', 'Reconexão', [
    ['automatic', 'Reconectar automaticamente', toggled], ['resume_hunt', 'Retomar caça', toggled],
  ]],
  ['auto-sale', 'Auto Vendas', [
    ['enabled', 'Venda automática', toggled], ['threshold', 'Limite de peso', percent], ['slot', 'Atalho da Asa de Borboleta', keyName],
  ]],
];

function changedIds(current, saved) {
  return new Set([...Object.keys(current), ...Object.keys(saved)]);
}

export function pendingRows(changes, monsters = {}) {
  const rows = [];
  function compare(label, current, saved, format = String) {
    if (current === saved) return;
    rows.push([label, current == null ? '—' : format(current), saved == null ? '—' : format(saved)]);
  }
  for (const [name, group, fields] of groups) {
    const change = changes[name];
    if (!change) continue;
    for (const [field, label, format, fallback] of fields) {
      compare(group + ' · ' + label, change.current?.[field] ?? fallback, change.saved?.[field] ?? fallback, format);
    }
  }
  const destination = changes['destino-caca'];
  if (destination) compare('Destino da caça', destination.current ?? 'Mapa atual', destination.saved ?? 'Mapa atual');

  const periodic = changes['periodic-shortcuts'];
  if (periodic) {
    const current = new Map(periodic.current.map((rule, index) => [rule.id, [rule, index]]));
    const saved = new Map(periodic.saved.map((rule, index) => [rule.id, [rule, index]]));
    for (const id of new Set([...current.keys(), ...saved.keys()])) {
      const [before, oldIndex] = current.get(id) ?? [];
      const [after, newIndex] = saved.get(id) ?? [];
      const label = 'Atalhos periódicos · Atalho ' + ((newIndex ?? oldIndex) + 1);
      if (!before || !after) {
        const describe = rule => rule && [keyName(rule.slot), SKILL_TARGETS[rule.target ?? 'none'], rule.intervalMs + ' ms', toggled(rule.enabled)].join(' · ');
        compare(label, describe(before), describe(after));
      } else {
        compare(label + ' · Tecla', before.slot, after.slot, keyName);
        compare(label + ' · Alvo', before.target ?? 'none', after.target ?? 'none', target => SKILL_TARGETS[target]);
        compare(label + ' · Intervalo', before.intervalMs, after.intervalMs, value => value + ' ms');
        compare(label + ' · Estado', before.enabled, after.enabled, toggled);
      }
    }
  }

  const strategies = changes.strategies;
  if (strategies) {
    const byName = rules => Object.fromEntries(rules.map(rule => [rule.name, describeSteps(rule.steps)]));
    const current = byName(strategies.current);
    const saved = byName(strategies.saved);
    for (const name of changedIds(current, saved)) {
      compare('Estratégia · ' + name,
        Object.hasOwn(current, name) ? current[name] : undefined,
        Object.hasOwn(saved, name) ? saved[name] : undefined);
    }
  }

  const mapRules = changes['map-rules'];
  if (mapRules) {
    for (const map of changedIds(mapRules.current, mapRules.saved)) {
      const current = mapRules.current[map]?.rules ?? {};
      const saved = mapRules.saved[map]?.rules ?? {};
      for (const id of changedIds(current, saved)) {
        const before = current[id] ?? {};
        const after = saved[id] ?? {};
        const monster = monsters[id];
        const label = map + ' · ' + (monster?.name ?? 'Monstro #' + id);
        compare(label + ' · Ação', before.action ?? 'attack', after.action ?? 'attack', value => actions[value] ?? value);
        compare(label + ' · Prioridade', before.priority ?? 3, after.priority ?? 3);
        const strategy = rule => rule.action === 'strategy' && rule.strategy
          ? rule.strategy.name + ' · ' + describeSteps(rule.strategy.steps) : undefined;
        compare(label + ' · Estratégia', strategy(before), strategy(after));
        for (const [field, title, fallback] of [['loot', 'Coletar', true], ['sell', 'Vender no NPC', false]]) {
          const oldItems = before[field] ?? {};
          const newItems = after[field] ?? {};
          for (const item of changedIds(oldItems, newItems)) {
            const name = monster?.drops?.find(drop => String(drop.itemId) === item)?.name ?? 'Item #' + item;
            compare(label + ' · ' + title + ' · ' + name, oldItems[item] ?? fallback, newItems[item] ?? fallback,
              value => value ? 'Sim' : 'Não');
          }
        }
      }
    }
  }
  return rows;
}

export function mountPendingSettings(button, dialog, load) {
  const status = dialog.querySelector('[role="status"]');
  const table = dialog.querySelector('table');
  let catalog;
  let requestId = 0;
  button.addEventListener('click', async () => {
    const id = ++requestId;
    status.textContent = 'Carregando mudanças…';
    table.hidden = true;
    dialog.showModal();
    try {
      const changes = await load();
      if (changes['map-rules'] && !catalog) {
        try {
          const response = await fetch(new URL('../../data/world.json', import.meta.url));
          if (response.ok) catalog = (await response.json()).monsters;
        } catch {
          // Codes still identify the affected rules if the catalog cannot load.
        }
      }
      if (id !== requestId || !dialog.open) return;
      const rows = pendingRows(changes, catalog);
      const fragment = document.createDocumentFragment();
      for (const [label, current, saved] of rows) {
        const row = document.createElement('tr');
        const heading = document.createElement('th');
        heading.scope = 'row';
        heading.textContent = label;
        row.append(heading);
        for (const value of [current, saved]) row.insertCell().textContent = value;
        fragment.append(row);
      }
      table.tBodies[0].replaceChildren(fragment);
      table.hidden = !rows.length;
      status.textContent = rows.length ? '' : 'Nenhum valor diferente para comparar.';
    } catch (error) {
      if (id === requestId && dialog.open) status.textContent = error.message;
    }
  });
}
