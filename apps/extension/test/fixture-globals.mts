// A missing own property is different from one with an undefined value.
export const absent = Symbol("absent");

function remove(name: string) {
  if (!Reflect.deleteProperty(globalThis, name)) throw new TypeError(`Cannot remove ${name}`);
}

// Fixtures in a single test process run serially. Nested scopes restore the outer fixture.
export async function withFixtureGlobals(values: Record<string, unknown>, run: () => Promise<void>) {
  const installed: [string, PropertyDescriptor | undefined][] = [];
  try {
    for (const [name, value] of Object.entries(values)) {
      const original = Object.getOwnPropertyDescriptor(globalThis, name);
      if (value === absent) remove(name);
      else Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
      installed.push([name, original]);
    }
    await run();
  } finally {
    const errors: unknown[] = [];
    for (const [name, original] of installed.reverse()) {
      try {
        if (original) Object.defineProperty(globalThis, name, original);
        else remove(name);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Failed to restore fixture globals");
  }
}
