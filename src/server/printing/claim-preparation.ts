// Leave time for a guarded release and the response before installed agents' 8s timeout.
export const printClaimPreparationBudgetMs = 4500;
export const printClaimReleaseBudgetMs = 1500;

export class PrintClaimPreparationError extends Error {
  constructor() {
    super("Print claim preparation unavailable; jobs were not delivered to the agent");
    this.name = "PrintClaimPreparationError";
  }
}

export async function withinPrintClaimDeadline<T>(deadline: number, prepare: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new PrintClaimPreparationError();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new PrintClaimPreparationError();
      controller.abort(error);
      reject(error);
    }, remaining);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([Promise.resolve().then(() => prepare(controller.signal)), timeout]);
    // Synchronous rendering can delay the timer callback; check wall time as well.
    if (Date.now() >= deadline) throw new PrintClaimPreparationError();
    return result;
  } finally {
    clearTimeout(timer);
  }
}
