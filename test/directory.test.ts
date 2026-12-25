import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type CallerName, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  BAD_INPUT, newAddress, newId, newSubject, NOT_ALLOWED, RECIPES, refusal, setUp, signInArguments, WISHLIST,
  withEmptyDirectory, worked, type Scenario,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const OWNER_OPERATIONS = [
  'service', 'services', 'tenancyGroup', 'tenancyGroups', 'person', 'people', 'personAddress', 'personAddresses',
  'signInMethod', 'signInMethods', 'membership', 'memberships', 'serviceAccess', 'serviceAccesses', 'invite', 'invites',
  'invitedService', 'invitedServices', 'accountCode', 'accountCodes', 'createTenancyGroup', 'renameTenancyGroup',
  'removeTenancyGroup', 'addPersonByAddress', 'createInviteCode', 'withdrawInvite', 'createAccountCode',
  'withdrawAccountCode', 'endSignInMethod', 'releaseAddress', 'renamePerson', 'allowService', 'changeServiceRole',
  'removeServiceAccess', 'removePerson',
];
const ACTION_OPERATIONS = ['makeServiceKnown', 'resolveSignIn', 'useSignInCode', 'recordVerifiedAddress'];

/** Names that break the format of a name, whatever they name. */
const BAD_NAMES = [
  '', '   ', 'a\nb', 'a\u2028b', 'a\u2029b', 'a\u0000b', 'a\tb', 'a\u0085b', 'a\ud800b', 'a\u200eb', 'a\u200fb', 'a\u061cb',
  'a\u202eb', 'a\u2066b', 'a\u200bb', 'a\u2060b', 'a\u00adb', 'a\u115fb', 'a\u1160b', 'a\u2800b', 'a\u3164b', 'a\uffa0b',
  '\u200d', '\ufe0f', 'x'.repeat(65), '🏠'.repeat(33),
];

