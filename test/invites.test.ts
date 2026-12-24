import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import { ISSUER, newAddress, newSubject, RECIPES, refusal, setUp, WISHLIST, worked, type Scenario } from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const peopleCount = async () => Number((await membership.asLogin((tx) => tx`select count(*) as n from person`))[0]!.n);

// @spec(framework-runtime:requirements.memberships.invited-people-only)
describe('a code', () => {
  it('lets in whoever types it, as a new person in the group and the service it opens', async () => {
    const subject = newSubject('auth0');
    const { code, invite } = await s.makeCode([{ service: s.wishlist.id, role: 'ADMIN' }]);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
    const { signIn } = worked(await s.useCode({ subject }, code));
    assert.deepEqual(signIn, {
      userId: signIn.userId,
      role: 'ADMIN',
      defaultTenancyGroupId: s.tenancyGroup.id,
      tenancyGroups: [{ tenancyGroupId: s.tenancyGroup.id, name: 'Home' }],
    });
    assert.deepEqual(worked(await s.resolve({ subject })).signIn, signIn);
    assert.equal((await s.owner('invite', { id: invite.id })).status, 'USED');
    assert.equal((await s.owner('person', { id: signIn.userId })).name, 'Rook from work');
  });

  it('gives the role MEMBER when the owner says none', async () => {
    const { code, invite } = await s.makeCode();
    assert.deepEqual(invite.adminServices, []);
    assert.equal(worked(await s.useCode({ subject: newSubject() }, code)).signIn.role, 'MEMBER');
  });

  it('is typed forgivingly', async () => {
    for (const change of [
      (code: string) => code.toLowerCase(),
      (code: string) => code.replaceAll('-', ''),
      (code: string) => ` ${code.replaceAll('-', ' – ')}\n`,
      (code: string) => code.replaceAll('0', 'o').replaceAll('1', 'l'),
    ]) {
      const { code } = await s.makeCode();
      worked(await s.useCode({ subject: newSubject() }, change(code)));
    }
  });

  it('gets the same refusal whatever is wrong with it, and nobody is made a person', async () => {
    const used = await s.makeCode();
    worked(await s.useCode({ subject: newSubject() }, used.code));
    const lapsed = await s.makeCode();
    await membership.lapse('invite', lapsed.invite.id);
    const withdrawn = await s.makeCode();
    await s.owner('withdrawInvite', { id: withdrawn.invite.id });
    const elsewhere = await s.makeCode([{ service: s.recipes.id }]);
    const before = await peopleCount();
    const refusals = [];
    for (const code of [used.code, lapsed.code, withdrawn.code, elsewhere.code, '0000-0000-0000-0000', 'nonsense', '', 'U'.repeat(16)]) {
      refusals.push(await s.useCode({ subject: newSubject() }, code));
    }
    refusals.push(await s.useCode({ subject: newSubject(), audience: 'https://unknown.example.org/mcp' }, (await s.makeCode()).code));
    for (const answer of refusals) assert.deepEqual(answer, refusals[0]);
    assert.equal(refusal(refusals[0]!), 'CodeRefused');
    assert.equal(await peopleCount(), before);
    assert.equal((await s.owner('invite', { id: elsewhere.invite.id })).status, 'WAITING');
    assert.equal((await s.owner('invite', { id: lapsed.invite.id })).status, 'LAPSED');
  });

  it('lets in exactly one of many who use it at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      const { code } = await s.makeCode();
      const before = await peopleCount();
      const answers = await Promise.all(Array.from({ length: 8 }, () => s.useCode({ subject: newSubject() }, code)));
      assert.equal(answers.filter((answer) => answer.result !== undefined).length, 1);
      assert.equal(answers.filter((answer) => refusal(answer) === 'CodeRefused').length, 7);
      assert.equal(await peopleCount(), before + 1);
    }
  });

  it('makes one person when one sign-in uses it several times at once', async () => {
    const { code } = await s.makeCode();
    const subject = newSubject();
    const answers = await Promise.all(Array.from({ length: 6 }, () => s.useCode({ subject }, code)));
    assert.equal(new Set(answers.map((answer) => worked(answer).signIn.userId)).size, 1);
  });

  it('is left unused by someone who can use the service already', async () => {
    const { id, subject } = await s.newPerson();
    const { code, invite } = await s.makeCode();
    assert.equal(worked(await s.useCode({ subject }, code)).signIn.userId, id);
    assert.equal((await s.owner('invite', { id: invite.id })).status, 'WAITING');
  });
});

