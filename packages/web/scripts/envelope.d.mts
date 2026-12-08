// Types for envelope.mjs, so the tests can import it under the strict TS config.
export const PALETTE: Record<string, string>;
export function fullEnvelope(): string[];
export function smallEnvelope(): string[];
export function toSvg(grid: string[]): string;
export function toPng(grid: string[], o: { size: number; scale: number; bg?: string; mono?: boolean; rounded?: boolean }): Buffer;
