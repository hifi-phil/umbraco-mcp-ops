/** A setting the caller already checked is configured (`appConfigured`, `signInConfigured`):
 * returns it, or throws naming it, rather than passing `undefined` on. */
export function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name} isn't set`);
  return value;
}