describe('who may call what', () => {
  it('is the owner for the admin page\'s operations, the Action for its four, and nobody else for any', async () => {
    const allowed = async (caller: CallerName, operation: string) => (await membership.call(caller, operation)).code !== NOT_ALLOWED;
    for (const [operations, byOwner] of [[OWNER_OPERATIONS, true], [ACTION_OPERATIONS, false]] as const) {
      for (const operation of operations) {
        assert.equal(await allowed('owner', operation), byOwner, `owner, ${operation}`);
        assert.equal(await allowed('action', operation), !byOwner, `action, ${operation}`);
        assert.equal(await allowed('other', operation), false, `other, ${operation}`);
      }
    }
  });

  it('shows on the admin page: the owner gets a form for their operations and no other', async () => {
    const answer = await fetch(`${membership.address}/admin/description.json`, {
      headers: { Authorization: `Bearer ${await membership.token('owner')}` },
    });
    const { operations } = (await answer.json()) as { operations: { name: string }[] };
    assert.deepEqual(operations.map((operation) => operation.name).sort(), [...OWNER_OPERATIONS].sort());
  });

  it('serves the admin page', async () => {
    const answer = await fetch(`${membership.address}/admin`);
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type') ?? '', /text\/html/);
  });

  it('needs a token', async () => {
    for (const path of ['/jsonrpc', '/graphql']) {
      const answer = await fetch(`${membership.address}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.equal(answer.status, 401, path);
    }
  });

  it('offers nothing to a chat', async () => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${await membership.token('owner')}` };
    assert.equal((await fetch(`${membership.address}/mcp`, { method: 'POST', headers, body: '{}' })).status, 404);
  });
});

// @spec(entities.service.identity)
describe('making a service known', () => {
  const make = (audience: string, name = 'A service') => membership.call('action', 'makeServiceKnown', { audience, name });
  const newAudience = () => `https://${newId()}.example.org/mcp`;

  it('makes one service for an audience, and gives it the name of the latest call', async () => {
    const audience = newAudience();
    const { service } = worked(await make(audience, '  Cafe\u0301 '));
    assert.deepEqual(service, { id: service.id, name: 'Caf\u00e9', audience });
    assert.deepEqual(worked(await make(audience, 'Cafe')).service, { id: service.id, name: 'Cafe', audience });
    assert.deepEqual(await s.get('service', service.id), { id: service.id, name: 'Cafe', audience });
    assert.equal((await s.all('services')).filter((item) => item.audience === audience).length, 1);
  });

  it('changes nothing but the name, and lets nobody in', async () => {
    const audience = newAudience();
    const { service } = worked(await make(audience, 'Old'));
    const { id, subject } = await s.newPerson();
    assert.equal(refusal(await s.resolve({ subject, audience })), 'InviteNeeded');
    await s.letIn(id, service.id);
    const before = await s.everything();
    worked(await make(audience, 'New'));
    assert.deepEqual(await s.everything(), {
      ...before, services: before['services']!.map((item) => (item.id === service.id ? { ...item, name: 'New' } : item)),
    });
    worked(await s.resolve({ subject, audience }));
  });

  it('tells services apart by the audience, character for character, and not by the name', async () => {
    const audience = newAudience();
    const ids = [];
    for (const each of [audience, `${audience}/`, audience.toUpperCase()]) ids.push(worked(await make(each, 'Twin')).service.id);
    assert.equal(new Set(ids).size, 3);
  });

  it('takes an audience of up to 500 characters with no white space', async () => {
    worked(await make('a'.repeat(500)));
    for (const audience of ['', 'a'.repeat(501), 'a b', ' https://x.example.org', 'a\nb', 'a\u00a0b']) {
      assert.equal((await make(audience)).code, BAD_INPUT, JSON.stringify(audience));
    }
  });

  it('refuses a name that breaks the format of a name', async () => {
    const before = await s.all('services');
    for (const name of BAD_NAMES) assert.equal((await make(newAudience(), name)).code, BAD_INPUT, JSON.stringify(name));
    assert.deepEqual(await s.all('services'), before);
  });
});

// @spec(entities.tenancy-group.identity)
describe('the tenancy group', () => {
  it('is not there until the owner makes it, and is made with nobody in it', () =>
    withEmptyDirectory(async ({ owner, all }) => {
      assert.deepEqual(await owner('tenancyGroups'), { items: [], next: null });
      const { tenancyGroup } = await owner('createTenancyGroup', { name: 'Home' });
      assert.deepEqual(await all('tenancyGroups'), [tenancyGroup]);
      assert.deepEqual(await owner('tenancyGroup', { id: tenancyGroup.id }), tenancyGroup);
      assert.deepEqual(await all('memberships'), []);
    }));

  it('can be only one', async () => {
    for (const args of [{ name: 'Home' }, { name: 'Cabin' }, { name: 'Cabin', id: newId() }]) {
      const answer = await membership.call('owner', 'createTenancyGroup', args);
      assert.equal(refusal(answer), 'TenancyGroupExists');
      assert.deepEqual(answer.error.tenancyGroup, s.tenancyGroup);
    }
    assert.deepEqual(await s.all('tenancyGroups'), [s.tenancyGroup]);
  });

  // @spec(entities.tenancy-group.rules.chosen-id)
  it('gets the ID the owner chooses, in the form of every ID here', () =>
    withEmptyDirectory(async ({ membership, owner, all }) => {
      for (const id of ['home', '', newId().slice(1), `${newId()}0`, `u${newId().slice(1)}`, '123e4567-e89b-12d3-a456-426614174000']) {
        assert.equal((await membership.call('owner', 'createTenancyGroup', { name: 'Home', id })).code, BAD_INPUT, id);
      }
      assert.deepEqual(await all('tenancyGroups'), []);
      const id = newId();
      assert.equal((await owner('createTenancyGroup', { name: 'Home', id })).tenancyGroup.id, id);
    }));

  // @spec(entities.tenancy-group.properties.name)
  it('has a name saved trimmed and in NFC, of up to 64 characters as JavaScript counts them', () =>
    withEmptyDirectory(async ({ owner }) => {
      const { tenancyGroup } = await owner('createTenancyGroup', { name: '  Cafe\u0301\u3000' });
      assert.equal(tenancyGroup.name, 'Caf\u00e9');
      const names = ['x'.repeat(64), '🏠'.repeat(32), 'e\u0301'.repeat(64), '👩\u200d👧 home', 'a\u200cb', '✈\ufe0f', '!', '7'];
      for (const name of names) {
        const renamed = await owner('renameTenancyGroup', { id: tenancyGroup.id, name });
        assert.equal(renamed.tenancyGroup.name, name.normalize('NFC'), JSON.stringify(name));
      }
    }));

  it('refuses a name that breaks its format, when made and when renamed', async () => {
    await withEmptyDirectory(async ({ membership, all }) => {
      for (const name of BAD_NAMES) {
        assert.equal((await membership.call('owner', 'createTenancyGroup', { name })).code, BAD_INPUT, JSON.stringify(name));
      }
      assert.deepEqual(await all('tenancyGroups'), []);
    });
    for (const name of BAD_NAMES) {
      const answer = await membership.call('owner', 'renameTenancyGroup', { id: s.tenancyGroup.id, name });
      assert.equal(answer.code, BAD_INPUT, JSON.stringify(name));
    }
    assert.equal((await s.get('tenancyGroup', s.tenancyGroup.id)).name, 'Home');
  });

  it('can be renamed, which shows at the next sign-in', async () => {
    const { subject } = await s.newPerson();
    for (let time = 0; time < 2; time++) {
      const answer = await s.owner('renameTenancyGroup', { id: s.tenancyGroup.id, name: ' The house ' });
      assert.deepEqual(answer, { tenancyGroup: { id: s.tenancyGroup.id, name: 'The house' }, errors: [] });
    }
    assert.deepEqual(worked(await s.resolve({ subject })).signIn.tenancyGroups, [{ tenancyGroupId: s.tenancyGroup.id, name: 'The house' }]);
    await s.owner('renameTenancyGroup', { id: s.tenancyGroup.id, name: 'Home' });
    assert.equal(refusal(await membership.call('owner', 'renameTenancyGroup', { id: newId(), name: 'x' })), 'NotFound');
  });

  // @spec(entities.tenancy-group.rules.removed-only-unused)
  it('can be removed and made again with another ID until the first invite', () =>
    withEmptyDirectory(async ({ membership, owner, all }) => {
      const { tenancyGroup } = await owner('createTenancyGroup', { name: 'Home' });
      assert.deepEqual(await owner('removeTenancyGroup', { id: tenancyGroup.id }), { id: tenancyGroup.id, errors: [] });
      assert.deepEqual(await all('tenancyGroups'), []);
      for (const id of [tenancyGroup.id, newId()]) {
        assert.equal(refusal(await membership.call('owner', 'removeTenancyGroup', { id })), 'NotFound');
      }
      const id = newId();
      assert.equal((await owner('createTenancyGroup', { name: 'Home', id })).tenancyGroup.id, id);
    }));

  it('stays once an invite was made, whatever became of it', async () => {
    for (const way of ['createInviteCode', 'addPersonByAddress']) {
      await withEmptyDirectory(async ({ membership, owner, action, all }) => {
        const { tenancyGroup } = await owner('createTenancyGroup', { name: 'Home' });
        const { service } = await action('makeServiceKnown', { name: 'Wishlist', audience: WISHLIST });
        const who = way === 'createInviteCode' ? { intendedFor: 'Rook' } : { address: newAddress() };
        const { invite } = await owner(way, { ...who, services: [{ service: service.id }] });
        const remove = () => membership.call('owner', 'removeTenancyGroup', { id: tenancyGroup.id });
        assert.equal(refusal(await remove()), 'TenancyGroupUsed');
        await owner('withdrawInvite', { id: invite.id });
        assert.equal(refusal(await remove()), 'TenancyGroupUsed');
        assert.deepEqual(await all('tenancyGroups'), [tenancyGroup]);
      });
    }
  });

  it('is made once when the same call is sent again with its idempotency key', () =>
    withEmptyDirectory(async ({ owner }) => {
      const args = { name: 'Home', idempotencyKey: 'once' };
      assert.deepEqual(await owner('createTenancyGroup', args), await owner('createTenancyGroup', args));
    }));
});

// @spec(entities.person.properties.name)
describe('renaming a person', () => {
  it('saves the name trimmed and in NFC, and two may go by the same one', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const before = await s.get('person', one.id);
    for (const id of [one.id, one.id, two.id]) {
      assert.equal((await s.owner('renamePerson', { id, name: ' Jose\u0301 ' })).person.name, 'Jos\u00e9');
    }
    assert.deepEqual(await s.get('person', one.id), { ...before, name: 'Jos\u00e9' });
    assert.equal((await s.get('person', two.id)).name, 'Jos\u00e9');
  });

  it('works on a removed person too', async () => {
    const { id } = await s.newPerson();
    await s.remove(id);
    assert.equal((await s.owner('renamePerson', { id, name: 'Rook' })).person.name, 'Rook');
  });

  it('refuses a name that breaks the format, and an unknown person', async () => {
    const { id } = await s.newPerson();
    const before = await s.get('person', id);
    for (const name of BAD_NAMES) {
      assert.equal((await membership.call('owner', 'renamePerson', { id, name })).code, BAD_INPUT, JSON.stringify(name));
    }
    assert.deepEqual(await s.get('person', id), before);
    assert.equal(refusal(await membership.call('owner', 'renamePerson', { id: newId(), name: 'x' })), 'NotFound');
  });
});

