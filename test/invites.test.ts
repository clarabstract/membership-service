// Making and ending invites. What a sign-in does with one is in sign-in.test.ts and sign-in-codes.test.ts.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  assertNow, BAD_INPUT, DAY, newAddress, newId, newSubject, refusal, setUp, WISHLIST, withEmptyDirectory, worked, type Scenario,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const addByAddress = (address: string, args: object = {}) =>
  membership.call('owner', 'addPersonByAddress', { address, services: s.toWishlist, ...args });
const createCode = (args: object = {}) =>
  membership.call('owner', 'createInviteCode', { intendedFor: 'Rook', services: s.toWishlist, ...args });
/** What an invite opens, as pairs of service and role. */
const opens = async (invite: string) => (await s.all('invitedServices', { invite })).map((item) => [item.service, item.role]).sort();

// @spec(entities.invite.rules.code-hard-to-guess)
describe('making an invite code', () => {
  it('shows a code once, for an invite that waits 30 days and opens what was chosen', async () => {
    const answer = await s.makeCode([{ service: s.wishlist.id }, { service: s.recipes.id, role: 'ADMIN' }], ' Rook from work ');
    const { invite, code } = answer;
    assert.equal(answer.replacedInvite, null);
    assert.deepEqual(invite, {
      id: invite.id, intendedFor: 'Rook from work', wayIn: 'CODE', status: 'WAITING', services: invite.services, personId: null,
      madeAt: invite.madeAt, lapsesAt: invite.lapsesAt, usedBy: null, usedAt: null,
    });
    assertNow(invite.madeAt);
    assert.equal(Date.parse(invite.lapsesAt) - Date.parse(invite.madeAt), 30 * DAY);
    assert.deepEqual(await s.get('invite', invite.id), invite);
    assert.deepEqual(await opens(invite.id), [[s.wishlist.id, 'MEMBER'], [s.recipes.id, 'ADMIN']].sort());
    assert.equal(invite.services.length, 2);
    // 60 random bits need 12 characters where capitals don't matter.
    assert.ok(code.replaceAll(/[- ]/g, '').length >= 12, code);
    assert.notEqual(code, (await s.makeCode()).code);
  });

  it('takes any label: an address in it is only text, and lets nobody in by address', async () => {
    const taken = (await s.newPerson()).address;
    for (const address of [taken, newAddress()]) {
      const { invite } = await s.makeCode(s.toWishlist, address);
      assert.equal(invite.wayIn, 'CODE');
    }
    const address = newAddress();
    const { invite, code } = await s.makeCode(s.toWishlist, address);
    assert.equal(refusal(await s.resolve({ subject: newSubject(), address })), 'InviteNeeded');
    // It isn't compared with who types the code.
    worked(await s.useCode({ subject: newSubject() }, code));
    assert.equal(await s.inviteStatus(invite.id), 'USED');
  });

  it('refuses a label that breaks the format of a name', async () => {
    for (const intendedFor of ['', '  ', 'a\nb', 'a\u202eb', 'x'.repeat(65)]) {
      assert.equal((await createCode({ intendedFor })).code, BAD_INPUT, JSON.stringify(intendedFor));
    }
  });

  it('takes no idempotency key', async () => {
    assert.equal((await createCode({ idempotencyKey: 'again' })).code, BAD_INPUT);
  });
});

// @spec(entities.invite.identity)
describe('a second code', () => {
  it('takes the place of the first when the label and the services are the same, whatever the roles', async () => {
    const [wishlist, recipes] = [s.wishlist.id, s.recipes.id];
    const first = await s.makeCode([{ service: wishlist }, { service: recipes }], 'Ann');
    const second = await s.makeCode([{ service: recipes, role: 'ADMIN' }, { service: wishlist }], ' Ann ');
    const replaced = await s.get('invite', first.invite.id);
    assert.equal(replaced.status, 'WITHDRAWN');
    assert.deepEqual(second.replacedInvite, replaced);
    assert.equal(refusal(await s.useCode({ subject: newSubject() }, first.code)), 'CodeRefused');
    worked(await s.useCode({ subject: newSubject() }, second.code));
  });

  it('leaves the first when the label or the services differ', async () => {
    const both = [{ service: s.wishlist.id }, { service: s.recipes.id }];
    const first = await s.makeCode(both, 'Ben');
    for (const [services, label] of [[s.toWishlist, 'Ben'], [s.toRecipes, 'Ben'], [both, 'Ben from work']] as const) {
      assert.equal((await s.makeCode([...services], label)).replacedInvite, null);
    }
    assert.equal(await s.inviteStatus(first.invite.id), 'WAITING');
  });

  it('replaces none that no longer waits', async () => {
    const used = await s.makeCode(s.toWishlist, 'Cas');
    worked(await s.useCode({ subject: newSubject() }, used.code));
    const lapsed = await s.makeCode(s.toWishlist, 'Cas');
    assert.equal(lapsed.replacedInvite, null);
    await membership.lapse('invite', lapsed.invite.id);
    const withdrawn = await s.makeCode(s.toWishlist, 'Cas');
    assert.equal(withdrawn.replacedInvite, null);
    await s.owner('withdrawInvite', { id: withdrawn.invite.id });
    assert.equal((await s.makeCode(s.toWishlist, 'Cas')).replacedInvite, null);
    assert.deepEqual(
      [await s.inviteStatus(used.invite.id), await s.inviteStatus(lapsed.invite.id)], ['USED', 'LAPSED']);
  });

  it('never replaces an invite by address', async () => {
    const address = newAddress();
    const awaited = await s.awaitAddress(address);
    assert.equal((await s.makeCode(s.toWishlist, address)).replacedInvite, null);
    assert.equal(await s.inviteStatus(awaited.id), 'WAITING');
  });
});

