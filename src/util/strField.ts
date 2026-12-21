/**
 * Type-safe string accessor for untyped JSON records: returns the first
 * non-empty string field, or "" — never coerces objects to "[object Object]".
 */
export function strField(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}
