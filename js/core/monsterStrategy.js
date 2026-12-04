export function validMonsterStrategy(strategy) {
  return typeof strategy?.name === 'string' && !!strategy.name.trim()
    && Array.isArray(strategy.steps) && strategy.steps.length > 0
    && strategy.steps.every((step) => step
      && Number.isSafeInteger(step.repeat) && step.repeat >= 1
      && (step.type === 'attack' || (step.type === 'skill' && typeof step.skill === 'string'
        && !!step.skill.trim() && Number.isInteger(step.level) && step.level >= 1 && step.level <= 10)));
}
