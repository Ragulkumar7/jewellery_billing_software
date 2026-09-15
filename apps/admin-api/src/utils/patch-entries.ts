export function patchEntries<T extends object>(rawBody: unknown, parsed: T): [string, unknown][] {
  if (!rawBody || typeof rawBody !== "object") return [];
  const supplied = new Set(Object.keys(rawBody as Record<string, unknown>));
  return Object.entries(parsed).filter(([key]) => supplied.has(key));
}