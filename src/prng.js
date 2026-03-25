'use strict';
const crypto = require('crypto');

/**
 * Seeded PRNG — xoshiro128** (deterministic, fast, no external deps).
 * Produces identical sequences for identical seeds across runs.
 */
class SeededRandom {
  constructor(seed) {
    const hash = crypto.createHash('sha256').update(String(seed)).digest();
    this.s = [
      hash.readUInt32LE(0),
      hash.readUInt32LE(4),
      hash.readUInt32LE(8),
      hash.readUInt32LE(12),
    ];
  }

  _rotl(x, k) {
    return ((x << k) | (x >>> (32 - k))) >>> 0;
  }

  next() {
    const s = this.s;
    const result = (this._rotl((s[1] * 5) >>> 0, 7) * 9) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = this._rotl(s[3], 11);
    return result / 0x100000000;
  }

  int(min, max) {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick(arr) {
    return arr[this.int(0, arr.length - 1)];
  }

  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
}

module.exports = { SeededRandom };
