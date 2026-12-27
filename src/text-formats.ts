import { BadInputError } from 'service-surfaces-host';

// Lengths are counted as JavaScript counts them, as the contract says for a name.
const LONGEST_NAME = 64;
const LONGEST_ADDRESS = 254;
const LONGEST_ID = 500;

/** Line breaks, control characters, lone surrogates and blanks that no property of Unicode's tells apart. */
const NEVER = String.raw`\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u2800\uFFF9-\uFFFB`;
/** Text-direction marks among them. The joiners and variation selectors only change how the characters beside them are drawn. */
const NOT_IN_NAMES = new RegExp(String.raw`[${NEVER}[\p{Default_Ignorable_Code_Point}--[\p{Join_Control}\p{Variation_Selector}]]]`, 'v');
const NOT_IN_ADDRESSES = new RegExp(String.raw`[${NEVER}\s\p{Default_Ignorable_Code_Point}]`, 'v');
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * A name as it is saved.
 *
 * @spec(entities.service.properties.name)
 * @spec(entities.person.properties.name)
 * @spec(entities.invite.properties.intended-for)
 */
export function savedName(given: string, argument = 'name'): string {
  const name = given.normalize('NFC').trim();
  const refuse = (why: string) => new BadInputError(`\`${argument}\` ${why}.`);
  if (NOT_IN_NAMES.test(name)) throw refuse('holds a line break, a control character or an invisible character');
  if (!VISIBLE.test(name)) throw refuse('holds no letter, number, punctuation mark or symbol');
  if (name.length > LONGEST_NAME) throw refuse(`is over ${LONGEST_NAME} characters`);
  return name;
}

const LONGEST_GROUP_NAME = 40;
/** Letters, marks, decimal digits and four others, none of them invisible. */
const GROUP_NAME = /^[[\p{L}\p{Mn}\p{Mc}\p{Nd} \-'.]--\p{Default_Ignorable_Code_Point}]+$/v;
const MARK_ALONE = /(?<![\p{L}\p{Mn}\p{Mc}])[\p{Mn}\p{Mc}]/u;

/**
 * A tenancy group's name as it is saved, or undefined when it can't be one.
 *
 * @spec(entities.tenancy-group.properties.name)
 */
export function groupName(given: string): string | undefined {
  const name = given.normalize('NFC').replaceAll('\u2019', "'");
  const isOne =
    GROUP_NAME.test(name) && !MARK_ALONE.test(name) && !name.startsWith(' ') && !name.endsWith(' ') && [...name].length <= LONGEST_GROUP_NAME;
  return isOne ? name : undefined;
}

/** The name a tenancy group has when its person's can't be one: its tenant ID as tokens have it, 26 digits of Crockford's base32. */
export function nameFromTenantId(uuid: string): string {
  let bits = BigInt(`0x${uuid.replaceAll('-', '')}`);
  let digits = '';
  for (let i = 0; i < 26; i++) {
    digits = '0123456789abcdefghjkmnpqrstvwxyz'[Number(bits & 31n)] + digits;
    bits >>= 5n;
  }
  return `Group ${digits}`;
}

const MOST_ROLES = 64;

/**
 * The roles a service declares, without CHAT.
 *
 * @spec(entities.service-role.properties.name)
 */
export function checkedRoles(given: string[]): string[] {
  if (given.length > MOST_ROLES) throw new BadInputError(`\`roles\` names more than ${MOST_ROLES}.`);
  if (new Set(given).size < given.length) throw new BadInputError('`roles` names one twice.');
  if (!given.every((name) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name))) {
    throw new BadInputError('Each of `roles` has to be 1 to 64 ASCII letters, digits or "_", the first a letter.');
  }
  return given.filter((name) => name !== 'CHAT');
}

/**
 * An address in the form addresses are saved and compared in, or undefined
 * when it isn't one. The database compares what this gives as it is.
 *
 * @spec(entities.person-address.identity)
 * @spec(entities.address-verification.properties.address)
 */
export function comparedAddress(given: string | null | undefined): string | undefined {
  // By Unicode's own mapping, whatever language this computer is set to.
  const address = given?.toLowerCase() ?? '';
  const isOne = address.length <= LONGEST_ADDRESS && /^[^@]+@[^@]+$/.test(address) && !NOT_IN_ADDRESSES.test(address);
  return isOne ? address : undefined;
}

/** An address that has to be there. */
export function requiredAddress(given: string): string {
  const address = comparedAddress(given);
  if (address === undefined) throw new BadInputError("`address` isn't an email address.");
  return address;
}

/** An issuer, a subject or an audience, which are compared exactly as given. */
function checkedId(value: string, argument: string): string {
  if (value === '' || value.length > LONGEST_ID) {
    throw new BadInputError(`\`${argument}\` has to have 1 to ${LONGEST_ID} characters.`);
  }
  // The driver would replace a lone surrogate, and two different values would be saved as the same.
  if (!value.isWellFormed()) throw new BadInputError(`\`${argument}\` holds half a character.`);
  return value;
}

/** @spec(entities.service.properties.audience) */
export function checkedAudience(value: string): string {
  if (/[\s\p{White_Space}]/u.test(value)) throw new BadInputError('`audience` holds white space.');
  return checkedId(value, 'audience');
}

/**
 * Whether an audience is this service's own. A handler isn't told the address
 * the service answers at, so this reads the setting that start.ts starts it with.
 */
export function isOwnAudience(audience: string): boolean {
  const address = process.env['PUBLIC_ADDRESS'];
  return address !== undefined && URL.canParse(address) && audience === `${new URL(address).origin}/mcp`;
}

/** @spec(entities.sign-in-method.properties.issuer) */
export const checkedIssuer = (value: string): string => checkedId(value, 'issuer');

/** @spec(entities.sign-in-method.properties.subject) */
export function checkedSubject(value: string): string {
  if (!/^[^|]+\|./su.test(value)) throw new BadInputError('`subject` has to be a provider, a "|" and an ID.');
  return checkedId(value, 'subject');
}