// @spec(framework-runtime:requirements.memberships.invited-people-only)
describe('an awaited address', () => {
  it('lets in the sign-in that has it, with nothing to type, once', async () => {
    const address = newAddress();
    const invite = await s.awaitAddress(`  ${address.toUpperCase()} `);
    assert.equal(invite.intendedFor, address);
    const [first, second] = [newSubject(), newSubject()];
    const { signIn } = worked(await s.resolve({ subject: first, email: address, verifiedEmail: address }));
    assert.equal(refusal(await s.resolve({ subject: second, email: address })), 'InviteNeeded');
    // From then on the address doesn't matter.
    assert.equal(worked(await s.resolve({ subject: first, email: newAddress() })).signIn.userId, signIn.userId);
    assert.equal(worked(await s.resolve({ subject: first })).signIn.userId, signIn.userId);
  });

  it('lets nobody in by `verifiedEmail` alone, or by an address that only looks alike', async () => {
    const address = newAddress();
    await s.awaitAddress(address);
    assert.equal(refusal(await s.resolve({ subject: newSubject('auth0'), verifiedEmail: address })), 'InviteNeeded');
    for (const other of [address.replace('person', 'per.son'), address.replace('@', '+x@'), `x${address}`]) {
      assert.equal(refusal(await s.resolve({ subject: newSubject(), email: other })), 'InviteNeeded');
    }
  });

  it('stops working when it lapses or is withdrawn', async () => {
    const ends = [(id: string) => membership.lapse('invite', id), (id: string) => s.owner('withdrawInvite', { id })];
    for (const end of ends) {
      const address = newAddress();
      const invite = await s.awaitAddress(address);
      await end(invite.id);
      assert.equal(refusal(await s.resolve({ subject: newSubject(), email: address })), 'InviteNeeded');
      // The same address can be added again.
      await s.awaitAddress(address);
      worked(await s.resolve({ subject: newSubject(), email: address }));
    }
  });

  it('lets in one of several sign-ins at the same moment', async () => {
    const address = newAddress();
    await s.awaitAddress(address);
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => s.resolve({ subject: newSubject(), email: address, verifiedEmail: address })));
    assert.equal(answers.filter((answer) => answer.result !== undefined).length, 1);
    assert.ok(answers.every((answer) => answer.result !== undefined || refusal(answer) === 'InviteNeeded'));
  });

  it('waits on when the service signed in to is another', async () => {
    const address = newAddress();
    const invite = await s.awaitAddress(address);
    const subject = newSubject();
    assert.equal(refusal(await s.resolve({ subject, email: address, audience: RECIPES })), 'InviteNeeded');
    assert.equal((await s.owner('invite', { id: invite.id })).status, 'WAITING');
    worked(await s.resolve({ subject, email: address }));
  });

  it('can wait only once', async () => {
    const address = newAddress();
    const invite = await s.awaitAddress(address);
    const again = await membership.call('owner', 'addPersonByAddress', { address, services: [{ service: s.wishlist.id }] });
    assert.equal(refusal(again), 'AddressAlreadyWaiting');
    assert.equal(again.error.invite.id, invite.id);
  });
});

