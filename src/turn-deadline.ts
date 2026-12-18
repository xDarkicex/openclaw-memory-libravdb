// Enforce the same clock for all calls in a phase, even with transports that
// don't settle their promise on cancellation. Never leave a timer armed.
export async function timedRead<T>(
  label: string,
  ms: number,
  read: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const timer = setTimeout(() => {
    controller.abort(new Error(`${label} timed out after ${ms}ms`));
  }, ms);
  try {
    return await runRead(signal, read);
  } finally {
    clearTimeout(timer);
  }
}

async function runRead<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>) {
  signal.throwIfAborted();
  let abort!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, {once: true});
  });
  try {
    return await Promise.race([canceled, read(signal)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class AssemblyDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(ms: number) {
    this.timer = setTimeout(() => {
      this.controller.abort(new Error(`AssembleContextInternal timed out after ${ms}ms`));
    }, ms);
  }

  async run<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return runRead(this.signal, read);
  }

  async optional<T>(fallback: T, read: (signal: AbortSignal) => Promise<T>) {
    try {
      return await this.run(read);
    } catch (err) {
      if (!this.signal.aborted) throw err;
      return fallback;
    }
  }

  close() {
    clearTimeout(this.timer);
    this.controller.abort();
  }
}
