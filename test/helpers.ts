/** Builds a phase_a value (base64): volts, amps, raw power units. */
export function phase(volts: number, amps: number, raw: number): string {
  const b = Buffer.alloc(8);
  b.writeUInt16BE(Math.round(volts * 10), 0);
  b.writeUIntBE(Math.round(amps * 1000), 2, 3);
  b.writeUIntBE(raw, 5, 3);
  return b.toString('base64');
}