// @spec(entities.person-address.identity)
describe('adding a person by address', () => {
  it('makes an invite that waits 30 days for the address in lower case', async () => {
    const address = newAddress();
    const invite = await s.awaitAddress(address.toUpperCase(), [{ service: s.wishlist.id, role: 'ADMIN' }]);
    assert.deepEqual(invite, {
      id: invite.id, intendedFor: address, wayIn: 'ADDRESS', status: 'WAITING', services: invite.services, personId: null,
      madeAt: invite.madeAt, lapsesAt: invite.lapsesAt, usedBy: null, usedAt: null,
    });
    assertNow(invite.madeAt);
    assert.equal(Date.parse(invite.lapsesAt) - Date.parse(invite.madeAt), 30 * DAY);
    assert.deepEqual(await opens(invite.id), [[s.wishlist.id, 'ADMIN']]);
    assert.equal((await s.awaitAddress('\u00c4NN@EXAMPLE.ORG')).intendedFor, '\u00e4nn@example.org');
  });

  it('takes an address of up to 254 characters with one @ and something on both sides', async () => {
    worked(await addByAddress(`${'a'.repeat(242)}@example.org`));
    const bad = [
      '', 'nobody', '@example.org', 'ann@', 'ann@@example.org', 'a@b@c', `${'a'.repeat(243)}@example.org`, ' ann@example.org',
      'ann@example.org ', 'an n@example.org', 'ann\n@example.org', 'ann\u0000@example.org', 'ann\ud800@example.org',
      'ann\u200e@example.org', 'ann\u202e@example.org', 'ann\u200b@example.org', 'ann\u3164@example.org',
      'ann\u200d@example.org', 'ann\u200c@example.org', 'ann\ufe0f@example.org',
    ];
    for (const address of bad) assert.equal((await addByAddress(address)).code, BAD_INPUT, JSON.stringify(address));
  });

  it('can wait only once for one address, however it is capitalised', async () => {
    const address = newAddress();
    const invite = await s.awaitAddress(address);
    const again = await addByAddress(address.toUpperCase(), { services: s.toRecipes });
    assert.equal(refusal(again), 'AddressAlreadyWaiting');
    assert.deepEqual(again.error.invite, invite);
  });

  it('tells addresses apart by dots, plus tags, a last dot and how a letter is written', async () => {
    const name = `jos\u00e9${newId()}`;
    for (const address of [`${name}@example.org`, `${name}.@example.org`, `${name}+x@example.org`, `${name}@example.org.`, `${name.normalize('NFD')}@example.org`]) {
      worked(await addByAddress(address));
    }
  });

  it('can be made again once the last one was withdrawn or lapsed', async () => {
    const address = newAddress();
    await s.owner('withdrawInvite', { id: (await s.awaitAddress(address)).id });
    await membership.lapse('invite', (await s.awaitAddress(address)).id);
    await s.awaitAddress(address);
  });

  // @spec(entities.person-address.rules.no-invite-while-held)
  it('is refused for an address that is somebody\'s, removed or not, and says whose', async () => {
    const { id, address } = await s.newPerson();
    for (const removed of [false, true]) {
      if (removed) await s.remove(id);
      const answer = await addByAddress(address.toUpperCase());
      assert.equal(refusal(answer), 'AddressTaken');
      assert.deepEqual(answer.error.person, await s.get('person', id));
    }
  });

  it('is refused for an address an earlier invite let somebody in with', async () => {
    const address = newAddress();
    await s.awaitAddress(address);
    worked(await s.resolve({ subject: newSubject(), address }));
    assert.equal(refusal(await addByAddress(address)), 'AddressTaken');
  });

  it('is made once when the same call is sent again with its idempotency key', async () => {
    const address = newAddress();
    const args = { idempotencyKey: newId() };
    assert.deepEqual(worked(await addByAddress(address, args)), worked(await addByAddress(address, args)));
  });
});