// @spec(entities.service-access.identity)
describe('letting a person use one more service', () => {
  it('keeps them the same person, with a role of its own there', async () => {
    const { id, subject } = await s.newPerson();
    const { serviceAccess } = await s.owner('allowService', { person: id, service: s.recipes.id, role: 'ADMIN' });
    assert.deepEqual(serviceAccess, { id: serviceAccess.id, person: id, service: s.recipes.id, role: 'ADMIN' });
    for (const [audience, role] of [[WISHLIST, 'MEMBER'], [RECIPES, 'ADMIN']] as const) {
      const { signIn } = worked(await s.resolve({ subject, audience }));
      assert.deepEqual([signIn.userId, signIn.role], [id, role]);
    }
    assert.equal((await s.all('memberships', { person: id })).length, 1);
  });

  it('gives the role MEMBER when the owner says none, and changes nothing when they may use it already', async () => {
    const { id } = await s.newPerson();
    const { serviceAccess } = await s.owner('allowService', { person: id, service: s.recipes.id });
    assert.equal(serviceAccess.role, 'MEMBER');
    const before = await s.everything();
    const again = await s.owner('allowService', { person: id, service: s.recipes.id, role: 'ADMIN' });
    assert.deepEqual(again.serviceAccess, serviceAccess);
    assert.deepEqual(await s.everything(), before);
  });

  it('lets a removed person back in: in the group again, for this service and no other', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const joined = await s.get('person', id);
    await s.remove(id);
    await s.owner('allowService', { person: id, service: s.recipes.id });
    assert.deepEqual(await s.get('person', id), joined);
    assert.deepEqual(await s.accessesOf(id), [[s.recipes.id, 'MEMBER']]);
    const memberships = await s.all('memberships', { person: id });
    assert.deepEqual(memberships.map((item) => item.tenancyGroup), [s.tenancyGroup.id]);
    assert.equal(worked(await s.resolve({ subject, audience: RECIPES })).signIn.userId, id);
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
  });

  it('refuses an unknown person or service', async () => {
    const { id } = await s.newPerson();
    for (const args of [{ person: newId(), service: s.wishlist.id }, { person: id, service: newId() }]) {
      assert.equal(refusal(await membership.call('owner', 'allowService', args)), 'NotFound');
    }
  });
});

