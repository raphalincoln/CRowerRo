const walkable = new Set([0, 2, 3, 4, 6, 0x80000000, 0x80000002, 0x80000003, 0x80000005, 0x80000006]);

export class TerrainMap {
  #canvas;
  #status;
  #map;
  #terrain;
  #image;
  #position;
  #canMove = false;
  #onMove;

  constructor(canvas, status, onMove) {
    this.#canvas = canvas;
    this.#status = status;
    this.#onMove = onMove;
    canvas.addEventListener('click', event => this.#select(event));
  }

  update(map, position, canMove) {
    this.#position = position;
    this.#canMove = canMove;
    if (map !== this.#map) {
      this.#map = map;
      this.#terrain = null;
      this.#image = null;
      this.#status.textContent = map ? 'Carregando terreno…' : 'Aguardando o mapa do personagem.';
      if (map) void this.#load(map);
    }
    this.#draw();
  }

  async #load(map) {
    try {
      const response = await fetch(`/core/terrain/${encodeURIComponent(map.replace(/\.gat$/, ''))}`);
      if (!response.ok) throw new Error('Terreno indisponível.');
      const view = new DataView(await response.arrayBuffer());
      const width = view.getUint32(6, true);
      const height = view.getUint32(10, true);
      const count = width * height;
      if (!width || !height || width > 2048 || height > 2048 || count > 1_200_000
          || view.byteLength !== 14 + count * 20) throw new Error('Grade do mapa inválida.');
      if (this.#map !== map) return;
      const cells = new Uint8Array(count);
      const image = document.createElement('canvas');
      image.width = width;
      image.height = height;
      const ctx = image.getContext('2d');
      const pixels = ctx.createImageData(width, height);
      for (let i = 0; i < count; i++) {
        const type = view.getUint32(30 + i * 20, true);
        cells[i] = Number(walkable.has(type));
        const index = (height - 1 - Math.floor(i / width)) * width + i % width;
        const color = type === 3 || type === 0x80000003 ? [44, 94, 117]
          : cells[i] ? [72, 109, 83] : [32, 36, 40];
        pixels.data.set([...color, 255], index * 4);
      }
      ctx.putImageData(pixels, 0, 0);
      this.#terrain = { width, height, cells };
      this.#image = image;
      this.#status.textContent = 'Verde: acessível · escuro: bloqueado · azul: água acessível';
      this.#draw();
    } catch (error) {
      if (this.#map === map) this.#status.textContent = error.message;
    }
  }

  #viewport() {
    const { width, height } = this.#terrain;
    const size = this.#canvas.width;
    const scale = size / Math.max(width, height);
    return { scale, left: (size - width * scale) / 2, top: (size - height * scale) / 2 };
  }

  #draw() {
    const canvas = this.#canvas;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!this.#image) return;
    const { scale, left, top } = this.#viewport();
    const { width, height } = this.#terrain;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.#image, left, top, width * scale, height * scale);
    if (!this.#position) return;
    const [x, y] = this.#position;
    ctx.beginPath();
    ctx.arc(left + (x + 0.5) * scale, top + (height - y - 0.5) * scale, 4, 0, Math.PI * 2);
    ctx.fillStyle = '#55f5ff';
    ctx.fill();
    ctx.strokeStyle = '#071114';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  #select(event) {
    if (!this.#terrain || !this.#position || !this.#canMove) return;
    const rect = this.#canvas.getBoundingClientRect();
    const { scale, left, top } = this.#viewport();
    const { width, height, cells } = this.#terrain;
    const ratio = this.#canvas.width / rect.width;
    const x = Math.floor(((event.clientX - rect.left) * ratio - left) / scale);
    const y = height - 1 - Math.floor(((event.clientY - rect.top) * ratio - top) / scale);
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    if (!cells[y * width + x] || !this.#reachable(x, y)) {
      this.#status.textContent = 'Destino bloqueado ou sem caminho acessível.';
      return;
    }
    this.#status.textContent = `Destino selecionado: ${x}, ${y}.`;
    this.#onMove({ map: this.#map, x, y });
  }

  #reachable(x, y) {
    const { width, height, cells } = this.#terrain;
    const [sx, sy] = this.#position;
    if (sx < 0 || sy < 0 || sx >= width || sy >= height) return false;
    const start = sy * width + sx;
    const goal = y * width + x;
    const visited = new Uint8Array(cells.length);
    const queue = new Uint32Array(cells.length);
    visited[start] = 1;
    queue[0] = start;
    for (let head = 0, tail = 1; head < tail; head++) {
      const cell = queue[head];
      if (cell === goal) return true;
      const col = cell % width;
      const row = Math.floor(cell / width);
      for (const [nx, ny] of [[col + 1, row], [col - 1, row], [col, row + 1], [col, row - 1]]) {
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const next = ny * width + nx;
        if (!cells[next] || visited[next]) continue;
        visited[next] = 1;
        queue[tail++] = next;
      }
    }
    return false;
  }
}
