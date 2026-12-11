export const SKILL_TARGETS = Object.freeze({
  none: 'Sem alvo', self: 'Em mim', enemy: 'No inimigo atual',
});

export const skillTargetOptions = Object.entries(SKILL_TARGETS)
  .map(([value, label]) => `<option value="${value}">${label}</option>`).join('');

export function validMonsterStrategy(strategy) {
  return typeof strategy?.name === 'string' && !!strategy.name.trim()
    && Array.isArray(strategy.steps) && strategy.steps.length > 0
    && strategy.steps.every((step) => step
      && Number.isSafeInteger(step.repeat) && step.repeat >= 1
      && (step.type === 'attack' || (step.type === 'skill'
        && (step.target == null || Object.hasOwn(SKILL_TARGETS, step.target))
        && (Number.isInteger(step.slot) && step.slot >= 0 && step.slot <= 8
          || (step.slot == null && typeof step.skill === 'string' && !!step.skill.trim()
            && Number.isInteger(step.level) && step.level >= 1 && step.level <= 10)))));
}
