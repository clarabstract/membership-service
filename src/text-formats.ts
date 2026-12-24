import { domainToASCII } from 'node:url';
import { BadInputError } from 'service-surfaces-host';

const LONGEST_NAME = 64;
const LONGEST_ADDRESS = 254;
const LONGEST_ID = 500;

const LINE_BREAK_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]/u;
/** Text-direction marks among them. The joiners and variation selectors only change how the characters beside them are drawn. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}--[\p{Join_Control}\p{Variation_Selector}]]/v;
const VISIBLE = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;

/**
 * A name as it is saved.
 *
 * @spec(entities.tenancy-group.properties.name)
 */
export function savedName(given: string, argument = 'name'): string {
  const name = given.normalize('NFC').trim();
  const refuse = (why: string) => new BadInputError(`\`${argument}\` ${why}.`);
  if (LINE_BREAK_OR_CONTROL.test(name)) throw refuse('holds a line break or a control character');
  if (INVISIBLE.test(name)) throw refuse('holds an invisible character');
  if (!VISIBLE.test(name)) throw refuse('holds nothing visible');
  if ([...name].length > LONGEST_NAME) throw refuse(`is over ${LONGEST_NAME} characters`);
  return name;
}

/** `domainToASCII` would cut a domain short at the first four of these, and decode what follows a `%`. */
const ADDRESS = /^([^\s\p{C}@]+)@([^\s\p{C}@/\\?#%]+)$/u;

/**
 * An address in the form addresses are saved and compared in, or undefined
 * when it isn't one. The database compares what this gives as it is.
 *
 * @spec(entities.person.definitions.addresses)
 */
export function comparedAddress(given: string | null | undefined): string | undefined {
  const [, local, domain] = ADDRESS.exec(given?.trim().toLowerCase().normalize('NFC') ?? '') ?? [];
  if (local === undefined || domain === undefined) return undefined;
  const ascii = domainToASCII(domain).replace(/\.$/, '');
  const address = `${local}@${ascii}`;
  return ascii === '' || [...address].length > LONGEST_ADDRESS ? undefined : address;
}

/** An issuer, a subject or an audience, which are compared exactly as given. */
export function checkedId(value: string, argument: string): string {
  if (value === '' || [...value].length > LONGEST_ID) {
    throw new BadInputError(`\`${argument}\` has to have 1 to ${LONGEST_ID} characters.`);
  }
  return value;
}

/** @spec(entities.service.properties.audience) */
export function savedAudience(value: string): string {
  if (/[\s\p{C}]/u.test(value)) throw new BadInputError('`audience` holds white space or a control character.');
  return checkedId(value, 'audience');
}
