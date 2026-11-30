import { Unit } from '@prisma/client';

/** Divisão inteira com arredondamento "meio para cima" (ROUND_HALF_UP, simétrico para negativos). */
export function roundHalfUpDiv(numerator: number, denominator: number): number {
  if (denominator <= 0) throw new Error('denominador inválido');
  const sign = numerator < 0 ? -1 : 1;
  const n = BigInt(Math.abs(Math.trunc(numerator)));
  const d = BigInt(Math.trunc(denominator));
  const q = (n * 2n + d) / (d * 2n);
  return sign * Number(q);
}

/** Valor de item vendido por peso: round_half_up(gramas × preçoKg / 1000). 750 g × 2990 → 2243. */
export function weightTotalCents(grams: number, pricePerKgCents: number): number {
  return roundHalfUpDiv(grams * pricePerKgCents, 1000);
}

/**
 * Custo em "milicentavos" (centavos × 1000) de consumir `qty` na unidade base.
 * costCents é por UN, por kg (G) ou por L (ML).
 */
export function costMilliCents(qty: number, unit: Unit, costCents: number): number {
  return unit === 'UN' ? qty * costCents * 1000 : qty * costCents;
}

export function milliToCents(milli: number): number {
  return roundHalfUpDiv(milli, 1000);
}

/** Distribui `amount` proporcionalmente aos pesos; o resíduo vai para o último. */
export function allocateProportionally(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (total <= 0) return weights.map((_, i) => (i === weights.length - 1 ? amount : 0));
  const out: number[] = [];
  let used = 0;
  weights.forEach((w, i) => {
    if (i === weights.length - 1) out.push(amount - used);
    else {
      const part = Math.floor((amount * w) / total);
      out.push(part);
      used += part;
    }
  });
  return out;
}

export function pct(part: number, whole: number, decimals = 1): number {
  if (!whole) return 0;
  const f = 10 ** decimals;
  return Math.round((part / whole) * 100 * f) / f;
}

export function changePct(current: number, previous: number): number {
  if (previous === 0) return current === 0 ? 0 : 100;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
export function formatBRL(cents: number): string {
  return brl.format(cents / 100);
}

/** Rótulo de quantidade na unidade de exibição (G → kg, ML → L). */
export function qtyLabel(qty: number, unit: Unit): string {
  const fmt = (v: number, max: number) =>
    v.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: max });
  if (unit === 'G') return `${fmt(qty / 1000, 3)} kg`;
  if (unit === 'ML') return `${fmt(qty / 1000, 2)} L`;
  return `${fmt(qty, 0)} un`;
}

/** Número no formato pt-BR (vírgula decimal, ponto de milhar). */
export function formatNumber(v: number, maxDecimals = 1): string {
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: maxDecimals });
}

/** Percentual em pt-BR: 65.8 → "65,8%". */
export function formatPct(v: number, maxDecimals = 1): string {
  return `${formatNumber(v, maxDecimals)}%`;
}
