export const EVENT_QUEUE_LIMIT = 1024;

export class EventQueue {
  #buffer = Array(EVENT_QUEUE_LIMIT);
  #start = 0;
  #size = 0;
  #dropped = 0;

  get size() { return this.#size; }

  push(event) {
    const index = (this.#start + this.#size) % EVENT_QUEUE_LIMIT;
    this.#buffer[index] = event;
    if (this.#size < EVENT_QUEUE_LIMIT) {
      this.#size++;
    } else {
      this.#start = (this.#start + 1) % EVENT_QUEUE_LIMIT;
      this.#dropped++;
    }
  }

  drain() {
    const events = [];
    for (let offset = 0; offset < this.#size; offset++) {
      const index = (this.#start + offset) % EVENT_QUEUE_LIMIT;
      events.push(this.#buffer[index]);
      this.#buffer[index] = undefined;
    }
    const dropped = this.#dropped;
    this.#start = 0;
    this.#size = 0;
    this.#dropped = 0;
    return { events, dropped };
  }
}

export function drainInBackground(document, flush) {
  const drain = () => { if (document.hidden) flush(); };
  document.addEventListener('visibilitychange', flush);
  const timer = setInterval(drain, 1000);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', flush);
  };
}
