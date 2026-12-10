import { validMonsterStrategy } from '../core/monsterStrategy.js?v=strategy-keys';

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

  open(onSave) {
    this.#onSave = onSave;
    this.#form.reset();
    this.#steps.replaceChildren();
    this.#status.textContent = '';
    this.#addStep();
    this.#dialog.showModal();
    this.#name.focus();
  }

  #addStep() {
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
      </fieldset>
      <label>Repetições <input data-repeat type="number" min="1" max="9007199254740991" value="1" required /><small class="dialog-help">Quantas vezes esta etapa é executada antes da próxima.</small></label>
      <button class="link-btn" type="button" data-remove-step>Remover etapa</button>`;
    const type = step.querySelector('[data-type]');
    const skill = step.querySelector('.strategy-step__skill');
    type.addEventListener('change', () => {
      skill.hidden = type.value !== 'skill';
      skill.disabled = skill.hidden;
    });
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
        : { type, repeat, slot: Number(step.querySelector('[data-slot]:checked').value) };
    });
    const strategy = { name, steps };
    if (!validMonsterStrategy(strategy)) {
      this.#status.textContent = 'Informe o nome da estratégia e preencha as etapas.';
      return;
    }
    if (this.#items.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      this.#status.textContent = 'Já existe uma estratégia com esse nome.';
      this.#name.focus();
      return;
    }
    const next = [...this.#items, strategy];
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
