// Exact decimal strings for the scaled integers NUMERIC, DECIMAL and MONEY
// carry (docs/protocol/02-datatypes.md §4): `-123.4500`, every scale digit
// kept, no exponent, no `-0`.

/** The decimal string of `magnitude × 10^-scale`, negative when `negative` and not zero. */
export function scaledToString(negative: boolean, magnitude: bigint, scale: number): string {
  const sign = negative && magnitude !== 0n ? '-' : '';
  const digits = magnitude.toString();
  if (scale === 0) return sign + digits;
  const padded = digits.padStart(scale + 1, '0');
  return `${sign}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}
