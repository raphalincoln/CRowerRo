/**
 * Sparkline SVG da taxa de sucesso (janela móvel) sobre as últimas N ações.
 * SVG em vez de canvas: 60 pontos, atualização apenas por evento → custo desprezível
 * e nitidez em qualquer DPR sem gerenciar backing store.
 */
export class Sparkline {
  #svg; #line; #area; #fails;

  constructor(svg, { capacity = 60, window = 10, width = 240, height = 44, pad = 3 } = {}) {
    this.#svg = svg;
    this.#line = svg.querySelector('.spark__line');
    this.#area = svg.querySelector('.spark__area');
    this.#fails = svg.querySelector('.spark__fails');
    Object.assign(this, { capacity, window, width, height, pad });
  }

  /** @param {{ok:boolean}[]} actions */
  render(actions) {
    const { capacity, window: w, width: W, height: H, pad } = this;
    const n = actions.length;
    if (!n) {
      this.#line.removeAttribute('d');
      this.#area.removeAttribute('d');
      this.#fails.replaceChildren();
      return;
    }
    const offset = capacity - n; // novos à direita
    const xOf = (i) => (n === 1 ? W : ((offset + i) / (capacity - 1)) * W);
    const yOf = (r) => pad + (1 - r) * (H - pad * 2 - 4);

    let okInWindow = 0;
    let d = '';
    const failRects = [];
    for (let i = 0; i < n; i++) {
      okInWindow += actions[i].ok ? 1 : 0;
      if (i >= w) okInWindow -= actions[i - w].ok ? 1 : 0;
      const rate = okInWindow / Math.min(i + 1, w);
      const x = xOf(i).toFixed(1);
      d += `${i ? 'L' : 'M'}${x} ${yOf(rate).toFixed(1)}`;
      if (!actions[i].ok) failRects.push(`<rect x="${(xOf(i) - 1).toFixed(1)}" y="${H - 3}" width="2" height="3"/>`);
    }
    this.#line.setAttribute('d', d);
    this.#area.setAttribute('d', `${d}L${xOf(n - 1).toFixed(1)} ${H}L${xOf(0).toFixed(1)} ${H}Z`);
    this.#fails.innerHTML = failRects.join('');
  }
}