describe('a role in a service', () => {
  it('is changed for that service alone, also when no admin is left, and shows at the next sign-in', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id, role: 'ADMIN' }, { service: s.recipes.id, role: 'ADMIN' }]);
    const [access] = await s.all('serviceAccesses', { person: id, service: s.wishlist.id });
    for (const role of ['MEMBER', 'MEMBER']) {
      assert.deepEqual((await s.owner('changeServiceRole', { id: access.id, role })).serviceAccess, { ...access, role });
    }
    assert.equal(worked(await s.resolve({ subject })).signIn.role, 'MEMBER');
    assert.equal(worked(await s.resolve({ subject, audience: RECIPES })).signIn.role, 'ADMIN');
    await s.owner('changeServiceRole', { id: access.id, role: 'ADMIN' });
    assert.equal(worked(await s.resolve({ subject })).signIn.role, 'ADMIN');
  });

  it('refuses an unknown access and a role there isn\'t', async () => {
    const { id } = await s.newPerson();
    const [access] = await s.all('serviceAccesses', { person: id });
    assert.equal(refusal(await membership.call('owner', 'changeServiceRole', { id: newId(), role: 'ADMIN' })), 'NotFound');
    assert.equal((await membership.call('owner', 'changeServiceRole', { id: access.id, role: 'OWNER' })).code, BAD_INPUT);
  });
});

describe('removing a person\'s access to a service', () => {
  it('ends that service and leaves the others, and their place in the group also after the last', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const end = async (service: string) => {
      const [access] = await s.all('serviceAccesses', { person: id, service });
      assert.deepEqual(await s.owner('removeServiceAccess', { id: access.id }), { id: access.id, errors: [] });
      assert.equal(refusal(await membership.call('owner', 'removeServiceAccess', { id: access.id })), 'NotFound');
      assert.equal(refusal(await membership.call('owner', 'serviceAccess', { id: access.id })), 'NotFound');
    };
    await end(s.wishlist.id);
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
    worked(await s.resolve({ subject, audience: RECIPES }));
    await end(s.recipes.id);
    assert.equal(refusal(await s.resolve({ subject, audience: RECIPES })), 'InviteNeeded');
    assert.equal((await s.get('person', id)).defaultTenancyGroup, s.tenancyGroup.id);
    assert.equal((await s.all('memberships', { person: id })).length, 1);
  });
});

