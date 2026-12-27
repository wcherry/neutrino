/** How large a JPEG or PNG is, from its first bytes; null for anything else, which is shown as it is. */
export function sizeOf(bytes: Uint8Array): [width: number, height: number] | null {
  const u16 = (at: number) => bytes[at] << 8 | bytes[at + 1];
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes.length > 24) return [u16(16) * 65536 + u16(18), u16(20) * 65536 + u16(22)];
  if (u16(0) !== 0xffd8) return null;
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff;) {
    const kind = bytes[at + 1];
    // The start of a frame, of any kind: C4, C8 and CC are something else.
    if (kind >= 0xc0 && kind <= 0xcf && kind !== 0xc4 && kind !== 0xc8 && kind !== 0xcc) return [u16(at + 7), u16(at + 5)];
    at += kind === 0xff ? 1 : 2 + u16(at + 2);
  }
  return null;
}
