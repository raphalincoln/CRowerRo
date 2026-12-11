import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SKILL_TARGETS, validMonsterStrategy } from '../js/core/monsterStrategy.js';
import { pendingRows } from '../js/ui/PendingSettings.js';

test('a configuração aceita os três alvos e mantém estratégias antigas', () => {
  const strategy = target => ({ name: 'Teste', steps: [{ type: 'skill', slot: 1, repeat: 1, target }] });
  for (const target of [undefined, ...Object.keys(SKILL_TARGETS)]) {
    assert.ok(validMonsterStrategy(strategy(target)));
  }
  assert.equal(validMonsterStrategy(strategy('ground')), false);
  const rule = { id: '1', slot: 1, intervalMs: 500, enabled: true };
  assert.deepEqual(pendingRows({ 'periodic-shortcuts': {
    current: [rule], saved: [{ ...rule, target: 'self' }],
  } }), [['Atalhos periódicos · Atalho 1 · Alvo', 'Sem alvo', 'Em mim']]);
});

test('a ação do cliente usa o próprio personagem ou o inimigo exato conforme o tipo da habilidade', () => {
  const patch = readFileSync(new URL('./torre-offline/patch-skill-target.py', import.meta.url), 'utf8');
  const action = patch.split('BRIDGE_ACTION = """')[1].split('"""')[0];
  const flags = { ENEMY: 1, PLACE: 2, SELF: 4, FRIEND: 16, TARGET: 19 };
  const player = { GID: 10, constructor: { TYPE_MOB: 2 } };
  const mob = { GID: 20, objecttype: 2, action: 0, ACTION: { DIE: 1 } };
  const calls = [];
  const bar = [4, 16, 1, 2].map((type, index) => ({ isSkill: true, ID: index, count: 1, type }));
  const run = new Function('Session', 'component', 'inputState', 'SkillTargetSelection', 'EntityManager', 'isFriendly', 'name', 'value', action);
  const perform = (index, target, gid = 20) => run(
    { Entity: player },
    () => ({ getList: () => bar, getSkillById: id => ({ SKID: id, level: 1, type: bar[id].type }) }),
    () => ({ canMove: true }),
    { TYPE: flags, onUseSkillToId: (...args) => { calls.push(args); return true; } },
    { get: id => id === mob.GID ? mob : null }, () => false,
    'shortcut:target', { index, target, gid },
  );
  assert.equal(perform(0, 'none'), true);
  assert.equal(perform(1, 'self'), true);
  assert.equal(perform(2, 'enemy'), true);
  assert.equal(perform(2, 'enemy', 99), false);
  assert.equal(perform(2, 'none'), false);
  assert.equal(perform(2, 'self'), false);
  assert.equal(perform(3, 'enemy'), false);
  assert.deepEqual(calls, [[0, 1, 10], [1, 1, 10], [2, 1, 20]]);
});
