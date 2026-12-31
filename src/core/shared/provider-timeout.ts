const DEFAULT_PROVIDER_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function resolveProviderTimeoutMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(value, MAX_TIMER_DELAY_MS))
    : DEFAULT_PROVIDER_TIMEOUT_MS;
}