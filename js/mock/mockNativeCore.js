/**
 * Mock de window.nativeCore — simula o core nativo para testar a UI isolada.
 *
 * Respeita exatamente o contrato do CoreBridge:
 *   - recebe/entrega STRINGS JSON (como na fronteira real JS ↔ C++/Rust);
 *   - latência configurável, preservando ordem (fila FIFO única);
 *   - eventos com `seq` monotônico; dropEvents(n) pula seqs para testar ressincronização.
 *
 * Simulação a 10 Hz: 5 agentes, 14 alvos. AG-00 é o agente principal.
 */

import { SAMPLE_MAPS, SAMPLE_MONSTERS } from './sampleWorld.js';
import { validMonsterStrategy } from '../core/monsterStrategy.js';

/**
 * Dados do mundo: data/world.json (gerado por tools/build_world.py a partir do
 * rAthena Renewal). Se o arquivo não existir, cai nos dados de exemplo.
 */
const embeddedWorld = document.getElementById('embedded-world');
const worldPromise = embeddedWorld
  ? Promise.resolve(JSON.parse(embeddedWorld.textContent))
  : fetch(new URL('../../data/world.json', import.meta.url))
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);

async function getWorld() {
  const w = await worldPromise;
  if (w) {
    return {
      source: w.source,
      maps: w.maps.map((m) => ({ id: m.id, name: m.id, monsterCount: m.monsterCount })),
      monsters: (map) => w.spawns[map]?.map((s) => ({ ...w.monsters[s.id], count: s.count, boss: s.boss })) ?? null,
    };
  }
  return {
    source: { repo: 'dados de exemplo', commit: null },
    maps: SAMPLE_MAPS.map((m) => ({ ...m, monsterCount: SAMPLE_MONSTERS[m.id].length })),
    monsters: (map) => SAMPLE_MONSTERS[map] ?? null,
  };
}

const TICK_MS = 100;
const MON_ACTIONS = ['attack', 'skill', 'ignore', 'avoid', 'retaliate', 'strategy', 'teleport'];
const AGENT_COUNT = 5;
const TARGET_COUNT = 14;

const DEFAULT_STRATEGY = {
  targets: ['high-density', 'nearest-first'],
  aggressiveness: 50,
  jitterMs: 120,
  modules: { autoRepair: true, optimizedPathfinding: true, adaptiveThrottle: false, verboseTelemetry: false },
};

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const round4 = (v) => Math.round(v * 1e4) / 1e4;
const pick = (arr) => arr[(Math.random() * arr.length) | 0];

const INFO_MSGS = [
  ['scheduler', 'Fila reordenada: {n} tarefas pendentes'],
  ['net', 'Sinal de vida OK · rtt {ms} ms'],
  ['memory', 'Arena compactada · {n} KiB liberados'],
  ['sync', 'Checkpoint gravado (lsn {n})'],
  ['planner', 'Grafo de rotas recalculado em {ms} ms'],
];
const WARN_MSGS = [
  ['net', 'Latência elevada no link de telemetria: {ms} ms'],
  ['scheduler', 'Tarefa reenfileirada após timeout parcial'],
  ['planner', 'Rota bloqueada; desvio aplicado (+{n}% custo)'],
];
const CRIT_MSGS = [
  ['storage', 'Checksum divergente no bloco {n}; réplica restaurada'],
  ['watchdog', 'Thread de I/O sem resposta por {ms} ms'],
];
const fill = (tpl) => tpl.replace('{n}', String((Math.random() * 900 + 10) | 0)).replace('{ms}', String((Math.random() * 180 + 5) | 0));

