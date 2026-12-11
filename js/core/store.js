/**
 * Estado da UI derivado exclusivamente de eventos (event sourcing).
 *
 *   state' = reduce(state, event)
 *
 * - Eventos do core: "system:state", "agent:status_update", "character:status", "agent:action_completed",
 *   "world:nodes", "strategy:applied" (+ "log:entry", que o reducer ignora: é só stream).
 * - "snapshot": reconcilia o estado do handshake ou da ressincronização após gap.
 * - "ui:*": eventos locais (comando otimista pendente / falhou / concluído).
 *
 * Atualizações são imutáveis por fatia: componentes comparam por referência
 * (state.agent !== last.agent) e só tocam no DOM quando a fatia mudou.
 */

export const MAX_ACTIONS = 60;
export const STATES = ['IDLE', 'RUNNING', 'PAUSED', 'ERROR'];

export function createInitialState() {
  return {
    system: { state: 'IDLE', reason: null, since: Date.now(), pending: null },
    agent: { id: '—', integrity: 0, energy: 0, throughput: 0, throughputMax: 1000, uptimeMs: 0 },
    character: null, // preenchido por "character:status"
    actions: [],
    stats: { total: 0, ok: 0 },
    world: { nodes: [], ts: 0 },
    strategy: { applied: null, revision: 0 },
    monsterRules: {}, // { [mapId]: { rules, revision } }
  };
}

// Eventos e snapshots contêm valores JSON. Reutilizar os ramos iguais permite
// aos componentes comparar referências mesmo após desserializar outro snapshot.
function shareJson(previous, next) {
  if (Object.is(previous, next)) return previous;
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object'
      || Array.isArray(previous) !== Array.isArray(next)) return next;
  if (Array.isArray(next)) {
    const items = next.map((value, index) => shareJson(previous[index], value));
    return items.length === previous.length && items.every((value, index) => Object.is(value, previous[index]))
      ? previous : items;
  }
  const entries = Object.entries(next).map(([key, value]) => [key, shareJson(previous[key], value)]);
  return entries.length === Object.keys(previous).length
    && entries.every(([key, value]) => Object.hasOwn(previous, key) && Object.is(value, previous[key]))
    ? previous : Object.fromEntries(entries);
}

function updateSlice(state, key, next) {
  const shared = shareJson(state[key], next);
  return Object.is(state[key], shared) ? state : { ...state, [key]: shared };
}

function hydrate(previous, snap) {
  const base = createInitialState();
  return shareJson(previous, {
    system: { ...base.system, since: previous.system.since, ...snap.system, pending: null },
    agent: { ...base.agent, ...snap.agent },
    character: snap.character ?? null,
    actions: (snap.actions ?? []).slice(-MAX_ACTIONS),
    stats: { ...base.stats, ...snap.stats },
    world: { ...base.world, ...snap.world },
    strategy: { ...base.strategy, ...snap.strategy },
    monsterRules: snap.monsterRules ?? {},
  });
}

export function reduce(state, evt) {
  const { type, data = {}, ts = Date.now() } = evt;

  switch (type) {
    case 'snapshot':
      return hydrate(state, data);

    case 'system:state':
      if (!STATES.includes(data.state)) return state;
      return updateSlice(state, 'system', { state: data.state, reason: data.reason ?? null, since: ts, pending: null });

    case 'agent:status_update':
      return updateSlice(state, 'agent', { ...state.agent, ...data });

    case 'character:status':
      // merge parcial: o core pode mandar só os campos que mudaram
      return updateSlice(state, 'character', { ...state.character, ...data, ts });

    case 'agent:action_completed': {
      if (data.primary === false) {
        // ações de agentes secundários contam só no total
        return { ...state, stats: { ...state.stats, total: state.stats.total + 1, ok: state.stats.ok + (data.success ? 1 : 0) } };
      }
      const actions = state.actions.length >= MAX_ACTIONS ? state.actions.slice(1 - MAX_ACTIONS) : state.actions.slice();
      actions.push({ ok: !!data.success, ts, durationMs: data.durationMs ?? 0 });
      return {
        ...state,
        actions,
        stats: { total: state.stats.total + 1, ok: state.stats.ok + (data.success ? 1 : 0) },
      };
    }

    case 'world:nodes':
      return updateSlice(state, 'world', { nodes: data.nodes ?? [], ts });

    case 'strategy:applied':
      return updateSlice(state, 'strategy', { applied: data.config, revision: data.revision ?? state.strategy.revision + 1 });

    case 'monsters:applied':
      return updateSlice(state, 'monsterRules', {
        ...state.monsterRules,
        [data.map]: { rules: data.rules, revision: data.revision },
      });

    case 'ui:command_pending':
      return updateSlice(state, 'system', { ...state.system, pending: data.cmd });

    case 'ui:command_failed':
    case 'ui:command_settled':
      if (state.system.pending !== data.cmd) return state;
      return { ...state, system: { ...state.system, pending: null } };

    default:
      return state;
  }
}
