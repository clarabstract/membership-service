import assert from 'node:assert/strict';
import type { Answer, RunningMembership } from './membership.ts';

export const ISSUER = 'https://example.eu.auth0.com/';
export const WISHLIST = 'https://wishlist.example.org/mcp';
export const RECIPES = 'https://recipes.example.org/mcp';

let count = 0;
/** A subject no other test uses. */
export const newSubject = (provider = 'google-oauth2') => `${provider}|${++count}`;
export const newAddress = () => `person${++count}@example.org`;

/** The result of a call that has to work. */
export function worked(answer: Answer): any {
  assert.ok(answer.result !== undefined && !(answer.result?.errors?.length > 0), `refused: ${JSON.stringify(answer)}`);
  return answer.result;
}

/** What a refusal says, short enough to compare: the declared error's type or the framework's code. */
export function refusal(answer: Answer): string | number | undefined {
  return answer.error?.__typename ?? answer.code;
}

export type SignIn = { subject: string; audience?: string; email?: string; verifiedEmail?: string | undefined };

/** A directory with one tenancy group and two services, and short ways to do what the tests keep doing. */
export async function setUp(membership: RunningMembership) {
  const owner = async (operation: string, args?: object) => worked(await membership.call('owner', operation, args));
  const { tenancyGroup } = await owner('createTenancyGroup', { name: 'Home' });
  const { service: wishlist } = await owner('addService', { name: 'Wishlist', audience: WISHLIST });
  const { service: recipes } = await owner('addService', { name: 'Recipes', audience: RECIPES });
  /** Each sign-in brings a verified address: the one given as `email`, or else always the same one of its own. */
  const withDefaults = (signIn: SignIn) => ({
    audience: WISHLIST, issuer: ISSUER, verifiedEmail: signIn.email ?? `${signIn.subject.replace('|', '-')}@example.org`, ...signIn,
  });
  const resolve = (signIn: SignIn) => membership.call('action', 'resolveSignIn', withDefaults(signIn));
  const useCode = (signIn: SignIn, code: string) => membership.call('action', 'useSignInCode', { ...withDefaults(signIn), code });
  /** Made out to somebody else each time, because a code for the same one replaces the last. */
  const makeCode = (services: object[] = [{ service: wishlist.id }], intendedFor = `Rook ${++count}`): Promise<{ invite: any; replacedInvite: any; code: string }> =>
    owner('createInviteCode', { intendedFor, services, tenancyGroup: tenancyGroup.id });
  const awaitAddress = async (address: string, services: object[] = [{ service: wishlist.id }]) =>
    (await owner('addPersonByAddress', { address, services, tenancyGroup: tenancyGroup.id })).invite;
  const makeAccountCode = (person: string): Promise<{ accountCode: any; code: string }> => owner('createAccountCode', { person });
  /** Somebody new, let into the wishlist with a code. */
  const newPerson = async (signIn: Partial<SignIn> = {}) => {
    const subject = signIn.subject ?? newSubject();
    const { code, invite } = await makeCode();
    const { signIn: who } = worked(await useCode({ ...signIn, subject }, code));
    return { id: who.userId as string, subject, invite };
  };
  const methodsOf = async (person: string): Promise<any[]> => (await owner('signInMethods', { person })).items;
  return { owner, tenancyGroup, wishlist, recipes, resolve, useCode, makeCode, awaitAddress, makeAccountCode, newPerson, methodsOf };
}
export type Scenario = Awaited<ReturnType<typeof setUp>>;