// @spec(framework-runtime:requirements.memberships.one-sign-in)
describe('a second service', () => {
  it('is added to the same person by a code', async () => {
    const { id, subject } = await s.newPerson();
    assert.equal(refusal(await s.resolve({ subject, audience: RECIPES })), 'InviteNeeded');
    const { code } = await s.makeCode([{ service: s.recipes.id }]);
    const before = await peopleCount();
    const { signIn } = worked(await s.useCode({ subject, audience: RECIPES }, code));
    assert.equal(signIn.userId, id);
    assert.equal(signIn.tenancyGroups.length, 1);
    assert.equal(await peopleCount(), before);
    assert.equal(worked(await s.resolve({ subject })).signIn.userId, id);
  });

  it('is added to the same person by their address, whichever service they next sign in to', async () => {
    const { id, subject } = await s.newPerson();
    const address = newAddress();
    await s.awaitAddress(address, [{ service: s.recipes.id }]);
    worked(await s.resolve({ subject, email: address }));
    assert.equal(worked(await s.resolve({ subject, audience: RECIPES })).signIn.userId, id);
  });

  it('is added to the same person by the owner, with a role of its own', async () => {
    const { id, subject } = await s.newPerson();
    const { serviceAccess } = await s.owner('allowService', { person: id, service: s.recipes.id, role: 'ADMIN' });
    const roles = async () =>
      Promise.all([WISHLIST, RECIPES].map(async (audience) => worked(await s.resolve({ subject, audience })).signIn.role));
    assert.deepEqual(await roles(), ['MEMBER', 'ADMIN']);
    // Again changes nothing, but a change of role does.
    assert.equal((await s.owner('allowService', { person: id, service: s.recipes.id })).serviceAccess.role, 'ADMIN');
    await s.owner('changeServiceRole', { id: serviceAccess.id, role: 'MEMBER' });
    assert.deepEqual(await roles(), ['MEMBER', 'MEMBER']);
  });

  it('leaves the role in a service the person already has', async () => {
    const { subject } = await s.newPerson();
    const { code } = await s.makeCode([{ service: s.recipes.id }, { service: s.wishlist.id, role: 'ADMIN' }]);
    worked(await s.useCode({ subject, audience: RECIPES }, code));
    assert.equal(worked(await s.resolve({ subject })).signIn.role, 'MEMBER');
  });
});

// @spec(entities.person.rules.own-id)
// @spec(entities.tenancy-group.rules.own-id)
describe('an ID that a service already uses', () => {
  const add = (personId: string, address = newAddress()) =>
    membership.call('owner', 'addPersonByAddress', {
      address, personId, services: [{ service: s.wishlist.id, role: 'ADMIN' }], tenancyGroup: s.tenancyGroup.id,
    });

  it('becomes the ID of the group and of the person who signs in with the address', async () => {
    const other = await startMembership(testServer());
    try {
      const [groupId, personId] = ['01k2p6x0m8f3yq4n7r5v9c1d2e', '01k2p6x0m8f3yq4n7r5v9c1d2f'];
      const { service } = worked(await other.call('owner', 'addService', { name: 'Wishlist', audience: WISHLIST }));
      assert.equal(worked(await other.call('owner', 'createTenancyGroup', { name: 'Home', id: groupId })).tenancyGroup.id, groupId);
      const address = newAddress();
      const { invite } = worked(await other.call('owner', 'addPersonByAddress', {
        address, personId, services: [{ service: service.id, role: 'ADMIN' }],
      }));
      assert.equal(invite.personId, personId);
      const signIn = { audience: WISHLIST, issuer: ISSUER, subject: newSubject(), email: address, verifiedEmail: address };
      const expected = { userId: personId, role: 'ADMIN', defaultTenancyGroupId: groupId, tenancyGroups: [{ tenancyGroupId: groupId, name: 'Home' }] };
      assert.deepEqual(worked(await other.call('action', 'resolveSignIn', signIn)).signIn, expected);
      assert.deepEqual(worked(await other.call('action', 'resolveSignIn', signIn)).signIn, expected);
      assert.equal(worked(await other.call('owner', 'person', { id: personId })).name, address);
    } finally {
      await other.close();
    }
  });

  it('is refused when it is taken or has the wrong form', async () => {
    const taken = await membership.call('owner', 'createTenancyGroup', { name: 'Twin', id: s.tenancyGroup.id });
    assert.equal(refusal(taken), 'TenancyGroupIdTaken');
    assert.equal((await membership.call('owner', 'createTenancyGroup', { name: 'Twin', id: 'home' })).code, -32602);
    assert.equal((await add('rook')).code, -32602);
    const { id } = await s.newPerson();
    assert.equal(refusal(await add(id)), 'PersonIdTaken');
    await s.owner('removePerson', { id });
    assert.equal(refusal(await add(id)), 'PersonIdTaken');
  });

  it('is promised by one waiting invite at a time, and free again when that one ends unused', async () => {
    const personId = '01k2p6x0m8f3yq4n7r5v9c1d2g';
    const answers = await Promise.all(Array.from({ length: 5 }, () => add(personId)));
    assert.equal(answers.filter((answer) => answer.result !== undefined).length, 1);
    assert.equal(answers.filter((answer) => refusal(answer) === 'PersonIdTaken').length, 4);
    const { invite } = answers.find((answer) => answer.result !== undefined)!.result;
    await s.owner('withdrawInvite', { id: invite.id });
    const second = worked(await add(personId)).invite;
    await membership.lapse('invite', second.id);
    const address = newAddress();
    worked(await add(personId, address));
    assert.equal(refusal(await add(personId, address)), 'AddressAlreadyWaiting');
    assert.equal(worked(await s.resolve({ subject: newSubject(), email: address })).signIn.userId, personId);
    assert.equal(refusal(await add(personId)), 'PersonIdTaken');
  });

  it('goes unused when the address turns out to be of someone who can sign in already', async () => {
    const { id, subject } = await s.newPerson();
    const address = newAddress();
    worked(await add('01k2p6x0m8f3yq4n7r5v9c1d2h', address));
    assert.equal(worked(await s.resolve({ subject, email: address })).signIn.userId, id);
  });
});

