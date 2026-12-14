import assert from "node:assert/strict";
import test from "node:test";
import { absent, withFixtureGlobals } from "./fixture-globals.mts";

const key = "__extensionTestFixture__";
const descriptor = () => Object.getOwnPropertyDescriptor(globalThis, key);

test("rolls back a partial installation without entering the test body", async () => {
  const before = descriptor();
  await assert.rejects(withFixtureGlobals({ [key]: true, Infinity: 1 }, async () => {
    assert.fail("unexpected fixture startup");
  }), TypeError);
  assert.deepEqual(descriptor(), before);
});

test("preserves absent, undefined and accessor properties across repeated scopes", async () => {
  const before = descriptor();
  await withFixtureGlobals({ [key]: absent }, async () => {
    assert.equal(descriptor(), undefined);
    for (let pass = 0; pass < 2; pass++) {
      await withFixtureGlobals({ [key]: undefined }, async () => {
        const own = descriptor();
        assert.ok(own && Object.hasOwn(own, "value"));
        await withFixtureGlobals({ [key]: absent }, async () => {
          assert.equal(descriptor(), undefined);
        });
        assert.deepEqual(descriptor(), own);
      });
      assert.equal(descriptor(), undefined);
    }

    const accessor = {
      configurable: true, enumerable: true,
      get() { assert.fail("unexpected read"); },
      set() { assert.fail("unexpected write"); }
    };
    Object.defineProperty(globalThis, key, accessor);
    const failure = new Error("fixture body failed");
    await assert.rejects(withFixtureGlobals({ [key]: false }, async () => {
      throw failure;
    }), error => error === failure);
    assert.deepEqual(descriptor(), accessor);
  });
  assert.deepEqual(descriptor(), before);
});
