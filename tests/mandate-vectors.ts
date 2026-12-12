import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Mandate, UnsignedMandate } from '../src/mandate.js';

export interface MandateVectors {
  valid: { name: string; description: string; mandate: Mandate; canonical: string; id: string }[];
  invalid: { name: string; base: string; set: Record<string, unknown>; code: string }[];
}

/** tests/vectors/mandate/vectors.json: hand-written mandates, their canonical bytes and ids, and invalid cases. */
export const VECTORS = JSON.parse(readFileSync(join(import.meta.dir, 'vectors', 'mandate', 'vectors.json'), 'utf8')) as MandateVectors;

export const vectorMandate = (name: string): Mandate => structuredClone(VECTORS.valid.find((v) => v.name === name)!.mandate);
export const vectorDraft = (name: string): UnsignedMandate => {
  const { sig: _sig, ...m } = vectorMandate(name);
  return m;
};

/** Set dotted paths (`rules.0.perTx`) on a deep copy. */
export const withPatch = (base: object, set: Record<string, unknown>) => {
  const out = structuredClone(base) as Record<string, unknown>;
  for (const [path, value] of Object.entries(set)) {
    const keys = path.split('.');
    let o = out;
    for (const k of keys.slice(0, -1)) o = o[k] as Record<string, unknown>;
    o[keys.at(-1)!] = value;
  }
  return out;
};
