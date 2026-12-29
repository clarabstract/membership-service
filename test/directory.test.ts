import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { DIRECTORY, startMembership, uuid, type CallerName, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  BAD_INPUT, newAddress, newId, newSubject, NOT_ALLOWED, RECIPES, refusal, setUp, signInArguments, WISHLIST, worked, type Scenario,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const OWNER_OPERATIONS = [
  'service', 'services', 'serviceRole', 'serviceRoles', 'givenRole', 'givenRoles', 'tenancyGroup', 'tenancyGroups', 'person', 'people',
  'personAddress', 'personAddresses', 'signInMethod', 'signInMethods', 'membership', 'memberships', 'serviceAccess', 'serviceAccesses',
  'invite', 'invites', 'invitedService', 'invitedServices', 'accountCode', 'accountCodes', 'renameTenancyGroup', 'changeTenantId',
  'putInTenancyGroup', 'removeFromTenancyGroup', 'changeDefaultTenancyGroup', 'addPersonByAddress', 'createInviteCode', 'withdrawInvite',
  'createAccountCode', 'withdrawAccountCode', 'endSignInMethod', 'releaseAddress', 'renamePerson', 'changeUserId', 'allowService',
  'changeServiceRole', 'giveRole', 'takeRoleAway', 'removeServiceAccess', 'removePerson',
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

  it('is nobody with a token that lacks the admin scope, the owner and the Action included', async () => {
    for (const [caller, method] of [['owner', 'people'], ['action', 'makeServiceKnown']] as const) {
      const token = await membership.token(caller, { scopes: ['membership:read', 'membership:write'] });
      const answer = await fetch(`${membership.address}/jsonrpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }),
      });
      assert.equal(((await answer.json()) as any).error.code, NOT_ALLOWED, method);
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
  const make = (audience: string, name = 'A service', roles: string[] = []) =>
    membership.call('action', 'makeServiceKnown', { audience, name, roles });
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

  it('says that nothing was new for the same name and roles in any order, and writes nothing, not even that it ran', async () => {
    const audience = newAudience();
    const runs = () => membership.database.owner.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${uuid(DIRECTORY)}, true)`;
      return (await tx`select count(*)::int as runs from service_runtime.operation_run`)[0]!['runs'];
    });
    assert.ok((await runs()) > 0);
    for (const roles of [[], ['CHAT', 'A', 'B']]) {
      const { service } = worked(await make(audience, 'Same', roles));
      const [before, ran] = [await s.everything(), await runs()];
      for (const again of [roles, roles.toReversed(), roles.filter((role) => role !== 'CHAT')]) {
        const answer = await make(audience, ' Same ', again);
        assert.equal(refusal(answer), 'ServiceAlreadyKnown');
        assert.deepEqual(answer.error.service, service);
      }
      assert.deepEqual([await s.everything(), await runs()], [before, ran]);
    }
  });

  // @spec(entities.service-role.identity)
  it('replaces the list of roles, and keeps a role that comes back the same one', async () => {
    const audience = newAudience();
    const { service } = worked(await make(audience, 'Roles', ['B', 'CHAT', 'A']));
    const declared = async () => (await s.all('serviceRoles', { service: service.id })).map((role) => [role.name, role.id]);
    const first = await declared();
    assert.deepEqual(first.map(([name]) => name), ['B', 'A']);
    worked(await make(audience, 'Roles', ['a', 'A']));
    assert.deepEqual((await declared()).map(([name]) => name), ['A', 'a']);
    const [b] = first;
    assert.deepEqual(await s.get('serviceRole', b![1]), { id: b![1], service: service.id, name: 'B', declared: false });
    worked(await make(audience, 'Roles', ['A', 'B']));
    assert.deepEqual(await declared(), first);
    worked(await make(audience, 'Roles', ['CHAT']));
    assert.deepEqual(await declared(), []);
  });

  // @spec(entities.service-role.properties.name)
  it('takes up to 64 roles, each once and in the format of one, and changes nothing otherwise', async () => {
    const audience = newAudience();
    const many = Array.from({ length: 64 }, (_, i) => `R${i}`);
    worked(await make(audience, 'Many', many));
    const before = await s.everything();
    const bad = [
      [...many, 'CHAT'], ['A', 'A'], ['CHAT', 'CHAT'], [''], ['1A'], ['_A'], ['A-B'], ['A B'], ['\u00c9'], ['A\n'], ['A'.repeat(65)],
    ];
    for (const roles of bad) assert.equal((await make(audience, 'Other', roles)).code, BAD_INPUT, JSON.stringify(roles));
    assert.deepEqual(await s.everything(), before);
    worked(await make(audience, 'Many', ['a_1', 'A'.repeat(64)]));
  });

  it('refuses this service\'s own audience', async () => {
    assert.equal((await make(`${process.env['PUBLIC_ADDRESS']}/mcp`)).code, BAD_INPUT);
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

// @spec(entities.person.properties.name)
describe('renaming a person', () => {
  it('saves the name trimmed and in NFC, and two may go by the same one', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const before = await s.get('person', one.id);
    for (const id of [one.id, one.id, two.id]) {
      assert.equal((await s.edit('renamePerson', { id, name: ' Jose\u0301 ' })).person.name, 'Jos\u00e9');
    }
    assert.deepEqual(await s.get('person', one.id), { ...before, version: before.version + 1, name: 'Jos\u00e9' });
    assert.equal((await s.get('person', two.id)).name, 'Jos\u00e9');
  });

  it('works on a removed person too', async () => {
    const { id } = await s.newPerson();
    await s.remove(id);
    assert.equal((await s.edit('renamePerson', { id, name: 'Rook' })).person.name, 'Rook');
  });

  it('refuses a name that breaks the format, and an unknown person', async () => {
    const { id } = await s.newPerson();
    const before = await s.get('person', id);
    for (const name of BAD_NAMES) {
      assert.equal((await s.tryEdit('renamePerson', { id, name })).code, BAD_INPUT, JSON.stringify(name));
    }
    assert.deepEqual(await s.get('person', id), before);
    assert.equal(refusal(await s.tryEdit('renamePerson', { id: newId(), name: 'x' })), 'NotFound');
  });
});

// @spec(entities.service-access.identity)
describe('letting a person use one more service', () => {
  it('keeps them the same person, with a role of its own there', async () => {
    const { id, group, subject } = await s.newPerson();
    const { serviceAccess } = await s.owner('allowService', { person: id, service: s.recipes.id, role: 'ADMIN' });
    assert.deepEqual(serviceAccess, {
      id: serviceAccess.id, version: 1, person: id, service: s.recipes.id, role: 'ADMIN', standing: 'admin', defaultTenancyGroup: group,
    });
    for (const [audience, role] of [[WISHLIST, 'MEMBER'], [RECIPES, 'ADMIN']] as const) {
      const { signIn } = worked(await s.resolve({ subject, audience }));
      assert.deepEqual([await s.personWith(signIn.userId), signIn.role], [id, role]);
    }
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

  it('lets a removed person back in: with their own tenancy group, for this service and no other', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const joined = await s.get('person', id);
    await s.remove(id);
    await s.owner('allowService', { person: id, service: s.recipes.id });
    assert.deepEqual(await s.get('person', id), { ...joined, version: joined.version + 2 });
    assert.deepEqual(await s.accessesOf(id), [[s.recipes.id, 'MEMBER']]);
    const { signIn } = worked(await s.resolve({ subject, audience: RECIPES }));
    const own = await s.get('tenancyGroup', joined.ownTenancyGroup);
    assert.deepEqual([signIn.userId, signIn.defaultTenantId, signIn.tenancyGroups.length], [joined.userId, own.tenantId, 1]);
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
      const { serviceAccess } = await s.edit('changeServiceRole', { id: access.id, role });
      assert.deepEqual(serviceAccess, { ...access, version: access.version + 1, role, standing: 'member' });
    }
    assert.equal(worked(await s.resolve({ subject })).signIn.role, 'MEMBER');
    assert.equal(worked(await s.resolve({ subject, audience: RECIPES })).signIn.role, 'ADMIN');
    await s.edit('changeServiceRole', { id: access.id, role: 'ADMIN' });
    assert.equal(worked(await s.resolve({ subject })).signIn.role, 'ADMIN');
  });

  it('refuses an unknown access and a role there isn\'t', async () => {
    const { id } = await s.newPerson();
    const [access] = await s.all('serviceAccesses', { person: id });
    assert.equal(refusal(await s.tryEdit('changeServiceRole', { id: newId(), role: 'ADMIN' })), 'NotFound');
    assert.equal((await s.tryEdit('changeServiceRole', { id: access.id, role: 'OWNER' })).code, BAD_INPUT);
  });
});

describe('removing a person\'s access to a service', () => {
  it('ends that service and leaves the others, and their own tenancy group also after the last', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const before = await s.get('person', id);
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
    assert.deepEqual(await s.get('person', id), before);
  });
});

// @spec(entities.person.rules.removal-ends-waiting)
describe('removing a person', () => {
  it('takes them out of every service and other people\'s groups, and keeps the account and how it signs in', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    await s.putIn(id, (await s.newPerson()).group);
    await s.giveRole(id, s.role.COOK, s.recipes.id);
    const before = await s.get('person', id);
    const [methods, addresses] = [await s.methodsOf(id), await s.addressesOf(id)];
    const answer = await s.remove(id);
    assert.deepEqual(answer, { person: { ...before, version: before.version + 1, status: 'REMOVED' }, errors: [] });
    assert.deepEqual(await s.get('person', id), answer.person);
    assert.ok((await s.all('people')).some((person) => person.id === id));
    assert.deepEqual(await s.all('memberships', { person: id }), []);
    assert.deepEqual(await s.all('givenRoles', { person: id }), []);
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

  it('withdraws invites that name their tenancy group, also when they were removed already', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const invite = async (tenancyGroup: string) => [
      await s.awaitAddress(newAddress(), s.toWishlist, tenancyGroup), (await s.makeCode(s.toWishlist, undefined, tenancyGroup)).invite,
    ];
    const theirs = await invite(two.group);
    for (let time = 0; time < 2; time++) {
      const naming = await invite(one.group);
      await s.remove(one.id);
      for (const { id } of naming) assert.equal(await s.inviteStatus(id), 'WITHDRAWN');
    }
    for (const { id } of theirs) assert.equal(await s.inviteStatus(id), 'WAITING');
  });

  it('leaves whom the owner put in their tenancy group, who read on', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const joined = await s.putIn(two.id, one.group);
    await s.remove(one.id);
    assert.deepEqual(await s.get('membership', joined.id), joined);
    assert.equal(worked(await s.resolve({ subject: two.subject })).signIn.tenancyGroups.length, 2);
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
    await s.edit('renamePerson', { id, name: 'Rook' });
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

describe('an edit', () => {
  it('is refused when it was based on an earlier version, and when it says none', async () => {
    const { id, group } = await s.newPerson();
    const access = await s.accessTo(id);
    const [person, own] = [await s.get('person', id), await s.get('tenancyGroup', group)];
    const edits = [
      ['renamePerson', person, { name: 'Ann' }], ['changeUserId', person, { userId: newId() }], ['renameTenancyGroup', own, { name: 'Ann' }],
      ['changeTenantId', own, { tenantId: newId() }], ['changeServiceRole', access, { role: 'ADMIN' }],
      ['changeDefaultTenancyGroup', access, { tenancyGroup: group }],
    ] as const;
    const before = await s.everything();
    for (const [operation, record, change] of edits) {
      const args = { id: record.id, ...change };
      assert.equal(await membership.editRefusal(operation, { ...args, expectedVersion: record.version + 1 }), 'CONFLICT', operation);
      assert.equal((await membership.call('owner', operation, args)).code, BAD_INPUT, operation);
    }
    assert.deepEqual(await s.everything(), before);
  });

  it('of what somebody else has since changed is refused, whichever operation changed it', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const access = await s.accessTo(one.id);
    await s.putIn(one.id, two.group);
    assert.equal(await membership.editRefusal('changeServiceRole', { id: access.id, role: 'ADMIN', expectedVersion: access.version }), 'CONFLICT');
    const person = await s.get('person', one.id);
    await s.remove(one.id);
    assert.equal(await membership.editRefusal('renamePerson', { id: one.id, name: 'Ann', expectedVersion: person.version }), 'CONFLICT');
    assert.equal(await membership.editRefusal('renamePerson', { id: one.id, name: 'Ann', expectedVersion: person.version + 1 }), undefined);
  });
});
