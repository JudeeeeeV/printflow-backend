export const DEFAULT_PRICING = {
  paper_sizes: { SHORT: 2, A4: 3, LONG: 4 },
  color_mode_multipliers: { BLACK_AND_WHITE: 0, COLOR: 3 },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only absent rates inherit defaults. An explicitly invalid price cannot become a free page. */
export function readRate(
  matrix: unknown,
  group: keyof typeof DEFAULT_PRICING,
  key: string,
): number {
  const defaults: Readonly<Record<string, number>> = DEFAULT_PRICING[group];
  if (!Object.hasOwn(defaults, key)) return NaN;
  if (matrix == null) return defaults[key];
  if (!isRecord(matrix)) return NaN;
  const rates = matrix[group];
  if (rates === undefined) return defaults[key];
  if (!isRecord(rates)) return NaN;
  if (!Object.hasOwn(rates, key)) return defaults[key];
  const raw = rates[key];
  const rate =
    typeof raw === 'number' || (typeof raw === 'string' && raw.trim())
      ? Number(raw)
      : NaN;
  return Number.isFinite(rate) && rate >= 0 ? rate : NaN;
}
