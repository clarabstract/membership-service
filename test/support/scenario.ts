import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startMembership, type Answer, type CallerName, type RunningMembership } from './membership.ts';
import { testServer } from './postgres-server.ts';

export const ISSUER = 'https://example.eu.auth0.com/';
export const WISHLIST = 'https://wishlist.example.org/mcp';
export const RECIPES = 'https://recipes.example.org/mcp';

export const BAD_INPUT = -32602;
export const NOT_ALLOWED = -32003;
export const DAY = 24 * 60 * 60 * 1000;

let count = 0;
/** A subject no other test uses. */
export const newSubject = (provider = 'google-oauth2') => `${provider}|${++count}`;
export const newAddress = () => `person${++count}@example.org`;
/** An ID nothing has, in the form every ID takes in a call and an answer. */
export const newId = () => `01${Array.from(randomBytes(24), (byte) => '0123456789abcdefghjkmnpqrstvwxyz'[byte % 32]).join('')}`;
/** The address a sign-in brings unless a test says otherwise. */
export const ownAddress = (subject: string) => `${subject.replaceAll('|', '-')}@example.org`;

/** The result of a call that has to work. */
export function worked(answer: Answer): any {
  assert.ok(answer.result !== undefined && !(answer.result?.errors?.length > 0), `refused: ${JSON.stringify(answer)}`);
  return answer.result;
}

/** What a refusal says, short enough to compare: the declared error's type or the framework's code. */
export function refusal(answer: Answer): string | number | undefined {
  return answer.error?.__typename ?? answer.code;
}

/** The provider an `InviteNeeded` points to. */
export function provider(answer: Answer): string | null {
  assert.equal(refusal(answer), 'InviteNeeded', JSON.stringify(answer));
  return answer.error.existingAccountProvider;
}

export const assertNow = (time: string) => assert.ok(Math.abs(Date.parse(time) - Date.now()) < 60_000, time);

export interface SignInArguments {
  subject: string;
  audience?: string;
  issuer?: string;
  /** Left out: the subject's own address. Null: the sign-in brings none. */
  address?: string | null;
  /** True unless a test says otherwise. */
  providerVouches?: boolean;
}

export interface ServiceWithRole {
  service: string;
  role?: 'ADMIN' | 'MEMBER';
}

export function signInArguments({ address, subject, ...rest }: SignInArguments) {
  return {
    audience: WISHLIST,
    issuer: ISSUER,
    providerVouches: true,
    ...rest,
    subject,
    ...(address === null ? {} : { address: address ?? ownAddress(subject) }),
  };
}

/** Short ways to call a running service, with nothing set up in it. */
export function client(membership: RunningMembership) {
  const as = (caller: CallerName) => async (operation: string, args?: object) =>
    worked(await membership.call(caller, operation, args));
  const owner = as('owner');
  const action = as('action');
  /** Every item of a list, however many pages it takes. */
  const all = async (list: string, args: object = {}): Promise<any[]> => {
    const items: any[] = [];
    let after: string | null = null;
    do {
      const page: { items: any[]; next: string | null } = await owner(list, { ...args, ...(after === null ? {} : { after }) });
      items.push(...page.items);
      after = page.next;
    } while (after !== null);
    return items;
  };
  const get = (query: string, id: string) => owner(query, { id });
  return { membership, owner, action, all, get };
}

