/** Every type of value a document holds, with what is easily taken for it. */
export const VALUES: unknown[] = [
  null, true, false, 0, -0, 1, -1, 1.5, 1e21, 5e-324, 2 ** 53, NaN, Infinity, -Infinity, 0n, 1n, -(2n ** 63n),
  "", "1", "true", "null", "NaN", "a\"b\\c", "é \u{1F600}", "\u0000", "a\u0000b", "\u2028", "\ud800", "\ufffd", '{"$bytes":"AQ"}', '{"$float":"NaN"}', "[]", "{}",
  Uint8Array.of(), Uint8Array.of(1), Uint8Array.of(1, 2, 255),
  [], [1], [1, "1", null], [[NaN], [2n, Uint8Array.of(9)]], [{ a: 1 }], {}, { a: 1 }, { a: 1, b: [2] }, { b: [2], a: 1 }, { a: { c: -0 } },
];
