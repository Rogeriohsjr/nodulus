import { expect, test } from "vitest";
import { resolveProviderTimeoutMs } from "../../src/core/shared/provider-timeout.js";

test("PROV-TIMEOUT resolves default, shorter, large, and timer-overflow values", () => {
  expect(resolveProviderTimeoutMs(undefined)).toBe(600_000);
  expect(resolveProviderTimeoutMs(25_000)).toBe(25_000);
  expect(resolveProviderTimeoutMs(1_200_000)).toBe(1_200_000);
  expect(resolveProviderTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(2_147_483_647);
  expect(resolveProviderTimeoutMs(Number.NaN)).toBe(600_000);
});
