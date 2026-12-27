// resolveSignIn: each of its steps, for each kind of sign-in and of address.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  assertNow, BAD_INPUT, ISSUER, newAddress, newId, newSubject, ownAddress, provider, RECIPES, refusal, setUp, signInArguments,
  WISHLIST, worked, type Scenario, type SignInArguments,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const UNKNOWN = 'https://unknown.example.org/mcp';
/** The answer of a sign-in that has to get in. */
const gotIn = async (signIn: SignInArguments) => worked(await s.resolve(signIn));
/** Which person it is. */
const whoIs = async (signIn: SignInArguments) => s.personWith((await gotIn(signIn)).signIn.userId);

// @spec(entities.person.rules.verified-first)
describe('a sign-in that belongs to nobody and has no verified address', () => {
  it('is asked for one, before anything else is looked at', async () => {
    const [awaited, taken] = [newAddress(), (await s.newPerson()).address];
    const invite = await s.awaitAddress(awaited);
    const before = await s.everything();
    const without: Omit<SignInArguments, 'subject'>[] = [
      { address: null }, { providerVouches: false }, { address: 'nonsense' }, { address: awaited, providerVouches: false },
      { address: taken, providerVouches: false }, { address: null, audience: UNKNOWN },
    ];
    for (const rest of without) {
      assert.equal(refusal(await s.resolve({ subject: newSubject(), ...rest })), 'VerifiedAddressNeeded', JSON.stringify(rest));
    }
    // A provider can't vouch for an email address and a password.
    for (const address of [newAddress(), awaited, taken]) {
      assert.equal(refusal(await s.resolve({ subject: newSubject('auth0'), address })), 'VerifiedAddressNeeded');
    }
    assert.deepEqual(await s.everything(), before);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });
});

