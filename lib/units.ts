/** Decimal strings to and from integer base units. No floats, so no rounding. */

/** `formatUnits(12345678n, 7)` is `"1.2345678"`. Trailing zeros are dropped. */
export function formatUnits(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Throws on anything that is not a plain non-negative decimal, or that needs more precision than exists. */
export function parseUnits(value: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) throw new Error(`"${value}" is not a decimal amount`);
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new Error(`"${value}" has more than ${decimals} decimal places`);
  return BigInt(match[1] + fraction.padEnd(decimals, "0"));
}

/** 1 XLM = 10^7 stroops. Stellar USDC happens to use 7 decimals as well. */
export const XLM_DECIMALS = 7;
