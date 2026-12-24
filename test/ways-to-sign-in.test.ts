// @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type Answer, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import { newAddress, newSubject, RECIPES, refusal, setUp, worked, type Scenario } from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

/** The provider an `InviteNeeded` points to. */
const provider = (answer: Answer) => {
  assert.equal(refusal(answer), 'InviteNeeded');
  return answer.error.existingAccountProvider;
};

describe('an account code', () => {
  it('adds a way to sign in to its account, once, and waits a day', async () => {
    const { id } = await s.newPerson();
    const made = await s.makeAccountCode(id);
    assert.equal(Date.parse(made.accountCode.lapsesAt) - Date.parse(made.accountCode.madeAt), 24 * 60 * 60 * 1000);
    const subject = newSubject('auth0');
    assert.equal(worked(await s.useCode({ subject }, made.code)).signIn.userId, id);
    assert.equal(worked(await s.resolve({ subject })).signIn.userId, id);
    assert.deepEqual((await s.methodsOf(id)).map((method) => method.provider), ['google-oauth2', 'auth0']);
    assert.equal(refusal(await s.useCode({ subject: newSubject() }, made.code)), 'CodeRefused');
  });

  it('is refused like any other code once lapsed, withdrawn or replaced', async () => {
    const { id } = await s.newPerson();
    const replaced = await s.makeAccountCode(id);
    const withdrawn = await s.makeAccountCode(id);
    assert.equal((await s.owner('accountCode', { id: replaced.accountCode.id })).status, 'WITHDRAWN');
    await s.owner('withdrawAccountCode', { id: withdrawn.accountCode.id });
    const lapsed = await s.makeAccountCode(id);
    await membership.lapse('account_code', lapsed.accountCode.id);
    for (const { code } of [replaced, withdrawn, lapsed]) {
      assert.deepEqual(await s.useCode({ subject: newSubject() }, code), await s.useCode({ subject: newSubject() }, 'nonsense'));
    }
    assert.equal(refusal(await membership.call('owner', 'withdrawAccountCode', { id: lapsed.accountCode.id })), 'AccountCodeNotWaiting');
  });

  it('works for one of several sign-ins at the same moment', async () => {
    const { id } = await s.newPerson();
    const { code } = await s.makeAccountCode(id);
    const answers = await Promise.all(Array.from({ length: 6 }, () => s.useCode({ subject: newSubject() }, code)));
    assert.equal(answers.filter((answer) => answer.result !== undefined).length, 1);
    assert.equal((await s.methodsOf(id)).length, 2);
  });

  it("never moves someone else's sign-in, and still waits when it lets nobody in", async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const made = await s.makeAccountCode(one.id);
    // Where they can sign in the code isn't looked at, and where they can't it is refused.
    assert.equal(worked(await s.useCode({ subject: two.subject }, made.code)).signIn.userId, two.id);
    assert.equal(refusal(await s.useCode({ subject: two.subject, audience: RECIPES }, made.code)), 'CodeRefused');
    assert.equal(refusal(await s.useCode({ subject: newSubject(), audience: RECIPES }, made.code)), 'CodeRefused');
    assert.equal((await s.owner('accountCode', { id: made.accountCode.id })).status, 'WAITING');
    assert.equal((await s.methodsOf(one.id)).length, 1);
  });
});

describe('taking a way to sign in off', () => {
  it('refuses the last one', async () => {
    const { id } = await s.newPerson();
    const [only] = await s.methodsOf(id);
    assert.equal(refusal(await membership.call('owner', 'endSignInMethod', { id: only.id })), 'LastSignInMethod');
  });

  it('keeps one when the last two are taken off at the same moment', async () => {
    const { id } = await s.newPerson();
    worked(await s.useCode({ subject: newSubject('auth0') }, (await s.makeAccountCode(id)).code));
    const methods = await s.methodsOf(id);
    const answers = await Promise.all(methods.map((method) => membership.call('owner', 'endSignInMethod', { id: method.id })));
    assert.equal(answers.filter((answer) => refusal(answer) === 'LastSignInMethod').length, 1);
    assert.equal((await s.methodsOf(id)).filter((method) => method.status === 'ACTIVE').length, 1);
  });

  it('lets nobody in with it any more, and only a code for the same account puts it back', async () => {
    const { id, subject } = await s.newPerson();
    worked(await s.useCode({ subject: newSubject('auth0') }, (await s.makeAccountCode(id)).code));
    const [first] = await s.methodsOf(id);
    assert.equal((await s.owner('endSignInMethod', { id: first.id })).signInMethod.status, 'ENDED');
    assert.equal((await s.owner('endSignInMethod', { id: first.id })).signInMethod.status, 'ENDED');
    assert.equal(provider(await s.resolve({ subject })), null);

    const address = newAddress();
    const awaited = await s.awaitAddress(address);
    assert.equal(refusal(await s.resolve({ subject, email: address })), 'InviteNeeded');
    assert.equal((await s.owner('invite', { id: awaited.id })).status, 'WAITING');
    const invited = await s.makeCode();
    assert.equal(refusal(await s.useCode({ subject }, invited.code)), 'CodeRefused');
    assert.equal((await s.owner('invite', { id: invited.invite.id })).status, 'WAITING');
    const other = await s.newPerson();
    assert.equal(refusal(await s.useCode({ subject }, (await s.makeAccountCode(other.id)).code)), 'CodeRefused');

    assert.equal(worked(await s.useCode({ subject }, (await s.makeAccountCode(id)).code)).signIn.userId, id);
    assert.equal((await s.methodsOf(id)).length, 2);
  });
});

