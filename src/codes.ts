import { createHash, randomBytes } from 'node:crypto';

/** Crockford's base32: no I, L, O or U. */
const DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const LENGTH = 16;

/**
 * A new code of 80 random bits, in the form it is shown in: `7K3M-Q0ZT-9XWB-4H2D`.
 *
 * @spec(entities.invite.rules.code-hard-to-guess)
 * @spec(entities.account-code.rules.hard-to-guess)
 */
export function newCode(): string {
  let bits = BigInt(`0x${randomBytes(10).toString('hex')}`);
  let digits = '';
  for (let i = 0; i < LENGTH; i++) {
    digits = DIGITS[Number(bits & 31n)] + digits;
    bits >>= 5n;
  }
  return digits.match(/.{4}/g)!.join('-');
}

/** White space, and any dash that a phone or a word processor may put for a hyphen. */
const BETWEEN_DIGITS = /[\s\p{Pd}]/gu;

/**
 * What the database keeps of a code, or undefined when what was typed has
 * the form of no code. A plain hash is enough: nobody can try 2^80 codes.
 *
 * @spec(entities.invite.rules.code-kept-as-hash)
 * @spec(entities.account-code.rules.kept-as-hash)
 */
export function codeHash(typed: string): Buffer | undefined {
  const bare = typed.replace(BETWEEN_DIGITS, '');
  // Before the capitals, which some other letters have in common with these.
  if (!/^[0-9A-Za-z]*$/.test(bare)) return undefined;
  const code = bare.toUpperCase().replaceAll('O', '0').replace(/[IL]/g, '1');
  if (code.length !== LENGTH || [...code].some((digit) => !DIGITS.includes(digit))) return undefined;
  return createHash('sha256').update(code).digest();
}
