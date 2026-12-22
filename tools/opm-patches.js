/**
 * A few YM2151 patches to start an X68000 arrangement from (docs/x68k-export.md): a sample's `x68k.opm` may name
 * one. Operators are in register order M1, M2, C1, C2. They are starting points made from the chip's documented
 * behaviour (algorithms, multiples, feedback, envelope rates), not copies of any driver's voice set, and nobody has
 * signed them off by ear: tune them, or write your own.
 */
const op = (o) => ({ ar: 31, d1r: 0, d2r: 0, rr: 7, d1l: 0, tl: 0, ks: 0, mul: 1, dt1: 0, dt2: 0, ame: 0, ...o });

export const PRESETS = {
  // algorithm 4: two two-operator stacks; M1's feedback gives a bass its saw-like edge
  'saw-bass': { con: 4, fl: 6, ops: [op({ tl: 24, mul: 1, d1r: 6, d1l: 2, rr: 8 }), op({ tl: 0, d1r: 4, d1l: 1, rr: 8 }),
    op({ tl: 30, mul: 1, d1r: 8, d1l: 3, rr: 8 }), op({ tl: 2, d1r: 3, d1l: 1, rr: 8 })] },
  // algorithm 5: one modulator on three carriers at 1, 2 and 3 times the note: a hollow, square-ish lead
  'pulse-lead': { con: 5, fl: 4, ops: [op({ tl: 28, mul: 2 }), op({ tl: 6, mul: 1, d1r: 2, d1l: 1 }),
    op({ tl: 12, mul: 2, d1r: 2, d1l: 1 }), op({ tl: 16, mul: 3, d1r: 2, d1l: 2 })] },
  // algorithm 7: four sines added, a soft organ for pads and echoes
  'organ': { con: 7, fl: 0, ops: [op({ tl: 8, mul: 1 }), op({ tl: 14, mul: 2 }), op({ tl: 20, mul: 4 }), op({ tl: 26, mul: 8 })] },

  // Drums, algorithm 4 (M1 -> C1, M2 -> C2), each played at a note of its own (x68k.note).
  // two sine carriers at the body's pitch, M1 a faint click; with x68k.sweep [12, 4] at C-3 it falls from 131 Hz
  'kick': { con: 4, fl: 0, ops: [op({ mul: 3, tl: 34, d1r: 24, rr: 15, d1l: 15 }), op({ tl: 127, rr: 15, d1l: 15 }),
    op({ mul: 1, tl: 0, d1r: 16, rr: 15, d1l: 15 }), op({ d1r: 14, rr: 13, d1l: 15 })] },
  // at C-5: a body (M2 -> C2, 262 Hz) and noise (M1 with feedback 7 at x13 into C1 at x12, 3 to 16 kHz)
  'snare': { con: 4, fl: 7, ops: [op({ mul: 13, tl: 6, d1r: 15, rr: 15, d1l: 15 }), op({ mul: 1, tl: 40, d1r: 20, rr: 15, d1l: 15 }),
    op({ mul: 12, tl: 0, d1r: 15, rr: 15, d1l: 15 }), op({ mul: 1, tl: 0, d1r: 16, rr: 15, d1l: 15 })] },
  // at C-7 (1,046 Hz) every partial is a multiple of 1 kHz, and the ratios keep the sidebands at 4 kHz and up
  // (8 - 12, 5 - 11); feedback 5 makes it noisy. One patch for closed and open hats: it rings as an open hat while
  // keyed, and RR 15 stops it at the key off, so a closed hat is the same patch with a gate (x68k.gate 3)
  'hat': { con: 4, fl: 5, ops: [op({ mul: 12, tl: 22, d1r: 14, rr: 15, d1l: 15 }), op({ mul: 11, tl: 22, d1r: 14, rr: 15, d1l: 15 }),
    op({ mul: 8, tl: 8, d1r: 14, rr: 15, d1l: 15 }), op({ mul: 5, tl: 12, d1r: 14, rr: 15, d1l: 15 })] },
  // the hat's operators with a long decay and release (C-7)
  'crash': { con: 4, fl: 5, ops: [op({ mul: 12, tl: 22, d1r: 8, rr: 15, d1l: 15 }), op({ mul: 11, tl: 22, d1r: 8, rr: 15, d1l: 15 }),
    op({ mul: 8, tl: 8, d1r: 9, rr: 8, d1l: 15 }), op({ mul: 5, tl: 12, d1r: 9, rr: 8, d1l: 15 })] },
};