// @spec(entities.person.rules.own-addresses)
describe('a verified address', () => {
  it('belongs to one person: a new sign-in with it is never a second one', async () => {
    const address = newAddress();
    const { id } = await s.newPerson({ verifiedEmail: address.toUpperCase() });
    assert.deepEqual((await s.owner('person', { id })).addresses, [address]);
    assert.equal((await s.methodsOf(id))[0].verifiedAddress, address);
    const subject = newSubject('auth0');
    assert.equal(provider(await s.resolve({ subject, verifiedEmail: address })), 'google-oauth2');
    const { code, invite } = await s.makeCode();
    assert.equal(provider(await s.useCode({ subject, verifiedEmail: address }, code)), 'google-oauth2');
    assert.equal((await s.owner('invite', { id: invite.id })).status, 'WAITING');
    assert.equal(refusal(await s.useCode({ subject, verifiedEmail: address }, 'nonsense')), 'CodeRefused');
    // Nor by an invite for that very address.
    await s.awaitAddress(address);
    assert.equal(provider(await s.resolve({ subject: newSubject(), email: address, verifiedEmail: address })), 'google-oauth2');
    assert.equal(provider(await s.resolve({ subject: newSubject(), email: address })), null);
  });

  it('goes to one of two sign-ins that become people at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      const address = newAddress();
      const codes = [await s.makeCode(), await s.makeCode()];
      const answers = await Promise.all(codes.map(({ code }) => s.useCode({ subject: newSubject(), verifiedEmail: address }, code)));
      assert.equal(answers.filter((answer) => answer.result !== undefined).length, 1);
      assert.equal(answers.filter((answer) => refusal(answer) === 'InviteNeeded').length, 1);
    }
  });

  it("joins its person's account by a code for that account and no other", async () => {
    const address = newAddress();
    const { id } = await s.newPerson({ verifiedEmail: address });
    const other = await s.newPerson();
    const subject = newSubject('auth0');
    assert.equal(refusal(await s.useCode({ subject, verifiedEmail: address }, (await s.makeAccountCode(other.id)).code)), 'CodeRefused');
    assert.equal(worked(await s.useCode({ subject, verifiedEmail: address }, (await s.makeAccountCode(id)).code)).signIn.userId, id);
  });

  it('of someone else stays theirs when a known sign-in brings it, who still gets in', async () => {
    const [mine, theirs, next] = [newAddress(), newAddress(), newAddress()];
    const { id, subject } = await s.newPerson({ verifiedEmail: mine });
    const other = await s.newPerson({ verifiedEmail: theirs });
    assert.equal(worked(await s.resolve({ subject, verifiedEmail: theirs })).signIn.userId, id);
    worked(await s.resolve({ subject, verifiedEmail: next }));
    assert.deepEqual((await s.owner('person', { id })).addresses, [mine, next]);
    assert.deepEqual((await s.owner('person', { id: other.id })).addresses, [theirs]);
  });

  it('of a removed person makes nobody new, and says nothing about them', async () => {
    const address = newAddress();
    const { id } = await s.newPerson({ verifiedEmail: address });
    await s.owner('removePerson', { id });
    assert.equal(provider(await s.resolve({ subject: newSubject(), verifiedEmail: address })), null);
    assert.equal(provider(await s.useCode({ subject: newSubject(), verifiedEmail: address }, (await s.makeCode()).code)), null);
  });
});
