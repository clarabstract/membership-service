// The other roles a service declares: giving them, taking them away, and what an invite gives.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  BAD_INPUT, newAddress, newId, newSubject, RECIPES, refusal, setUp, WISHLIST, worked, type Scenario,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const rolesOf = async (subject: string, audience = WISHLIST) => worked(await s.resolve({ subject, audience })).signIn.otherRoles;
const give = (serviceAccess: string, role: string) => membership.call('owner', 'giveRole', { serviceAccess, role });
/** Runs with a service that declares other roles, and puts back what it declared. */
const whileDeclared = async (roles: string[], run: () => Promise<void>) => {
  await s.action('makeServiceKnown', { audience: WISHLIST, name: 'Wishlist', roles });
  try {
    await run();
  } finally {
    await s.action('makeServiceKnown', { audience: WISHLIST, name: 'Wishlist', roles: ['EDITOR', 'AUDITOR'] });
  }
};

// @spec(entities.given-role)
describe('giving a person another role', () => {
  it('counts in that service alone, and is told at the next sign-in in the order of ASCII', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const access = await s.accessTo(id);
    const { givenRole } = worked(await give(access.id, s.role.EDITOR));
    assert.deepEqual(givenRole, { id: givenRole.id, person: id, role: s.role.EDITOR });
    worked(await give(access.id, s.role.AUDITOR));
    assert.deepEqual([await rolesOf(subject), await rolesOf(subject, RECIPES)], [['AUDITOR', 'EDITOR'], []]);
    // Again, which changes nothing.
    const before = await s.everything();
    assert.deepEqual(worked(await give(access.id, s.role.EDITOR)).givenRole, givenRole);
    assert.deepEqual(await s.everything(), before);
  });

  // @spec(entities.given-role.rules.members-only)
  // @spec(entities.given-role.rules.picked-from-the-list)
  it('is refused for an admin, for another service\'s role, and for one no longer declared', async () => {
    const [member, admin] = [await s.newPerson(), await s.newPerson({}, [{ service: s.wishlist.id, role: 'ADMIN' }])];
    const [access, adminAccess] = [await s.accessTo(member.id), await s.accessTo(admin.id)];
    const refusedAdmin = await give(adminAccess.id, s.role.EDITOR);
    assert.equal(refusal(refusedAdmin), 'AlreadyAdmin');
    assert.deepEqual(refusedAdmin.error.serviceAccess, adminAccess);
    const other = await give(access.id, s.role.COOK);
    assert.equal(refusal(other), 'RoleNotDeclared');
    assert.deepEqual(other.error.role, await s.get('serviceRole', s.role.COOK));
    await whileDeclared(['AUDITOR'], async () => {
      const gone = await give(access.id, s.role.EDITOR);
      assert.equal(refusal(gone), 'RoleNotDeclared');
      assert.equal(gone.error.role.declared, false);
    });
    for (const [one, role] of [[newId(), s.role.EDITOR], [access.id, newId()]] as const) assert.equal(refusal(await give(one, role)), 'NotFound');
  });

  it('is undone by taking it away, from an admin too', async () => {
    const { id, subject } = await s.newPerson();
    const [editor, auditor] = [await s.giveRole(id, s.role.EDITOR), await s.giveRole(id, s.role.AUDITOR)];
    assert.deepEqual(await s.owner('takeRoleAway', { id: editor.id }), { id: editor.id, errors: [] });
    assert.deepEqual(await rolesOf(subject), ['AUDITOR']);
    await s.edit('changeServiceRole', { id: (await s.accessTo(id)).id, role: 'ADMIN' });
    await s.owner('takeRoleAway', { id: auditor.id });
    assert.deepEqual(await s.all('givenRoles', { person: id }), []);
    assert.equal(refusal(await membership.call('owner', 'takeRoleAway', { id: editor.id })), 'NotFound');
  });

  // @spec(entities.given-role.rules.ends-with-access)
  it('ends with their access to the service, and being let in again brings none back', async () => {
    const { id, subject } = await s.newPerson({}, [{ service: s.wishlist.id }, { service: s.recipes.id }]);
    await s.giveRole(id, s.role.EDITOR);
    const cook = await s.giveRole(id, s.role.COOK, s.recipes.id);
    await s.owner('removeServiceAccess', { id: (await s.accessTo(id)).id });
    assert.deepEqual(await s.all('givenRoles', { person: id }), [cook]);
    await s.letIn(id);
    assert.deepEqual(await rolesOf(subject), []);
  });
});