// @spec(entities.invited-service.rules.at-least-one)
describe('any invite', () => {
  const ways = [
    ['by code', (args: object) => createCode(args)],
    ['by address', (args: object) => addByAddress(newAddress(), args)],
  ] as const;

  for (const [way, make] of ways) {
    it(`${way} needs at least one service, each once, and each known`, async () => {
      const before = await s.everything();
      const one = { service: s.wishlist.id };
      for (const services of [[], [one, one], [one, { ...one, role: 'ADMIN' }], [{ ...one, role: 'OWNER' }], [{ service: 'wishlist' }]]) {
        assert.equal((await make({ services })).code, BAD_INPUT, JSON.stringify(services));
      }
      for (const services of [[{ service: newId() }], [one, { service: newId() }], [{ service: s.tenancyGroup.id }]]) {
        assert.equal(refusal(await make({ services })), 'NotFound', JSON.stringify(services));
      }
      assert.deepEqual(await s.everything(), before);
    });
  }

  // @spec(entities.invite.rules.group-first)
  it('is refused until there is a tenancy group', () =>
    withEmptyDirectory(async ({ membership, action, all }) => {
      const { service } = await action('makeServiceKnown', { name: 'Wishlist', audience: WISHLIST });
      const services = [{ service: service.id }];
      const code = await membership.call('owner', 'createInviteCode', { intendedFor: 'Rook', services });
      const address = await membership.call('owner', 'addPersonByAddress', { address: newAddress(), services });
      assert.deepEqual([refusal(code), refusal(address)], ['TenancyGroupNeeded', 'TenancyGroupNeeded']);
      assert.deepEqual(await all('invites'), []);
    }));
});

describe('withdrawing an invite', () => {
  it('ends it at once, and it stays on the list', async () => {
    const { invite, code } = await s.makeCode();
    const answer = await s.owner('withdrawInvite', { id: invite.id });
    assert.deepEqual(answer, { invite: { ...invite, status: 'WITHDRAWN' }, errors: [] });
    assert.deepEqual(await s.get('invite', invite.id), answer.invite);
    assert.equal(refusal(await s.useCode({ subject: newSubject() }, code)), 'CodeRefused');
    const address = newAddress();
    await s.owner('withdrawInvite', { id: (await s.awaitAddress(address)).id });
    assert.equal(refusal(await s.resolve({ subject: newSubject(), address })), 'InviteNeeded');
  });

  it('is refused for one that was used, withdrawn or has lapsed, and shows it', async () => {
    const used = (await s.newPerson()).invite.id;
    const withdrawn = (await s.makeCode()).invite.id;
    await s.owner('withdrawInvite', { id: withdrawn });
    const lapsed = (await s.makeCode()).invite.id;
    await membership.lapse('invite', lapsed);
    for (const id of [used, withdrawn, lapsed]) {
      const invite = await s.get('invite', id);
      const answer = await membership.call('owner', 'withdrawInvite', { id });
      assert.equal(refusal(answer), 'InviteNotWaiting');
      assert.deepEqual(answer.error.invite, invite);
    }
    assert.equal(refusal(await membership.call('owner', 'withdrawInvite', { id: newId() })), 'NotFound');
  });
});

// @spec(entities.person.rules.own-id)
describe('a person ID that a service already uses', () => {
  const add = (personId: string, address = newAddress()) => addByAddress(address, { personId });

  it('becomes the ID of the person who signs in with the address', async () => {
    const [personId, address] = [newId(), newAddress()];
    assert.equal(worked(await add(personId, address)).invite.personId, personId);
    assert.equal(worked(await s.resolve({ subject: newSubject(), address })).signIn.userId, personId);
    assert.equal((await s.get('person', personId)).name, address);
  });

  it('is refused in any other form', async () => {
    for (const personId of ['rook', '', newId().slice(1), '123e4567-e89b-12d3-a456-426614174000']) {
      assert.equal((await add(personId)).code, BAD_INPUT, personId);
    }
  });

  it('is refused when a person here has it, removed or not', async () => {
    const { id } = await s.newPerson();
    assert.equal(refusal(await add(id)), 'PersonIdTaken');
    await s.remove(id);
    assert.equal(refusal(await add(id)), 'PersonIdTaken');
  });

  it('is promised by one waiting invite at a time, and free again when that one ends unused', async () => {
    const personId = newId();
    const first = worked(await add(personId)).invite;
    assert.equal(refusal(await add(personId)), 'PersonIdTaken');
    await s.owner('withdrawInvite', { id: first.id });
    await membership.lapse('invite', worked(await add(personId)).invite.id);
    worked(await add(personId));
  });

  it('goes unused when the Google account is somebody\'s already', async () => {
    const { id, subject } = await s.newPerson();
    const [personId, address] = [newId(), newAddress()];
    worked(await add(personId, address));
    assert.equal(worked(await s.resolve({ subject, address })).signIn.userId, id);
    assert.equal(refusal(await membership.call('owner', 'person', { id: personId })), 'NotFound');
  });
});