/** A directory with one tenancy group and two services, and short ways to do what the tests keep doing. */
export async function setUp(membership: RunningMembership) {
  const { owner, action, all, get } = client(membership);
  const { tenancyGroup } = await owner('createTenancyGroup', { name: 'Home' });
  const known = async (name: string, audience: string) => (await action('makeServiceKnown', { name, audience })).service;
  const wishlist = await known('Wishlist', WISHLIST);
  const recipes = await known('Recipes', RECIPES);
  const toWishlist: ServiceWithRole[] = [{ service: wishlist.id }];
  const toRecipes: ServiceWithRole[] = [{ service: recipes.id }];

  const resolve = (signIn: SignInArguments) => membership.call('action', 'resolveSignIn', signInArguments(signIn));
  const useCode = (signIn: SignInArguments, code: string) =>
    membership.call('action', 'useSignInCode', { ...signInArguments(signIn), code });
  const verify = async (subject: string, address = ownAddress(subject), issuer = ISSUER) =>
    (await action('recordVerifiedAddress', { issuer, subject, address })).addressVerification;

  /** Made out to somebody else each time, because a code for the same one replaces the last. */
  const makeCode = (services = toWishlist, intendedFor = `Rook ${++count}`): Promise<{ invite: any; replacedInvite: any; code: string }> =>
    owner('createInviteCode', { intendedFor, services });
  const awaitAddress = async (address: string, services = toWishlist, personId?: string) =>
    (await owner('addPersonByAddress', { address, services, ...(personId === undefined ? {} : { personId }) })).invite;
  const makeAccountCode = (person: string): Promise<{ accountCode: any; code: string }> => owner('createAccountCode', { person });

  /** Somebody new, let in with a code, by a Google sign-in unless told otherwise. */
  const newPerson = async (signIn: Partial<SignInArguments> = {}, services = toWishlist) => {
    const subject = signIn.subject ?? newSubject();
    const address = signIn.address ?? ownAddress(subject);
    const { code, invite } = await makeCode(services);
    const audience = services[0]!.service === recipes.id ? RECIPES : WISHLIST;
    const { signIn: who } = worked(await useCode({ audience, ...signIn, subject }, code));
    return { id: who.userId as string, subject, address, invite, code };
  };
  /** One more way for a person to sign in, added by an account code: Discord unless told otherwise. */
  const addWay = async (person: string, signIn: Partial<SignInArguments> = {}) => {
    const added = { subject: newSubject('oauth2|discord'), ...signIn };
    const { code } = await makeAccountCode(person);
    assert.equal(worked(await useCode(added, code)).signIn.userId, person);
    return added;
  };
  const remove = (id: string) => owner('removePerson', { id });
  const letIn = (person: string, service = wishlist.id) => owner('allowService', { person, service });

  const methodsOf = (person: string) => all('signInMethods', { person });
  const accessesOf = async (person: string) =>
    (await all('serviceAccesses', { person })).map((access) => [access.service, access.role]).sort();
  const addressesOf = async (person: string) =>
    (await all('personAddresses', { person })).map((item) => [item.address, item.status]);
  const inviteStatus = async (id: string) => (await get('invite', id)).status;
  const accountCodeStatus = async (id: string) => (await get('accountCode', id)).status;
  /** Lets go of an address of a person, removing them first. */
  const letGo = async (person: string, address: string) => {
    await remove(person);
    const held = (await all('personAddresses', { person })).find((item) => item.address === address && item.status === 'HELD');
    await owner('releaseAddress', { id: held.id });
  };

  /** All that the owner can read, to show that a call changed nothing. */
  const everything = async () => {
    const lists = [
      'services', 'tenancyGroups', 'people', 'personAddresses', 'signInMethods', 'memberships', 'serviceAccesses',
      'invites', 'invitedServices', 'accountCodes',
    ];
    return Object.fromEntries(await Promise.all(lists.map(async (list) => [list, await all(list)] as const)));
  };

  return {
    membership, owner, action, all, get, tenancyGroup, wishlist, recipes, toWishlist, toRecipes,
    resolve, useCode, verify, makeCode, awaitAddress, makeAccountCode, newPerson, addWay, remove, letIn, letGo,
    methodsOf, accessesOf, addressesOf, inviteStatus, accountCodeStatus, everything,
  };
}
export type Scenario = Awaited<ReturnType<typeof setUp>>;

/** A service of its own, for a test that needs a directory with nothing in it. */
export async function withEmptyDirectory(test: (empty: ReturnType<typeof client>) => Promise<void>) {
  const membership = await startMembership(testServer());
  try {
    await test(client(membership));
  } finally {
    await membership.close();
  }
}