describe('making an invite', () => {
  const make = (args: object) =>
    membership.call('owner', 'createInviteCode', { intendedFor: 'Rook', services: [{ service: s.wishlist.id }], ...args });

  it('refuses what is wrong with it', async () => {
    assert.equal((await make({ services: [] })).code, -32602);
    assert.equal((await make({ services: [{ service: s.wishlist.id }, { service: s.wishlist.id }] })).code, -32602);
    assert.equal((await make({ intendedFor: ' ' })).code, -32602);
    assert.equal(refusal(await make({ services: [{ service: s.tenancyGroup.id }] })), 'NotFound');
    assert.equal(refusal(await make({ tenancyGroup: s.wishlist.id })), 'NotFound');
    const address = await membership.call('owner', 'addPersonByAddress', { address: 'nobody', services: [{ service: s.wishlist.id }] });
    assert.equal(address.code, -32602);
  });

  // @spec(entities.invite.rules.group-known)
  it('needs the tenancy group named when there are none or several', async () => {
    const other = await startMembership(testServer());
    try {
      const { service } = worked(await other.call('owner', 'addService', { name: 'Wishlist', audience: WISHLIST }));
      const args = { intendedFor: 'Rook', services: [{ service: service.id }] };
      assert.equal(refusal(await other.call('owner', 'createInviteCode', args)), 'TenancyGroupNotNamed');
      const { tenancyGroup } = worked(await other.call('owner', 'createTenancyGroup', { name: 'Home' }));
      assert.equal(worked(await other.call('owner', 'createInviteCode', args)).invite.tenancyGroup, tenancyGroup.id);
      worked(await other.call('owner', 'createTenancyGroup', { name: 'Home' }));
      assert.equal(refusal(await other.call('owner', 'createInviteCode', args)), 'TenancyGroupNotNamed');
      worked(await other.call('owner', 'createInviteCode', { ...args, tenancyGroup: tenancyGroup.id }));
    } finally {
      await other.close();
    }
  });

  it('lets it wait 30 days, and withdraws only one that waits', async () => {
    const { invite } = await s.makeCode();
    assert.equal(Date.parse(invite.lapsesAt) - Date.parse(invite.madeAt), 30 * 24 * 60 * 60 * 1000);
    await s.owner('withdrawInvite', { id: invite.id });
    assert.equal(refusal(await membership.call('owner', 'withdrawInvite', { id: invite.id })), 'InviteNotWaiting');
    assert.equal(refusal(await membership.call('owner', 'withdrawInvite', { id: s.wishlist.id })), 'NotFound');
  });
});
