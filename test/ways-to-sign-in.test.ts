// @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type Answer, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import { newAddress, newSubject, RECIPES, refusal, setUp, WISHLIST, worked, type Scenario } from './support/scenario.ts';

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

// @spec(entities.sign-in-method.lifecycles.status.transitions.release)
describe('letting go of a way to sign in', () => {
  it("lets someone who typed another person's account code be invited as themselves", async () => {
    const [annsAddress, carlsAddress] = [newAddress(), newAddress()];
    const ann = await s.newPerson({ verifiedEmail: annsAddress });
    const carl = { subject: newSubject(), email: carlsAddress, verifiedEmail: carlsAddress };
    assert.equal(worked(await s.useCode(carl, (await s.makeAccountCode(ann.id)).code)).signIn.userId, ann.id);
    const [annsOwn, carls] = await s.methodsOf(ann.id);

    await s.owner('endSignInMethod', { id: carls.id });
    assert.equal(refusal(await s.useCode(carl, (await s.makeCode()).code)), 'CodeRefused');
    assert.deepEqual((await s.owner('person', { id: ann.id })).addresses, [annsAddress, carlsAddress]);

    assert.equal((await s.owner('releaseSignInMethod', { id: carls.id })).signInMethod.status, 'RELEASED');
    assert.equal((await s.owner('releaseSignInMethod', { id: carls.id })).signInMethod.status, 'RELEASED');
    assert.deepEqual((await s.owner('person', { id: ann.id })).addresses, [annsAddress]);
    assert.equal(provider(await s.resolve(carl)), null);
    await s.awaitAddress(carlsAddress);
    const { signIn } = worked(await s.resolve(carl));
    assert.notEqual(signIn.userId, ann.id);
    assert.deepEqual((await s.owner('person', { id: signIn.userId })).addresses, [carlsAddress]);

    // Ann's account is as it was, and the released one is on her list for good.
    assert.equal(worked(await s.resolve({ subject: ann.subject, verifiedEmail: annsAddress })).signIn.userId, ann.id);
    assert.deepEqual((await s.methodsOf(ann.id)).map((method) => [method.id, method.status]), [[annsOwn.id, 'ACTIVE'], [carls.id, 'RELEASED']]);
    assert.equal(refusal(await membership.call('owner', 'endSignInMethod', { id: carls.id })), 'SignInMethodReleased');
  });

  it('works on one that was not ended, but not on the last active one of someone in a group', async () => {
    const { id } = await s.newPerson();
    const [only] = await s.methodsOf(id);
    assert.equal(refusal(await membership.call('owner', 'releaseSignInMethod', { id: only.id })), 'LastSignInMethod');
    worked(await s.useCode({ subject: newSubject() }, (await s.makeAccountCode(id)).code));
    await s.owner('releaseSignInMethod', { id: only.id });
    assert.equal(provider(await s.resolve({ subject: only.subject })), null);
  });

  it('keeps an address that another way to sign in of the person brings too', async () => {
    const address = newAddress();
    const { id } = await s.newPerson({ verifiedEmail: address });
    worked(await s.useCode({ subject: newSubject('auth0'), verifiedEmail: address }, (await s.makeAccountCode(id)).code));
    for (const method of await s.methodsOf(id)) {
      assert.deepEqual((await s.owner('person', { id })).addresses, [address]);
      // The second is the last one, which can go only once the person is in no group.
      if (method.provider === 'auth0') await s.owner('removePerson', { id });
      await s.owner('releaseSignInMethod', { id: method.id });
    }
    assert.deepEqual((await s.owner('person', { id })).addresses, []);
  });

  it('is what it takes for a removed person to come back as a new one', async () => {
    const { id, subject } = await s.newPerson();
    await s.owner('removePerson', { id });
    const { code } = await s.makeCode();
    const [method] = await s.methodsOf(id);
    await s.owner('releaseSignInMethod', { id: method.id });
    assert.notEqual(worked(await s.useCode({ subject }, code)).signIn.userId, id);
  });
});

