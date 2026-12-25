/* L9_META
 * layer: test
 * role: test_support
 * status: active
 */

/**
 * Puts `props` on `target` and returns it, for example a `code` on an Error.
 *
 * It defines each property instead of assigning it. `Object.assign` runs setters, so a `__proto__`
 * key would replace the target's prototype; the release scan refuses it (L9-TS-PROTOTYPE-POLLUTION).
 */
export function withProps<T extends object, P extends object>(target: T, props: P): T & P {
  return Object.defineProperties(target, Object.getOwnPropertyDescriptors(props)) as T & P;
}
