/** Keep in-flight or ambiguous decisions fenced across remounts in this tab. */
export function readAttempt(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export function writeAttempt(key: string, value: string | null): boolean {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
    return true;
  } catch { return false; }
}

/** Timing out only stops waiting; it never proves the server did not act. */
export async function awaitDecision<T>(request: Promise<T>, timeoutMs = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('提交等待超时')), timeoutMs);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