// @spec(schema.Mutation.addMember)
describe('someone in no group who lost their way to sign in', () => {
  it('is put back by the owner, and gets in with an account code', async () => {
    const { id, subject } = await s.newPerson();
    const [{ id: membershipId }] = (await s.owner('memberships', { person: id })).items;
    await s.owner('removeMember', { id: membershipId });
    const next = { subject: newSubject('auth0') };
    // Only with a group can the code let them in, and until then it still waits.
    const { code } = await s.makeAccountCode(id);
    assert.equal(refusal(await s.useCode(next, code)), 'CodeRefused');
    const added = (await s.owner('addMember', { person: id, tenancyGroup: s.tenancyGroup.id })).membership;
    assert.deepEqual([added.person, added.tenancyGroup], [id, s.tenancyGroup.id]);
    assert.deepEqual((await s.owner('addMember', { person: id, tenancyGroup: s.tenancyGroup.id })).membership, added);
    const { signIn } = worked(await s.useCode(next, code));
    assert.deepEqual([signIn.userId, signIn.defaultTenancyGroupId], [id, s.tenancyGroup.id]);
    const [lost] = await s.methodsOf(id);
    assert.equal(lost.subject, subject);
    await s.owner('endSignInMethod', { id: lost.id });
  });

  it('can be added to a second group, which leaves their default', async () => {
    const { id, subject } = await s.newPerson();
    const { tenancyGroup } = await s.owner('createTenancyGroup', { name: 'Cabin' });
    await s.owner('addMember', { person: id, tenancyGroup: tenancyGroup.id });
    const { signIn } = worked(await s.resolve({ subject }));
    assert.equal(signIn.defaultTenancyGroupId, s.tenancyGroup.id);
    assert.deepEqual(signIn.tenancyGroups.map((group: any) => group.name), ['Home', 'Cabin']);
    assert.equal(refusal(await membership.call('owner', 'addMember', { person: id, tenancyGroup: id })), 'NotFound');
    assert.equal(refusal(await membership.call('owner', 'addMember', { person: tenancyGroup.id, tenancyGroup: tenancyGroup.id })), 'NotFound');
  });
});

// @spec(entities.person.rules.removal-ends-waiting)
describe('removing a person', () => {
  it('ends the invite that waits for their address and their account code, so that nothing lets them back', async () => {
    const [address, unrelated] = [newAddress(), newAddress()];
    const waiting = await s.awaitAddress(address, [{ service: s.recipes.id }]);
    const other = await s.awaitAddress(unrelated);
    // They get in with a code, so the invite for their address still waits.
    const { id, subject } = await s.newPerson({ verifiedEmail: address });
    const account = await s.makeAccountCode(id);
    await s.owner('removePerson', { id });
    assert.equal((await s.owner('invite', { id: waiting.id })).status, 'WITHDRAWN');
    assert.equal((await s.owner('accountCode', { id: account.accountCode.id })).status, 'WITHDRAWN');
    assert.equal((await s.owner('invite', { id: other.id })).status, 'WAITING');
    for (const audience of [WISHLIST, RECIPES]) {
      assert.equal(refusal(await s.resolve({ subject, audience, email: address })), 'InviteNeeded');
      assert.equal(refusal(await s.useCode({ subject: newSubject(), audience }, account.code)), 'CodeRefused');
    }
    assert.deepEqual((await s.owner('memberships', { person: id })).items, []);
  });
});

// @spec(entities.person.rules.own-addresses)
describe('a verified address', () => {
  it('belongs to one person: a new sign-in with it is never a second one', async () => {
    const address = newAddress();
    // Not by an invite that waited for that very address from before, either.
    await s.awaitAddress(address);
    const { id } = await s.newPerson({ verifiedEmail: address.toUpperCase() });
    assert.deepEqual((await s.owner('person', { id })).addresses, [address]);
    assert.equal((await s.methodsOf(id))[0].verifiedAddress, address);
    const subject = newSubject('auth0');
    assert.equal(provider(await s.resolve({ subject, verifiedEmail: address })), 'google-oauth2');
    assert.equal(provider(await s.resolve({ subject: newSubject(), email: address })), 'google-oauth2');
    const { code, invite } = await s.makeCode();
    // The one case that tells a good code from a bad one, which the contract accepts.
    assert.equal(provider(await s.useCode({ subject, verifiedEmail: address }, code)), 'google-oauth2');
    assert.equal((await s.owner('invite', { id: invite.id })).status, 'WAITING');
    assert.equal(refusal(await s.useCode({ subject, verifiedEmail: address }, 'nonsense')), 'CodeRefused');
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