class Simulation {
  constructor(emit) {
    this.emit = emit;
    this.state = 'IDLE';
    this.reason = null;
    this.since = Date.now();
    this.strategy = structuredClone(DEFAULT_STRATEGY);
    this.revision = 1;
    this.vitals = { integrity: 100, energy: 100, throughput: 0, uptimeMs: 0 };
    this.actions = [];
    this.stats = { total: 0, ok: 0 };
    this.latch = { lowEnergy: false, lowIntegrity: false };
    this.tickN = 0;
    this.nextLogAt = Date.now() + 1500;

    // dados fictícios do personagem acompanhado pelo painel "Personagem"
    this.character = {
      name: 'Lyra', className: 'Arqueira', email: 'lyra@servidor.local',
      baseLevel: 42, jobLevel: 18,
      hp: 2480, hpMax: 2480, sp: 310, spMax: 310,
      baseExp: 0.37, jobExp: 0.62,            // fração do nível atual (0..1)
      weight: 812, weightMax: 2200,
      items: 37, itemsMax: 100,
      zeny: 128450,
      map: 'campo_01', x: 0, y: 0,
    };
    this.charLatch = { lowHp: false, heavy: false };

    // regras de monstros por mapa: { [mapId]: { rules, revision } }
    this.monsterRules = {};

    this.targets = Array.from({ length: TARGET_COUNT }, (_, i) => this.#newTarget(i));
    this.agents = Array.from({ length: AGENT_COUNT }, (_, i) => ({
      id: `AG-${String(i).padStart(2, '0')}`,
      primary: i === 0,
      x: rand(0.1, 0.9), y: rand(0.1, 0.9),
      mode: 'idle', targetId: null, taskStartedAt: null, taskDuration: 0, lastTaskMs: null, phase: rand(0, 6.28),
    }));
  }

  #newTarget(i) {
    return {
      id: `TG-${String(i).padStart(3, '0')}`,
      x: rand(0.06, 0.94), y: rand(0.08, 0.92),
      state: 'open', density: Math.round(rand(1, 10)),
      startedAt: null, lastTaskMs: null, doneAt: null,
    };
  }

  start() { this.timer ??= setInterval(() => this.tick(TICK_MS / 1000), TICK_MS); }

  setState(state, reason = null) {
    if (state === this.state && reason === this.reason) return;
    this.state = state;
    this.reason = reason;
    this.since = Date.now();
    this.emit('system:state', { state, reason });
  }

  fault(reason) {
    this.agents.forEach((a) => { if (a.mode !== 'idle') a.mode = 'error'; });
    this.setState('ERROR', reason);
    this.emit('log:entry', { severity: 'CRITICAL', source: 'core', message: reason });
  }

  /** Solta todos os agentes e devolve seus alvos ao estado livre. */
  releaseAll() {
    this.agents.forEach((a) => {
      const t = a.targetId && this.#target(a.targetId);
      if (t && t.state !== 'done') Object.assign(t, { state: 'open', startedAt: null });
      Object.assign(a, { mode: 'idle', targetId: null, taskStartedAt: null });
    });
  }

  reset() {
    this.vitals = { integrity: 100, energy: 100, throughput: 0, uptimeMs: 0 };
    this.latch = { lowEnergy: false, lowIntegrity: false };
    this.releaseAll();
    Object.assign(this.character, { hp: this.character.hpMax, sp: this.character.spMax });
    this.setState('IDLE', null);
  }

