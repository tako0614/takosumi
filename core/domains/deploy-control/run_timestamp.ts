export function storedRunRecordTimestamp(row: { readonly createdAt?: number | string }): number {
  return runTimestampValue(row.createdAt) ?? 0;
}

export function runTimestampValue(
  value: number | string | undefined,
): number | undefined {
  if (typeof value === "number") return value;
  if (value === undefined) return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
