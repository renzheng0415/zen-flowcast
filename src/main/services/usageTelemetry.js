export function isTelemetryDisabled() {
  return true;
}

export async function reportUsageTelemetry() {
  return { ok: true, disabled: true };
}