// @spec(entities.service-access.properties.standing)
it('a person\'s standing says their role and every other role, and which are no longer declared', async () => {
  const { id, subject } = await s.newPerson();
  const standing = async () => (await s.accessTo(id)).standing;
  const access = await s.accessTo(id);
  assert.equal(await standing(), 'member');
  await s.giveRole(id, s.role.EDITOR);
  await s.giveRole(id, s.role.AUDITOR);
  assert.equal(await standing(), 'member, also AUDITOR, EDITOR');
  await whileDeclared(['AUDITOR'], async () => {
    assert.equal(await standing(), 'member, also AUDITOR, EDITOR (no longer declared)');
    const { serviceAccess } = await s.edit('changeServiceRole', { id: access.id, role: 'ADMIN' });
    assert.equal(serviceAccess.standing, 'admin, also AUDITOR, EDITOR (no longer declared) when a member');
    // The Action is told of them all, and leaves out what its settings don't have.
    const { signIn } = worked(await s.resolve({ subject }));
    assert.deepEqual([signIn.role, signIn.otherRoles], ['ADMIN', ['AUDITOR', 'EDITOR']]);
  });
  await s.edit('changeServiceRole', { id: access.id, role: 'MEMBER' });
  assert.equal(await standing(), 'member, also AUDITOR, EDITOR');
});

it('roles are in the order of their ASCII codes, capitals first', async () => {
  await whileDeclared(['b', 'a', 'B', 'A_', 'AB', 'A1'], async () => {
    const { id, subject } = await s.newPerson();
    for (const role of await s.all('serviceRoles', { service: s.wishlist.id })) await s.giveRole(id, role.id);
    assert.deepEqual(await rolesOf(subject), ['A1', 'AB', 'A_', 'B', 'a', 'b']);
    assert.equal((await s.accessTo(id)).standing, 'member, also A1, AB, A_, B, a, b');
  });
});

// @spec(entities.invited-service.rules.roles-from-the-list)
describe('an invite with other roles', () => {
  const ways = [
    ['code', (services: object[]) => membership.call('owner', 'createInviteCode', { intendedFor: 'Rook', services })],
    ['address', (services: object[]) => membership.call('owner', 'addPersonByAddress', { address: newAddress(), services })],
  ] as const;

  it('gives them to whoever gets in, also one no longer declared by then', async () => {
    const services = [{ service: s.wishlist.id, otherRoles: [s.role.EDITOR, s.role.AUDITOR] }];
    const { code, invite } = await s.makeCode(services);
    const [opened] = await s.all('invitedServices', { invite: invite.id });
    assert.deepEqual([opened.otherRoles, opened.standing], [[s.role.AUDITOR, s.role.EDITOR], 'member, also AUDITOR, EDITOR']);
    await whileDeclared(['AUDITOR'], async () => {
      assert.equal((await s.get('invitedService', opened.id)).standing, 'member, also AUDITOR, EDITOR (no longer declared)');
      const subject = newSubject();
      worked(await s.useCode({ subject }, code));
      assert.deepEqual(await rolesOf(subject), ['AUDITOR', 'EDITOR']);
    });
  });

  for (const [way, make] of ways) {
    it(`by ${way} takes only declared roles of the same service, each once, and none for an admin`, async () => {
      const before = await s.everything();
      const service = s.wishlist.id;
      const { EDITOR, COOK } = s.role;
      for (const one of [{ service, otherRoles: [EDITOR, EDITOR] }, { service, role: 'ADMIN', otherRoles: [EDITOR] }]) {
        assert.equal((await make([one])).code, BAD_INPUT, JSON.stringify(one));
      }
      assert.equal(refusal(await make([{ service, otherRoles: [newId()] }])), 'NotFound');
      const other = await make([{ service, otherRoles: [EDITOR, COOK] }, { service: s.recipes.id }]);
      assert.equal(refusal(other), 'RoleNotDeclared');
      assert.equal(other.error.role.id, COOK);
      assert.deepEqual(await s.everything(), before);
      await whileDeclared([], async () => assert.equal(refusal(await make([{ service, otherRoles: [EDITOR] }])), 'RoleNotDeclared'));
    });
  }
});