  /** Recompensa do personagem por uma ação concluída com sucesso. */
  #reward() {
    const c = this.character;
    c.baseExp += rand(0.004, 0.012);
    c.jobExp += rand(0.006, 0.018);
    if (c.baseExp >= 1) {
      c.baseExp -= 1; c.baseLevel++;
      c.hpMax += 40; c.spMax += 6;
      this.emit('log:entry', { severity: 'INFO', source: 'personagem', message: `${c.name} subiu para o nível de base ${c.baseLevel}` });
    }
    if (c.jobExp >= 1) {
      c.jobExp -= 1; c.jobLevel++;
      this.emit('log:entry', { severity: 'INFO', source: 'personagem', message: `${c.name} subiu para o nível de classe ${c.jobLevel}` });
    }
    c.zeny += Math.round(rand(20, 250));
    if (Math.random() < 0.5 && c.items < c.itemsMax) {
      c.items++;
      c.weight = Math.min(c.weightMax, c.weight + Math.round(rand(5, 40)));
    }
  }

  /** Vitais do personagem: dano/consumo em execução, regeneração parado. */
  #tickCharacter(dt, running, aggr) {
    const c = this.character;
    if (running) {
      if (Math.random() < 0.25) c.hp -= rand(8, 60) * (0.6 + aggr);
      c.sp -= Math.random() < 0.3 ? rand(1, 6) * (0.5 + aggr) : 0;
      c.hp += c.hpMax * 0.01 * dt;
      c.sp += c.spMax * 0.015 * dt;
    } else {
      c.hp += c.hpMax * 0.04 * dt;
      c.sp += c.spMax * 0.04 * dt;
    }
    c.hp = clamp(c.hp, 1, c.hpMax);
    c.sp = clamp(c.sp, 0, c.spMax);

    const primary = this.agents[0];
    c.x = Math.round(primary.x * 300);
    c.y = Math.round(primary.y * 300);

    if (c.hp / c.hpMax < 0.25 && !this.charLatch.lowHp) {
      this.charLatch.lowHp = true;
      this.emit('log:entry', { severity: 'WARN', source: 'personagem', message: `HP baixo: ${Math.round(c.hp)}/${c.hpMax}` });
    }
    if (c.hp / c.hpMax > 0.5) this.charLatch.lowHp = false;
    if (c.weight / c.weightMax >= 0.9 && !this.charLatch.heavy) {
      this.charLatch.heavy = true;
      this.emit('log:entry', { severity: 'WARN', source: 'personagem', message: `Peso acima de 90% (${c.weight}/${c.weightMax})` });
    }
  }

  #characterPayload() {
    const c = this.character;
    return {
      ...c,
      hp: Math.round(c.hp), sp: Math.round(c.sp),
      baseExp: +c.baseExp.toFixed(4), jobExp: +c.jobExp.toFixed(4),
    };
  }

  #target(id) { return this.targets.find((t) => t.id === id); }

  #assign(agent) {
    const free = this.targets.filter((t) => t.state === 'open');
    if (!free.length) { agent.mode = 'idle'; agent.targetId = null; return; }
    const prefersDensity = this.strategy.targets.includes('high-density');
    const prefersNear = this.strategy.targets.includes('nearest-first');
    const score = (t) =>
      (prefersNear ? -Math.hypot(t.x - agent.x, t.y - agent.y) * 10 : 0) +
      (prefersDensity ? t.density * 0.6 : 0) +
      Math.random() * 2;
    const best = free.reduce((a, b) => (score(b) > score(a) ? b : a));
    best.state = 'assigned';
    agent.targetId = best.id;
    agent.mode = 'moving';
  }

  tick(dt) {
    const now = Date.now();
    const running = this.state === 'RUNNING';
    const s = this.strategy;
    const v = this.vitals;
    let aggr = s.aggressiveness / 100;
    if (s.modules.adaptiveThrottle && v.energy < 25) aggr *= 0.5;

    // ---- agentes
    if (running) {
      const speed = 0.12 * (0.6 + aggr * 0.9) * (s.modules.optimizedPathfinding ? 1.35 : 1);
      const jitter = (s.jitterMs / 500) * 0.006;
      for (const a of this.agents) {
        if (a.mode === 'idle' || a.mode === 'error') this.#assign(a);
        const t = a.targetId && this.#target(a.targetId);
        if (!t) continue;

        if (a.mode === 'moving') {
          const dx = t.x - a.x, dy = t.y - a.y;
          const d = Math.hypot(dx, dy);
          const step = speed * dt;
          if (d <= step + 0.004) {
            a.x = t.x; a.y = t.y;
            a.mode = 'working';
            a.taskStartedAt = now;
            a.taskDuration = rand(600, 2200) * (1.2 - aggr * 0.5);
            t.state = 'processing';
            t.startedAt = now;
          } else {
            a.phase += dt * 7;
            const wob = Math.sin(a.phase) * jitter;
            a.x += (dx / d) * step + (-dy / d) * wob;
            a.y += (dy / d) * step + (dx / d) * wob;
          }
        } else if (a.mode === 'working' && now - a.taskStartedAt >= a.taskDuration) {
          const pOk = clamp(0.97 - aggr * 0.22 - (1 - v.integrity / 100) * 0.45, 0.2, 0.99);
          const success = Math.random() < pOk;
          const durationMs = now - a.taskStartedAt;
          a.lastTaskMs = t.lastTaskMs = durationMs;
          t.state = success ? 'done' : 'open';
          t.doneAt = now;
          t.startedAt = null;
          this.stats.total++;
          if (success) this.stats.ok++;
          if (a.primary) {
            this.actions.push({ ok: success, ts: now, durationMs });
            if (this.actions.length > 60) this.actions.shift();
            if (!success) v.integrity = Math.max(0, v.integrity - rand(0.5, 2.5));
            else this.#reward();
          }
          this.emit('agent:action_completed', {
            agentId: a.id, primary: a.primary, targetId: t.id, action: 'processar',
            success, durationMs: Math.round(durationMs),
            reason: success ? null : pick(['timeout de handshake', 'alvo instável', 'colisão de rota', 'checksum inválido']),
          });
          this.#assign(a);
        }
      }
    }

    // ---- alvos concluídos reaparecem em outra posição
    this.targets.forEach((t, i) => {
      if (t.state === 'done' && now - t.doneAt > 3000) this.targets[i] = { ...this.#newTarget(i), lastTaskMs: t.lastTaskMs };
    });

    // ---- vitais do agente principal
    if (running) {
      v.uptimeMs += dt * 1000;
      v.energy -= (0.3 + aggr * 0.9) * dt;
      v.integrity -= (0.05 + aggr * 0.35) * dt * rand(0.5, 1.5);
      if (s.modules.autoRepair && v.integrity < 70) { v.integrity += 1.1 * dt; v.energy -= 0.35 * dt; }
      const target = (150 + aggr * 650) * (v.energy > 10 ? 1 : 0.3) * (s.modules.optimizedPathfinding ? 1.15 : 1);
      v.throughput += (target * rand(0.85, 1.15) - v.throughput) * 0.25;
    } else {
      v.energy += (this.state === 'ERROR' ? 0.5 : 3) * dt;
      v.throughput += (0 - v.throughput) * 0.3;
    }
    v.energy = clamp(v.energy, 0, 100);
    v.integrity = clamp(v.integrity, 0, 100);

    if (running) {
      if (v.energy < 15 && !this.latch.lowEnergy) {
        this.latch.lowEnergy = true;
        this.emit('log:entry', { severity: 'WARN', source: 'power', message: `Energia baixa: ${v.energy.toFixed(1)}%` });
      }
      if (v.integrity < 30 && !this.latch.lowIntegrity) {
        this.latch.lowIntegrity = true;
        this.emit('log:entry', { severity: 'WARN', source: 'integrity', message: `Integridade crítica: ${v.integrity.toFixed(1)}%` });
      }
      if (v.energy <= 0) { this.setState('PAUSED', 'Energia esgotada'); }
      if (v.integrity <= 0) this.fault('Integridade estrutural em 0%: agente parado');
    }
    if (v.energy > 30) this.latch.lowEnergy = false;
    if (v.integrity > 45) this.latch.lowIntegrity = false;

    this.#tickCharacter(dt, running, aggr);

    // ---- logs ambientes
    if (now >= this.nextLogAt) {
      this.nextLogAt = now + rand(600, 2200) / (running ? 1.5 : 0.6);
      const r = Math.random();
      const [source, tpl] = r < 0.8 ? pick(INFO_MSGS) : r < 0.96 ? pick(WARN_MSGS) : pick(CRIT_MSGS);
      const severity = r < 0.8 ? 'INFO' : r < 0.96 ? 'WARN' : 'CRITICAL';
      this.emit('log:entry', { severity, source, message: fill(tpl) });
    }
    if (running && s.modules.verboseTelemetry && this.tickN % 5 === 0) {
      this.emit('log:entry', { severity: 'INFO', source: 'telemetry', message: `e=${v.energy.toFixed(2)} i=${v.integrity.toFixed(2)} tp=${v.throughput.toFixed(0)}` });
    }

    // ---- publicações periódicas
    this.tickN++;
    if (this.tickN % 2 === 0) {
      this.emit('agent:status_update', this.#agentPayload());
      this.emit('character:status', this.#characterPayload());
    }
    this.emit('world:nodes', { nodes: this.#nodes() });
  }

  #agentPayload() {
    const v = this.vitals;
    return {
      id: this.agents[0].id,
      integrity: +v.integrity.toFixed(2),
      energy: +v.energy.toFixed(2),
      throughput: Math.round(v.throughput),
      throughputMax: 1000,
      uptimeMs: Math.round(v.uptimeMs),
    };
  }

  #nodes() {
    return [
      ...this.agents.map((a) => ({
        id: a.id, kind: 'agent', primary: a.primary, x: round4(a.x), y: round4(a.y),
        state: a.mode, targetId: a.targetId,
        taskStartedAt: a.mode === 'working' ? a.taskStartedAt : null, lastTaskMs: a.lastTaskMs,
      })),
      ...this.targets.map((t) => ({
        id: t.id, kind: 'target', x: round4(t.x), y: round4(t.y), state: t.state, density: t.density,
        taskStartedAt: t.startedAt, lastTaskMs: t.lastTaskMs,
      })),
    ];
  }

  snapshot() {
    return {
      system: { state: this.state, reason: this.reason, since: this.since },
      agent: this.#agentPayload(),
      character: this.#characterPayload(),
      actions: this.actions.slice(),
      stats: { ...this.stats },
      world: { nodes: this.#nodes(), ts: Date.now() },
      strategy: { applied: structuredClone(this.strategy), revision: this.revision },
      monsterRules: structuredClone(this.monsterRules),
    };
  }
}

/** Valida { [mobId]: { action, priority, skill, loot } } contra os monstros do mapa. */
async function validateMonsterRules(map, rules) {
  const mobs = (await getWorld()).monsters(map);
  if (!mobs) return `mapa desconhecido: ${map}`;
  if (!rules || typeof rules !== 'object') return 'rules ausente';
  for (const [mobId, r] of Object.entries(rules)) {
    if (!mobs.some((m) => String(m.id) === mobId)) return `monstro ${mobId} não existe em ${map}`;
    if (!MON_ACTIONS.includes(r.action)) return `ação inválida para ${mobId}: ${r.action}`;
    if (!(r.priority >= 1 && r.priority <= 5)) return `prioridade fora de [1,5] para ${mobId}`;
    if (r.action === 'skill' && !r.skill?.name) return `monstro ${mobId}: ação "habilidade" exige o nome da habilidade`;
    if (r.action === 'strategy' && !validMonsterStrategy(r.strategy)) return `estratégia inválida para o monstro ${mobId}`;
  }
  return null;
}

function validateStrategy(cfg) {
  if (!cfg || typeof cfg !== 'object') return 'config ausente';
  if (!Array.isArray(cfg.targets)) return 'targets deve ser array';
  if (!(cfg.aggressiveness >= 0 && cfg.aggressiveness <= 100)) return 'aggressiveness fora de [0,100]';
  if (!(cfg.jitterMs >= 0 && cfg.jitterMs <= 500)) return 'jitterMs fora de [0,500]';
  if (!cfg.modules || typeof cfg.modules !== 'object') return 'modules ausente';
  return null;
}

/**
 * Instala o mock em window.nativeCore.
 * @param {{ latencyMs?: number }} [opts]
 */
export function installMockCore({ latencyMs = 12 } = {}) {
  let listener = null;
  let seq = 0;
  let dropNext = 0;
  const outbox = [];
  let flushScheduled = false;

  const flush = () => {
    flushScheduled = false;
    const batch = outbox.splice(0);
    for (const json of batch) listener?.(json);
  };
  const send = (obj) => {
    outbox.push(JSON.stringify(obj));
    if (!flushScheduled) { flushScheduled = true; setTimeout(flush, latencyMs); }
  };

  const emit = (type, data) => {
    seq++;
    if (dropNext > 0) { dropNext--; return; } // perda simulada
    send({ v: 1, kind: 'event', seq, ts: Date.now(), type, data });
  };

  const sim = new Simulation(emit);
  const ok = (id, result = null) => send({ v: 1, kind: 'response', id, ok: true, result });
  const fail = (id, code, message) => send({ v: 1, kind: 'response', id, ok: false, error: { code, message } });

  const handlers = {
    'session.hello': (args) => {
      sim.start();
      return { protocol: 1, core: 'mock-core/0.1', snapshot: { seq, state: sim.snapshot() } };
    },
    'state.snapshot': () => ({ seq, state: sim.snapshot() }),
    'sequence.start': () => {
      if (sim.state === 'ERROR') throw ['INVALID_STATE', 'Core em ERROR: execute system.reset'];
      if (sim.state === 'RUNNING') throw ['INVALID_STATE', 'Sequência já em execução'];
      if (sim.vitals.energy < 5) throw ['PRECONDITION', 'Energia insuficiente (< 5%)'];
      sim.setState('RUNNING');
      return { state: 'RUNNING' };
    },
    'sequence.pause': () => {
      if (sim.state !== 'RUNNING') throw ['INVALID_STATE', `Não é possível pausar em ${sim.state}`];
      sim.setState('PAUSED', 'Pausado pelo operador');
      return { state: 'PAUSED' };
    },
    'sequence.stop': () => {
      if (sim.state !== 'RUNNING' && sim.state !== 'PAUSED') throw ['INVALID_STATE', `Nada em execução (${sim.state})`];
      sim.releaseAll();
      sim.setState('IDLE', 'Parado pelo operador');
      return { state: 'IDLE' };
    },
    'system.reset': () => { sim.reset(); return { state: 'IDLE' }; },
    'strategy.apply': (args) => {
      const err = validateStrategy(args.config);
      if (err) throw ['INVALID_ARGUMENT', err];
      sim.strategy = structuredClone(args.config);
      sim.revision++;
      emit('strategy:applied', { config: structuredClone(sim.strategy), revision: sim.revision });
      return { revision: sim.revision };
    },

    // ---- dados do mundo (no servidor real: DB do emulador)
    'world.listMaps': async () => (await getWorld()).maps,
    'world.mapMonsters': async ({ map }) => {
      const mobs = (await getWorld()).monsters(map);
      if (!mobs) throw ['NOT_FOUND', `Mapa desconhecido: ${map}`];
      return { map, monsters: structuredClone(mobs) };
    },
    'world.source': async () => (await getWorld()).source,

    // ---- regras de monstros por mapa
    'monsters.apply': async ({ map, rules }, checkOperation) => {
      const err = await validateMonsterRules(map, rules);
      if (err) throw ['INVALID_ARGUMENT', err];
      checkOperation();
      const revision = (sim.monsterRules[map]?.revision ?? 0) + 1;
      sim.monsterRules[map] = { rules: structuredClone(rules), revision };
      emit('monsters:applied', { map, rules: structuredClone(rules), revision });
      return { revision };
    },
  };

  const cancelled = new Map();
  const core = {
    postMessage(json) {
      let msg;
      try { msg = JSON.parse(json); } catch { return; }
      if (msg.kind !== 'command') return;
      const { operationId, deadlineMs } = msg.args ?? {};
      if (msg.cmd === 'session.cancel') {
        if (deadlineMs > Date.now()) cancelled.set(operationId, deadlineMs);
        ok(msg.id, { status: deadlineMs > Date.now() ? 'requested' : 'expired' });
        return;
      }
      const checkOperation = () => {
        const now = Date.now();
        for (const [id, expires] of cancelled) {
          if (expires <= now) cancelled.delete(id);
        }
        if (deadlineMs <= now || cancelled.has(operationId)) {
          throw ['CANCELLED', 'Mock: operação cancelada ou fora do prazo.'];
        }
      };
      setTimeout(async () => {
        const h = handlers[msg.cmd];
        if (!h) return fail(msg.id, 'UNKNOWN_COMMAND', `Comando desconhecido: ${msg.cmd}`);
        // handlers podem ser síncronos ou async; erros esperados são lançados como [code, message]
        try {
          checkOperation();
          ok(msg.id, await h(msg.args ?? {}, checkOperation));
        }
        catch (e) { Array.isArray(e) ? fail(msg.id, e[0], e[1]) : fail(msg.id, 'INTERNAL', String(e)); }
      }, latencyMs);
    },
    onMessage(cb) { listener = cb; },

    /** Ferramentas de teste (não existem no core real). */
    __mock: {
      sim,
      injectFault: (reason = 'Falha injetada manualmente (mock)') => sim.fault(reason),
      dropEvents: (n = 5) => { dropNext = n; },
    },
  };

  window.nativeCore = core;
  return core;
}