describe('a refused sign-in', () => {
  // @spec(entities.person.rules.invited-only)
  it('says the same whatever the reason, and changes nothing', async () => {
    const [lapsed, withdrawn, elsewhere] = [newAddress(), newAddress(), newAddress()];
    await membership.lapse('invite', (await s.awaitAddress(lapsed)).id);
    await s.owner('withdrawInvite', { id: (await s.awaitAddress(withdrawn)).id });
    const waiting = await s.awaitAddress(elsewhere, s.toRecipes);
    const before = await s.everything();
    const answers = [];
    for (const address of [newAddress(), lapsed, withdrawn, elsewhere]) {
      answers.push(await s.resolve({ subject: newSubject(), address }));
    }
    answers.push(await s.resolve({ subject: newSubject(), address: elsewhere, audience: UNKNOWN }));
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    assert.equal(provider(answers[0]!), null);
    assert.deepEqual(await s.everything(), before);
    assert.equal(await s.inviteStatus(waiting.id), 'WAITING');
  });

  it('has no `signIn` and no `addressUnverified`', async () => {
    for (const providerVouches of [true, false]) {
      const response = await fetch(`${membership.address}/jsonrpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await membership.token('action')}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resolveSignIn', params: signInArguments({ subject: newSubject(), providerVouches }) }),
      });
      const { error } = (await response.json()) as any;
      assert.deepEqual([error.data.signIn ?? null, error.data.addressUnverified ?? null], [null, null]);
    }
  });
});

describe('a new sign-in with an address the owner added', () => {
  it('becomes a new person with a tenancy group of their own, in the services of the invite, which is then used', async () => {
    const [address, subject] = [newAddress(), newSubject()];
    const invite = await s.awaitAddress(address, [{ service: s.wishlist.id, role: 'ADMIN' }, { service: s.recipes.id }]);
    const answer = await gotIn({ subject, address: address.toUpperCase() });
    const { userId, defaultTenantId } = answer.signIn;
    const id = await s.personWith(userId);
    assert.deepEqual(answer, {
      signIn: {
        userId, role: 'ADMIN', otherRoles: [], defaultTenantId,
        // An address can't be a group's name.
        tenancyGroups: [{ tenantId: defaultTenantId, name: `Group ${defaultTenantId}` }],
      },
      addressUnverified: false,
      errors: [],
    });
    const used = await s.get('invite', invite.id);
    assert.deepEqual([used.status, used.usedBy], ['USED', id]);
    assertNow(used.usedAt);
    const person = await s.get('person', id);
    assert.deepEqual(person, {
      id, version: 1, name: address, status: 'LET_IN', userId, ownTenancyGroup: person.ownTenancyGroup, invitedByPerson: null, invite: invite.id,
      joinedAt: person.joinedAt,
    });
    assert.deepEqual(await s.get('tenancyGroup', person.ownTenancyGroup), {
      id: person.ownTenancyGroup, version: 1, name: `Group ${defaultTenantId}`, person: id, tenantId: defaultTenantId,
    });
    assertNow(person.joinedAt);
    const methods = await s.methodsOf(id);
    assert.deepEqual(methods.map((method) => [method.subject, method.issuer, method.verifiedAddress, method.status]),
      [[subject, ISSUER, address, 'ACTIVE']]);
    assert.deepEqual(await s.addressesOf(id), [[address, 'HELD']]);
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'ADMIN'], [s.recipes.id, 'MEMBER']].sort());
    assert.deepEqual(await s.all('memberships', { person: id }), []);

    // The same again answers the same, and from then on the address doesn't matter.
    assert.deepEqual(await gotIn({ subject, address }), answer);
    for (const rest of [{ address: newAddress() }, { address: null }]) assert.equal(await whoIs({ subject, ...rest }), id);
    // The invite works for nobody else.
    assert.equal(provider(await s.resolve({ subject: newSubject(), address })), 'google-oauth2');
  });

  it('is not let in by an address that only looks alike', async () => {
    const address = `jos\u00e9.a${newId()}@example.org`;
    const invite = await s.awaitAddress(address);
    const others = [address.replace('.a', 'a'), address.replace('@', '+x@'), `x${address}`, `${address}.`, address.normalize('NFD')];
    for (const other of others) assert.equal(provider(await s.resolve({ subject: newSubject(), address: other })), null, other);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });

  // @spec(entities.invite.rules.google-only)
  it('has to be a Google one, with Google vouching for the address', async () => {
    const address = newAddress();
    const invite = await s.awaitAddress(address);
    for (const [kind, providerVouches] of [['oauth2|discord', true], ['auth0', false], ['google-oauth2', false], ['windowslive', true]] as const) {
      const subject = newSubject(kind);
      await s.verify(subject, address);
      assert.equal(provider(await s.resolve({ subject, address, providerVouches })), null, kind);
    }
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
    await gotIn({ subject: newSubject(), address });
  });

  it('waits on while the service signed in to isn\'t one it opens', async () => {
    const [address, subject] = [newAddress(), newSubject()];
    const invite = await s.awaitAddress(address);
    for (const audience of [RECIPES, UNKNOWN]) assert.equal(provider(await s.resolve({ subject, address, audience })), null);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
    await gotIn({ subject, address });
  });
});

describe('a known sign-in', () => {
  it('gets in as itself whatever address it brings, and says when that one isn\'t verified', async () => {
    const { id, subject } = await s.newPerson();
    const cases: [Omit<SignInArguments, 'subject'>, boolean][] = [
      [{}, false], [{ providerVouches: false, address: newAddress() }, true], [{ address: null }, false],
      [{ address: null, providerVouches: false }, false], [{ address: 'nonsense', providerVouches: false }, false],
      [{ address: (await s.newPerson()).address }, false], [{ address: (await s.newPerson()).address, providerVouches: false }, true],
    ];
    for (const [rest, unverified] of cases) {
      const answer = await gotIn({ subject, ...rest });
      assert.deepEqual([await s.personWith(answer.signIn.userId), answer.addressUnverified], [id, unverified], JSON.stringify(rest));
    }
  });

  // @spec(entities.person-address.rules.verified-first)
  it('makes a new verified address the person\'s, and keeps the earlier one', async () => {
    const { id, subject, address } = await s.newPerson();
    const next = newAddress();
    await gotIn({ subject, address: next.toUpperCase() });
    assert.deepEqual(await s.addressesOf(id), [[address, 'HELD'], [next, 'HELD']]);
    assert.equal((await s.methodsOf(id))[0].verifiedAddress, next);
  });

  it('changes no address when the one it brings isn\'t verified or isn\'t in the form of one', async () => {
    const { subject } = await s.newPerson();
    const before = await s.everything();
    for (const rest of [{ address: newAddress(), providerVouches: false }, { address: 'nonsense' }, { address: null }]) {
      await gotIn({ subject, ...rest });
    }
    assert.deepEqual(await s.everything(), before);
  });

  it('gets in with another person\'s address, which stays theirs', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    assert.equal(await whoIs({ subject: one.subject, address: two.address }), one.id);
    assert.deepEqual(await s.addressesOf(one.id), [[one.address, 'HELD']]);
    assert.deepEqual(await s.addressesOf(two.id), [[two.address, 'HELD']]);
    // What it last brought is kept, though it is another's.
    assert.equal((await s.methodsOf(one.id))[0].verifiedAddress, two.address);
  });

  it('changes nothing where it is refused', async () => {
    const { subject } = await s.newPerson();
    const before = await s.everything();
    for (const address of [newAddress(), null]) {
      assert.equal(provider(await s.resolve({ subject, address, audience: RECIPES })), null);
    }
    assert.deepEqual(await s.everything(), before);
  });

  it('counts an address as verified once a message of ours verified it for this sign-in', async () => {
    const { id } = await s.newPerson();
    const added = await s.addWay(id);
    const [address, subject] = [newAddress(), added.subject];
    assert.equal((await gotIn({ subject, address, providerVouches: false })).addressUnverified, true);
    await s.verify(subject, address);
    assert.equal((await gotIn({ subject, address: address.toUpperCase(), providerVouches: false })).addressUnverified, false);
    assert.ok((await s.addressesOf(id)).some(([each]) => each === address));
  });
});

describe('an address the owner added, brought by someone who is let in', () => {
  it('gives them what it opens, keeping the role they have, and makes no new person', async () => {
    const { id, subject } = await s.newPerson();
    const address = newAddress();
    const invite = await s.awaitAddress(address, [{ service: s.wishlist.id, role: 'ADMIN' }, { service: s.recipes.id, role: 'ADMIN' }]);
    const people = await s.all('people');
    assert.equal(await whoIs({ subject, address }), id);
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'MEMBER'], [s.recipes.id, 'ADMIN']].sort());
    assert.equal((await s.get('invite', invite.id)).usedBy, id);
    assert.ok((await s.addressesOf(id)).some(([each]) => each === address));
    assert.equal((await s.all('people')).length, people.length);
  });

  it('is used at whichever service they next sign in to that they can then use', async () => {
    for (const audience of [WISHLIST, RECIPES]) {
      const { id, subject } = await s.newPerson();
      const address = newAddress();
      const invite = await s.awaitAddress(address, s.toRecipes);
      assert.equal(await whoIs({ subject, address, audience }), id);
      assert.equal(await s.inviteStatus(invite.id), 'USED');
      assert.equal(await whoIs({ subject, audience: RECIPES }), id);
    }
  });

  it('is used for someone who can use no service but isn\'t removed', async () => {
    const { id, subject } = await s.newPerson();
    const [access] = await s.all('serviceAccesses', { person: id });
    await s.owner('removeServiceAccess', { id: access.id });
    const address = newAddress();
    await s.awaitAddress(address, s.toRecipes);
    assert.equal(await whoIs({ subject, address, audience: RECIPES }), id);
  });

  it('waits on where the sign-in is refused even so', async () => {
    const { subject } = await s.newPerson();
    const address = newAddress();
    const invite = await s.awaitAddress(address, s.toRecipes);
    const before = await s.everything();
    assert.equal(provider(await s.resolve({ subject, address, audience: UNKNOWN })), null);
    assert.deepEqual(await s.everything(), before);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });

  it('waits on when it isn\'t verified, and the person gets in', async () => {
    const { subject } = await s.newPerson();
    const address = newAddress();
    const invite = await s.awaitAddress(address, s.toRecipes);
    await gotIn({ subject, address, providerVouches: false });
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });

  // @spec(entities.invite.rules.address-ends-waiting)
  it('withdraws the invite when it becomes theirs by a sign-in that couldn\'t use it', async () => {
    const byOtherWay = await s.newPerson();
    const added = await s.addWay(byOtherWay.id);
    const byMessage = await s.newPerson();
    for (const [person, signIn] of [
      [byOtherWay, { subject: added.subject }],
      [byMessage, { subject: byMessage.subject, providerVouches: false }],
    ] as const) {
      const address = newAddress();
      const invite = await s.awaitAddress(address, s.toRecipes);
      await s.verify(signIn.subject, address);
      assert.equal(await whoIs({ ...signIn, address }), person.id);
      assert.equal(await s.inviteStatus(invite.id), 'WITHDRAWN');
      assert.ok((await s.addressesOf(person.id)).some(([each]) => each === address));
      assert.equal(refusal(await s.resolve({ subject: person.subject, audience: RECIPES })), 'InviteNeeded');
    }
  });
});

// @spec(entities.invite.rules.readmits-nobody)
describe('a removed person', () => {
  it('is refused like anyone, whatever address they bring, and nothing says they were removed', async () => {
    const { id, subject, address } = await s.newPerson();
    const awaited = newAddress();
    const invite = await s.awaitAddress(awaited, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    await s.remove(id);
    const before = await s.everything();
    const never = await s.resolve({ subject: newSubject(), address: newAddress() });
    for (const each of [address, awaited, newAddress(), null]) {
      assert.deepEqual(await s.resolve({ subject, address: each }), never, String(each));
    }
    assert.deepEqual(await s.resolve({ subject, providerVouches: false }), never);
    assert.deepEqual(await s.everything(), before);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');

    // Let back in by the owner, they are one who is let in again.
    await s.letIn(id);
    assert.equal(await whoIs({ subject, address: awaited }), id);
    assert.equal(await s.inviteStatus(invite.id), 'USED');
  });
});

// @spec(entities.person.definitions.provider-for-address)
describe('a new sign-in with an address that is some person\'s', () => {
  it('never becomes a person or a way to sign in, and is told how that person signs in', async () => {
    const { address } = await s.newPerson();
    const before = await s.everything();
    for (const signIn of [{ subject: newSubject() }, { subject: newSubject('oauth2|discord') }, { subject: newSubject(), audience: UNKNOWN }]) {
      assert.equal(provider(await s.resolve({ ...signIn, address: address.toUpperCase() })), 'google-oauth2');
    }
    const verified = { subject: newSubject('auth0'), address };
    await s.verify(verified.subject, address);
    assert.equal(provider(await s.resolve(verified)), 'google-oauth2');
    assert.deepEqual(await s.everything(), before);
  });

  it('is told the same when that person was removed', async () => {
    const { id, address } = await s.newPerson();
    const subject = newSubject();
    const before = await s.resolve({ subject, address });
    await s.remove(id);
    assert.deepEqual(await s.resolve({ subject, address }), before);
  });

  it('is told of the first way added that brought the address, else the first active one', async () => {
    const { id, subject, address } = await s.newPerson();
    const discord = await s.addWay(id, { address });
    const told = async (which = address) => provider(await s.resolve({ subject: newSubject(), address: which }));
    assert.equal(await told(), 'google-oauth2');

    const second = newAddress();
    await gotIn({ subject, address: second });
    assert.equal(await told(), 'oauth2|discord');
    assert.equal(await told(second), 'google-oauth2');

    await gotIn({ ...discord, address: newAddress() });
    assert.equal(await told(), 'google-oauth2');

    const [google] = await s.methodsOf(id);
    await s.owner('endSignInMethod', { id: google.id });
    assert.equal(await told(), 'oauth2|discord');
    assert.equal(await told(second), 'oauth2|discord');
  });
});

// @spec(entities.invite.rules.not-for-last-holder)
describe('an address that was let go of', () => {
  /** Somebody who had the address and is removed. */
  const formerHolder = async () => {
    const person = await s.newPerson();
    await s.letGo(person.id, person.address);
    return person;
  };

  it('is nobody\'s: a new sign-in isn\'t told of an account, and can become another person with it', async () => {
    const { address, id } = await formerHolder();
    assert.equal(provider(await s.resolve({ subject: newSubject(), address })), null);
    await s.awaitAddress(address);
    const other = await whoIs({ subject: newSubject(), address });
    assert.notEqual(other, id);
    assert.deepEqual(await s.addressesOf(other), [[address, 'HELD']]);
  });

  it('goes back to its holder, once let in again, at their next sign-in that has it verified', async () => {
    const { id, subject, address } = await formerHolder();
    assert.equal(provider(await s.resolve({ subject, address })), null);
    await s.letIn(id);
    await gotIn({ subject, address, providerVouches: false });
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO']]);
    await gotIn({ subject, address });
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO'], [address, 'HELD']]);
  });

  it('is left for somebody else while an invite waits for it: the holder gets in without it', async () => {
    const { id, subject, address } = await formerHolder();
    const invite = await s.awaitAddress(address, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const removed = await s.everything();
    assert.equal(provider(await s.resolve({ subject, address })), null);
    assert.deepEqual(await s.everything(), removed);

    await s.letIn(id);
    const discord = await s.addWay(id);
    for (const signIn of [{ subject }, discord]) {
      const answer = await gotIn({ ...signIn, address });
      assert.deepEqual([await s.personWith(answer.signIn.userId), answer.addressUnverified], [id, false]);
    }
    assert.equal(provider(await s.resolve({ subject, address, audience: RECIPES })), null);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
    // Only the added way's own address became theirs.
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO'], [ownAddress(discord.subject), 'HELD']]);
    assert.notEqual(await whoIs({ subject: newSubject(), address }), id);
  });

  it('is left alike by an earlier holder, after a later one let it go too', async () => {
    const { id: first, subject, address } = await formerHolder();
    const later = await s.newPerson({ address });
    await s.letGo(later.id, address);
    const invite = await s.awaitAddress(address, s.toRecipes);
    for (const [id, each] of [[first, subject], [later.id, later.subject]] as const) {
      await s.letIn(id);
      assert.equal(provider(await s.resolve({ subject: each, address, audience: RECIPES })), null);
      await gotIn({ subject: each, address });
    }
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });

  it('can be used by someone let in who never had it', async () => {
    const { address } = await formerHolder();
    const other = await s.newPerson();
    await s.awaitAddress(address, s.toRecipes);
    assert.equal(await whoIs({ subject: other.subject, address, audience: RECIPES }), other.id);
    assert.ok((await s.addressesOf(other.id)).some(([each]) => each === address));
  });
});

// @spec(entities.sign-in-method.identity)
describe('a sign-in', () => {
  it('is told apart by its issuer and subject, character for character', async () => {
    const { subject } = await s.newPerson({ subject: newSubject('Kind') });
    await gotIn({ subject });
    for (const other of [{ subject: subject.toLowerCase() }, { subject, issuer: 'https://other.example.org/' }]) {
      assert.equal(provider(await s.resolve({ address: newAddress(), ...other })), null);
    }
  });

  it('has for provider what its subject starts with', async () => {
    const n = newId();
    const kinds = [
      [`google-oauth2|${n}`, 'google-oauth2'], [`oauth2|discord|${n}`, 'oauth2|discord'], [`oauth2|${n}`, 'oauth2'],
      [`oauth2||${n}`, 'oauth2'], [`oauth2|${n}|`, 'oauth2'], [`waad|x|${n}`, 'waad'],
    ] as const;
    for (const [subject, kind] of kinds) {
      const { id } = await s.newPerson({ subject });
      assert.equal((await s.methodsOf(id))[0].provider, kind, subject);
    }
  });

  it('gets the same ID at every service, and its role in each', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id, role: 'ADMIN' }, { service: s.recipes.id }]);
    for (const [audience, role] of [[WISHLIST, 'ADMIN'], [RECIPES, 'MEMBER']] as const) {
      const { signIn } = await gotIn({ subject, audience });
      assert.deepEqual([await s.personWith(signIn.userId), signIn.role], [id, role]);
    }
  });
});

describe('what the Action sends', () => {
  const operations = [['resolveSignIn', {}], ['useSignInCode', { code: 'x' }]] as const;

  it('is bad input when the audience, issuer or subject breaks its format', async () => {
    const bad = [
      { audience: '' }, { audience: 'a b' }, { audience: 'a'.repeat(501) }, { issuer: '' }, { issuer: 'a'.repeat(501) },
      { subject: '' }, { subject: 'nobar' }, { subject: '|1' }, { subject: 'google-oauth2|' }, { subject: `a|${'1'.repeat(499)}` },
    ];
    for (const [operation, extra] of operations) {
      for (const change of bad) {
        const args = { ...signInArguments({ subject: newSubject() }), ...extra, ...change };
        assert.equal((await membership.call('action', operation, args)).code, BAD_INPUT, `${operation} ${JSON.stringify(change)}`);
      }
    }
  });

  it('is taken at the limits', async () => {
    const limits = { audience: 'a'.repeat(500), issuer: 'i'.repeat(500), subject: `a|${'1'.repeat(498)}`, address: newAddress() };
    assert.equal(provider(await s.resolve(limits)), null);
  });

  it('counts an address that isn\'t in the form of one as left out', async () => {
    const forms = ['nobody', '@x', 'x@', 'a@b@c', 'a b@example.org', `${'a'.repeat(243)}@example.org`, 'a\u200d@example.org'];
    const { subject } = await s.newPerson();
    for (const address of forms) {
      assert.equal(refusal(await s.resolve({ subject: newSubject(), address })), 'VerifiedAddressNeeded', JSON.stringify(address));
      assert.equal((await gotIn({ subject, address, providerVouches: false })).addressUnverified, false, JSON.stringify(address));
    }
  });

  it('takes no idempotency key', async () => {
    for (const [operation, extra] of operations) {
      const args = { ...signInArguments({ subject: newSubject(), address: ownAddress('x|1') }), ...extra, idempotencyKey: 'again' };
      assert.equal((await membership.call('action', operation, args)).code, BAD_INPUT, operation);
    }
  });
});
