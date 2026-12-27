import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Answer, CallerName, RunningMembership } from './membership.ts';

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
  otherRoles?: string[];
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

/** What each edit is an edit of. Its caller says which version of that they saw. */
const EDITED: Record<string, string> = {
  renameTenancyGroup: 'tenancyGroup', changeTenantId: 'tenancyGroup', renamePerson: 'person', changeUserId: 'person',
  changeDefaultTenancyGroup: 'serviceAccess', changeServiceRole: 'serviceAccess',
};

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
  /** An edit based on the record as it is now, or on version 1 when there is none. */
  const tryEdit = async (operation: string, args: { id: string; [argument: string]: unknown }) => {
    const { result } = await membership.call('owner', EDITED[operation]!, { id: args.id });
    return membership.call('owner', operation, { expectedVersion: result?.version ?? 1, ...args });
  };
  const edit = async (operation: string, args: { id: string; [argument: string]: unknown }) => worked(await tryEdit(operation, args));
  return { membership, owner, action, all, get, tryEdit, edit };
}

/** A directory with two services, one with two roles, and short ways to do what the tests keep doing. */
export async function setUp(membership: RunningMembership) {
  const { owner, action, all, get, tryEdit, edit } = client(membership);
  const known = async (name: string, audience: string, roles: string[]) => (await action('makeServiceKnown', { name, audience, roles })).service;
  const wishlist = await known('Wishlist', WISHLIST, ['CHAT', 'EDITOR', 'AUDITOR']);
  const recipes = await known('Recipes', RECIPES, ['CHAT', 'COOK']);
  const role = Object.fromEntries((await all('serviceRoles')).map((each) => [each.name, each.id])) as Record<'EDITOR' | 'AUDITOR' | 'COOK', string>;
  const toWishlist: ServiceWithRole[] = [{ service: wishlist.id }];
  const toRecipes: ServiceWithRole[] = [{ service: recipes.id }];

  const resolve = (signIn: SignInArguments) => membership.call('action', 'resolveSignIn', signInArguments(signIn));
  const useCode = (signIn: SignInArguments, code: string) =>
    membership.call('action', 'useSignInCode', { ...signInArguments(signIn), code });
  /** The record of a verified address, new or from before. */
  const verify = async (subject: string, address = ownAddress(subject), issuer = ISSUER) => {
    const { result, error } = await membership.call('action', 'recordVerifiedAddress', { issuer, subject, address });
    return (result ?? error).addressVerification;
  };

  /** Made out to somebody else each time, because a code for the same one replaces the last. */
  const makeCode = (
    services = toWishlist, intendedFor = `Rook ${++count}`, tenancyGroup?: string,
  ): Promise<{ invite: any; replacedInvite: any; code: string }> => owner('createInviteCode', { intendedFor, services, tenancyGroup });
  const awaitAddress = async (address: string, services = toWishlist, tenancyGroup?: string) =>
    (await owner('addPersonByAddress', { address, services, tenancyGroup })).invite;
  const makeAccountCode = (person: string): Promise<{ accountCode: any; code: string }> => owner('createAccountCode', { person });

  /** The person whom services know by a user ID. */
  const personWith = async (userId: string): Promise<string> => (await all('people')).find((person) => person.userId === userId).id;

  /** Somebody new, let in with a code, by a Google sign-in unless told otherwise. */
  const newPerson = async (signIn: Partial<SignInArguments> = {}, services = toWishlist) => {
    const subject = signIn.subject ?? newSubject();
    const address = signIn.address ?? ownAddress(subject);
    const { code, invite } = await makeCode(services);
    const audience = services[0]!.service === recipes.id ? RECIPES : WISHLIST;
    const { signIn: who } = worked(await useCode({ audience, ...signIn, subject }, code));
    const id: string = (await get('invite', invite.id)).usedBy;
    const { userId, ownTenancyGroup } = await get('person', id);
    assert.equal(who.userId, userId);
    return { id, userId: userId as string, group: ownTenancyGroup as string, subject, address, invite, code };
  };
  /** One more way for a person to sign in, added by an account code: Discord unless told otherwise. */
  const addWay = async (person: string, signIn: Partial<SignInArguments> = {}) => {
    const added = { subject: newSubject('oauth2|discord'), ...signIn };
    const { code } = await makeAccountCode(person);
    assert.equal(worked(await useCode(added, code)).signIn.userId, (await get('person', person)).userId);
    return added;
  };
  const remove = (id: string) => owner('removePerson', { id });
  const letIn = (person: string, service = wishlist.id) => owner('allowService', { person, service });

  const accessTo = async (person: string, service = wishlist.id) => (await all('serviceAccesses', { person, service }))[0];
  /** Puts a person in somebody else's tenancy group. */
  const putIn = async (person: string, tenancyGroup: string, more: { service?: string; worksThere?: boolean } = {}) =>
    (await owner('putInTenancyGroup', { person, tenancyGroup, service: wishlist.id, ...more })).membership;
  const giveRole = async (person: string, roleId: string, service = wishlist.id) =>
    (await owner('giveRole', { serviceAccess: (await accessTo(person, service)).id, role: roleId })).givenRole;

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
      'services', 'serviceRoles', 'givenRoles', 'tenancyGroups', 'people', 'personAddresses', 'signInMethods', 'memberships', 'serviceAccesses',
      'invites', 'invitedServices', 'accountCodes',
    ];
    return Object.fromEntries(await Promise.all(lists.map(async (list) => [list, await all(list)] as const)));
  };

  return {
    membership, owner, action, all, get, tryEdit, edit, wishlist, recipes, role, toWishlist, toRecipes,
    resolve, useCode, verify, makeCode, awaitAddress, makeAccountCode, personWith, newPerson, addWay, remove, letIn, letGo, putIn, giveRole,
    accessTo, methodsOf, accessesOf, addressesOf, inviteStatus, accountCodeStatus, everything,
  };
}
export type Scenario = Awaited<ReturnType<typeof setUp>>;