// @spec(entities.person.rules.removal-ends-waiting)
describe('removing a person', () => {
  it('takes them out of the group and every service, and keeps the account and how it signs in', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const before = await s.get('person', id);
    const [methods, addresses] = [await s.methodsOf(id), await s.addressesOf(id)];
    const answer = await s.remove(id);
    assert.deepEqual(answer, { person: { ...before, defaultTenancyGroup: null }, errors: [] });
    assert.deepEqual(await s.get('person', id), answer.person);
    assert.ok((await s.all('people')).some((person) => person.id === id));
    assert.deepEqual(await s.all('memberships', { person: id }), []);
    assert.deepEqual(await s.accessesOf(id), []);
    assert.deepEqual([await s.methodsOf(id), await s.addressesOf(id)], [methods, addresses]);
    for (const audience of [WISHLIST, RECIPES]) {
      assert.equal(refusal(await s.resolve({ subject, audience })), 'InviteNeeded');
    }
  });

  it('can be done again with the same answer', async () => {
    const { id } = await s.newPerson();
    const first = await s.remove(id);
    const before = await s.everything();
    assert.deepEqual(await s.remove(id), first);
    assert.deepEqual(await s.everything(), before);
    assert.equal(refusal(await membership.call('owner', 'removePerson', { id: newId() })), 'NotFound');
  });

  it('withdraws their waiting account code, and leaves invite codes and other people\'s codes', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const [mine, theirs] = [await s.makeAccountCode(one.id), await s.makeAccountCode(two.id)];
    const invited = await s.makeCode();
    await s.remove(one.id);
    assert.equal(await s.accountCodeStatus(mine.accountCode.id), 'WITHDRAWN');
    assert.equal(await s.accountCodeStatus(theirs.accountCode.id), 'WAITING');
    assert.equal(await s.inviteStatus(invited.invite.id), 'WAITING');
    assert.equal(refusal(await s.useCode({ subject: newSubject() }, mine.code)), 'CodeRefused');
  });

  it('leaves an invite that waits for an address the owner let go of from them', async () => {
    const { id, address } = await s.newPerson();
    await s.letGo(id, address);
    await s.letIn(id);
    const invite = await s.awaitAddress(address);
    await s.remove(id);
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });

  it('leaves the people they invited, of whom there are none yet', async () => {
    const { id } = await s.newPerson();
    await s.newPerson();
    await s.remove(id);
    assert.deepEqual(await s.owner('people', { invitedByPerson: id }), { items: [], next: null });
  });
});

// @spec(entities.person.rules.invitation-kept)
describe('who invited a person', () => {
  it('is the owner directly, with the invite and the time, and stays so through everything after', async () => {
    const { id, subject, invite } = await s.newPerson();
    const invitation = async () => {
      const { invite, invitedByPerson, joinedAt } = await s.get('person', id);
      return { invite, invitedByPerson, joinedAt };
    };
    const first = await invitation();
    assert.deepEqual([first.invite, first.invitedByPerson], [invite.id, null]);

    // A later invite, by address or by code, doesn't take its place.
    const address = newAddress();
    await s.awaitAddress(address, s.toRecipes);
    worked(await s.resolve({ subject, address }));
    await s.owner('renamePerson', { id, name: 'Rook' });
    await s.remove(id);
    worked(await s.useCode({ subject }, (await s.makeCode()).code));
    assert.deepEqual(await invitation(), first);
  });
});

describe('a call that is not well formed', () => {
  it('is refused as bad input: an ID in another form, or an argument left out', async () => {
    assert.equal((await membership.call('owner', 'person', { id: 'rook' })).code, BAD_INPUT);
    assert.equal((await membership.call('owner', 'renamePerson', { id: newId() })).code, BAD_INPUT);
    const { providerVouches: _, ...signIn } = signInArguments({ subject: newSubject() });
    assert.equal((await membership.call('action', 'resolveSignIn', signIn)).code, BAD_INPUT);
  });
});
