import { skillTargetOptions, validMonsterStrategy } from '../core/monsterStrategy.js';

const KEY = 'sapd.monster-strategies';

export class MonsterStrategies {
  #dialog;
  #form;
  #steps;
  #name;
  #status;
  #onSave;
  #persist;
  #saving = false;
  #items = [];
  #stepId = 0;
  #editing = null;

  constructor(dialog, persist = items => localStorage.setItem(KEY, JSON.stringify(items))) {
    this.#dialog = dialog;
    this.#form = dialog.querySelector('form');
    this.#steps = dialog.querySelector('ol');
    this.#name = dialog.querySelector('#monster-strategy-name');
    this.#status = dialog.querySelector('[role="status"]');
    this.#persist = persist;
    try {
      const data = JSON.parse(localStorage.getItem(KEY));
      if (Array.isArray(data)) this.#items = data.filter(validMonsterStrategy);
    } catch {
      // Sem acesso ao armazenamento, a biblioteca começa vazia.
    }

    dialog.querySelector('[data-add-step]').addEventListener('click', () => this.#addStep());
    dialog.querySelector('[data-close-editor]').addEventListener('click', () => dialog.close());
    this.#form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.#save();
    });
  }

  get items() { return this.#items; }

  load(items) {
    if (items.length) this.#items = items.filter(validMonsterStrategy);
  }

  open(onSave, strategy = null) {
    this.#onSave = onSave;
    this.#editing = this.#items.find(item => item.name === strategy?.name) ?? null;
    this.#form.reset();
    this.#steps.replaceChildren();
    this.#status.textContent = '';
    this.#dialog.querySelector('#monster-strategy-title').textContent = strategy ? 'Editar estratégia' : 'Nova estratégia';
    this.#name.value = strategy?.name ?? '';
    if (strategy) strategy.steps.forEach(step => this.#addStep(step));
    else this.#addStep();
    this.#dialog.showModal();
    this.#name.focus();
  }

  #addStep(existing = {}) {
    const step = document.createElement('li');
    const shortcutGroup = `monster-strategy-slot-${++this.#stepId}`;
    step.innerHTML = `
      <label>Ação <select data-type><option value="skill">Usar habilidade</option><option value="attack">Ataque normal</option></select></label>
      <fieldset class="strategy-step__skill">
        <legend>Atalho da habilidade no jogo</legend>
        <div class="strategy-step__keys">
          ${Array.from({ length: 9 }, (_, slot) => `<label class="btn">
            <input type="radio" name="${shortcutGroup}" data-slot value="${slot}" ${slot === 0 ? 'checked' : ''} />
            <span>F${slot + 1}</span>
          </label>`).join('')}
        </div>
        <label>Alvo da habilidade <select data-target>${skillTargetOptions}</select></label>
      </fieldset>
      <label>Repetições <input data-repeat type="number" min="1" max="9007199254740991" value="1" required /><small class="dialog-help">Quantas vezes esta etapa é executada antes da próxima.</small></label>
      <button class="link-btn" type="button" data-remove-step>Remover etapa</button>`;
    const type = step.querySelector('[data-type]');
    const skill = step.querySelector('.strategy-step__skill');
    const showSkill = () => {
      skill.hidden = type.value !== 'skill';
      skill.disabled = skill.hidden;
    };
    type.value = existing.type ?? 'skill';
    step.querySelector('[data-target]').value = existing.target ?? 'none';
    step.querySelector('[data-repeat]').value = existing.repeat ?? 1;
    step.querySelectorAll('[data-slot]')[existing.slot ?? 0].checked = true;
    showSkill();
    type.addEventListener('change', showSkill);
    step.querySelector('[data-remove-step]').addEventListener('click', () => {
      step.remove();
      this.#updateRemoveButtons();
    });
    this.#steps.append(step);
    this.#updateRemoveButtons();
  }

  #updateRemoveButtons() {
    for (const button of this.#steps.querySelectorAll('[data-remove-step]')) {
      button.disabled = this.#steps.children.length === 1;
    }
  }

  async #save() {
    if (this.#saving) return;
    const name = this.#name.value.trim();
    const steps = Array.from(this.#steps.children, (step) => {
      const value = (field) => step.querySelector(`[data-${field}]`).value;
      const type = value('type');
      const repeat = Number(value('repeat'));
      return type === 'attack' ? { type, repeat }
        : { type, repeat, slot: Number(step.querySelector('[data-slot]:checked').value), target: value('target') };
    });
    const strategy = { name, steps };
    if (!validMonsterStrategy(strategy)) {
      this.#status.textContent = 'Informe o nome da estratégia e preencha as etapas.';
      return;
    }
    if (this.#items.some((item) => item !== this.#editing && item.name.toLowerCase() === name.toLowerCase())) {
      this.#status.textContent = 'Já existe uma estratégia com esse nome.';
      this.#name.focus();
      return;
    }
    const next = this.#editing
      ? this.#items.map(item => item === this.#editing ? strategy : item)
      : [...this.#items, strategy];
    this.#saving = true;
    const submit = this.#form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      await this.#persist(next);
    } catch (error) {
      this.#status.textContent = error.message || 'Não foi possível salvar a estratégia.';
      return;
    } finally {
      this.#saving = false;
      submit.disabled = false;
    }
    this.#items = next;
    this.#dialog.close();
    this.#onSave(strategy);
  }
}
