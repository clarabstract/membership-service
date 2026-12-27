// Reading what the directory holds: one thing by its ID, and lists with their order, filters and pages.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import { BAD_INPUT, newId, newSubject, refusal, setUp, worked, type Scenario } from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
/** Two people, in the order they were made, each with an account code. */
let people: (Awaited<ReturnType<Scenario['newPerson']>> & { accountCode: any })[];
/** Each of them in the other's group, and two roles of the first one's. */
let memberships: any[];
let givenRoles: any[];
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
  people = [];
  for (const services of [[{ service: s.wishlist.id }], [{ service: s.recipes.id, role: 'ADMIN' as const }]]) {
    const person = await s.newPerson({}, services);
    people.push({ ...person, accountCode: (await s.makeAccountCode(person.id)).accountCode });
  }
  const [one, two] = people as [(typeof people)[0], (typeof people)[0]];
  memberships = [await s.putIn(one.id, two.group), await s.putIn(two.id, one.group, { service: s.recipes.id })];
  givenRoles = [await s.giveRole(one.id, s.role.EDITOR), await s.giveRole(one.id, s.role.AUDITOR)];
});
after(() => membership.close());

const LISTS = [
  'services', 'serviceRoles', 'givenRoles', 'tenancyGroups', 'people', 'personAddresses', 'signInMethods', 'memberships', 'serviceAccesses', 'invites',
  'invitedServices', 'accountCodes',
];
const ONE_OF: Record<string, string> = {
  services: 'service', serviceRoles: 'serviceRole', givenRoles: 'givenRole', tenancyGroups: 'tenancyGroup', people: 'person', personAddresses: 'personAddress',
  signInMethods: 'signInMethod', memberships: 'membership', serviceAccesses: 'serviceAccess', invites: 'invite',
  invitedServices: 'invitedService', accountCodes: 'accountCode',
};

describe('one thing by its ID', () => {
  it('is what its list shows, and not found for an ID that has none', async () => {
    for (const list of LISTS) {
      const query = ONE_OF[list]!;
      const items = await s.all(list);
      assert.ok(items.length > 0, list);
      for (const item of items) assert.deepEqual(await s.get(query, item.id), item, query);
      assert.equal(refusal(await membership.call('owner', query, { id: newId() })), 'NotFound', query);
    }
  });

  it('shows what each thing is made of', async () => {
    const [first] = people;
    const { id, userId, group, subject, address, invite } = first!;
    const person = await s.get('person', id);
    assert.deepEqual(person, {
      id, version: 1, name: invite.intendedFor, status: 'LET_IN', userId, ownTenancyGroup: group, invitedByPerson: null, invite: invite.id,
      joinedAt: person.joinedAt,
    });
    const own = await s.get('tenancyGroup', group);
    assert.deepEqual(own, { id: group, version: 1, name: invite.intendedFor, person: id, tenantId: own.tenantId });
    // Services never learn the IDs that the records have here.
    assert.equal(new Set([id, group, userId, own.tenantId]).size, 4);
    const [method] = await s.methodsOf(id);
    assert.deepEqual(method, {
      id: method.id, person: id, provider: 'google-oauth2', verifiedAddress: address, addedAt: method.addedAt,
      status: 'ACTIVE', issuer: 'https://example.eu.auth0.com/', subject,
    });
    const [held] = await s.all('personAddresses', { person: id });
    assert.deepEqual(held, { id: held.id, person: id, address, status: 'HELD' });
    const [joined] = await s.all('memberships', { person: id });
    assert.deepEqual(joined, { id: joined.id, person: id, tenancyGroup: people[1]!.group, service: s.wishlist.id });
    const access = await s.accessTo(id);
    assert.deepEqual(access, {
      id: access.id, version: access.version, person: id, service: s.wishlist.id, role: 'MEMBER', standing: 'member, also AUDITOR, EDITOR',
      defaultTenancyGroup: people[1]!.group,
    });
    assert.deepEqual(givenRoles[0], { id: givenRoles[0].id, person: id, role: s.role.EDITOR });
    assert.deepEqual(await s.get('serviceRole', s.role.EDITOR), { id: s.role.EDITOR, service: s.wishlist.id, name: 'EDITOR', declared: true });
    const [opened] = await s.all('invitedServices', { invite: invite.id });
    assert.deepEqual(opened, { id: opened.id, invite: invite.id, service: s.wishlist.id, role: 'MEMBER', standing: 'member', otherRoles: [] });
    assert.deepEqual((await s.get('invite', invite.id)).services, [opened.id]);
  });

  it('never shows a code', async () => {
    const { code } = await s.makeCode();
    const account = await s.makeAccountCode(people[0]!.id);
    const read = JSON.stringify(await s.everything()).toUpperCase().replaceAll('-', '');
    for (const each of [code, account.code]) {
      assert.ok(!read.includes(each.toUpperCase().replaceAll(/[- ]/g, '')));
    }
  });
});

describe('a list', () => {
  it('comes in the order its things were made', async () => {
    const [one, two] = [people[0]!, people[1]!];
    const column = async (list: string, field: string) => (await s.all(list)).map((item) => item[field]);
    const before = async (list: string, field: string, first: string, second: string) => {
      const values = await column(list, field);
      assert.ok(values.indexOf(first) !== -1 && values.indexOf(first) < values.indexOf(second), list);
    };
    assert.deepEqual((await column('services', 'id')).slice(0, 2), [s.wishlist.id, s.recipes.id]);
    await before('people', 'id', one.id, two.id);
    await before('personAddresses', 'address', one.address, two.address);
    await before('signInMethods', 'subject', one.subject, two.subject);
    await before('memberships', 'id', memberships[0].id, memberships[1].id);
    await before('givenRoles', 'id', givenRoles[0].id, givenRoles[1].id);
    await before('serviceRoles', 'id', s.role.EDITOR, s.role.AUDITOR);
    await before('serviceRoles', 'id', s.role.AUDITOR, s.role.COOK);
    await before('tenancyGroups', 'id', one.group, two.group);
    await before('serviceAccesses', 'person', one.id, two.id);
    await before('invites', 'id', one.invite.id, two.invite.id);
    await before('invitedServices', 'invite', one.invite.id, two.invite.id);
    await before('accountCodes', 'id', one.accountCode.id, two.accountCode.id);
  });

  it('puts somebody who is put in a tenancy group again where they joined again', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    await s.putIn(one.id, people[0]!.group);
    await s.putIn(two.id, people[0]!.group);
    await s.remove(one.id);
    await s.letIn(one.id);
    await s.putIn(one.id, people[0]!.group);
    const members = (await s.all('memberships')).map((item) => item.person);
    assert.ok(members.indexOf(two.id) < members.indexOf(one.id));
  });

  it('is given a page at a time, all of it by following `next`', async () => {
    for (const list of LISTS) {
      const whole = await s.all(list);
      assert.deepEqual(await s.all(list, { first: 1 }), whole, list);
      const page = await s.owner(list, { first: 1 });
      assert.equal(page.items.length, 1, list);
      if (whole.length > 1) assert.notEqual(page.next, null, list);
    }
  });

  it('refuses a `first` below 1 and an `after` that is no `next`', async () => {
    for (const list of LISTS) {
      for (const args of [{ first: 0 }, { first: -1 }, { after: 'not a cursor' }, { after: '!' }]) {
        assert.equal((await membership.call('owner', list, args)).code, BAD_INPUT, `${list} ${JSON.stringify(args)}`);
      }
    }
  });

  it('holds at most 100 a page, however many are asked for', async () => {
    const other = await startMembership(testServer());
    try {
      const many = await setUp(other);
      const first = await many.newPerson();
      for (let i = 0; i < 101; i++) {
        await many.action('makeServiceKnown', { name: 'One', audience: `https://${i}.example.org/mcp`, roles: ['ONE'] });
        const { id } = await many.newPerson();
        await many.putIn(id, first.group);
        await many.giveRole(id, many.role.EDITOR);
        await many.makeAccountCode(id);
      }
      for (const list of LISTS) {
        for (const args of [{}, { first: 1000 }]) {
          const page = await many.owner(list, args);
          assert.equal(page.items.length, 100, list);
          assert.notEqual(page.next, null, list);
        }
        assert.ok((await many.all(list)).length > 100, list);
      }
    } finally {
      await other.close();
    }
  });
});

describe('a filtered list', () => {
  const ids = async (list: string, args: object) => (await s.all(list, args)).map((item) => item.id);
  const expected = async (list: string, keep: (item: any) => boolean) =>
    (await s.all(list)).filter(keep).map((item) => item.id);

  it('holds only the person\'s, the service\'s or the invite\'s', async () => {
    const { id, invite } = people[1]!;
    for (const list of ['personAddresses', 'signInMethods', 'memberships', 'givenRoles', 'serviceAccesses', 'accountCodes']) {
      assert.deepEqual(await ids(list, { person: id }), await expected(list, (item) => item.person === id), list);
      assert.deepEqual(await ids(list, { person: id, first: 1 }), await expected(list, (item) => item.person === id), list);
      assert.deepEqual(await ids(list, { person: newId() }), [], list);
    }
    const service = s.recipes.id;
    for (const list of ['serviceAccesses', 'serviceRoles', 'memberships', 'invitedServices']) {
      assert.deepEqual(await ids(list, { service }), await expected(list, (item) => item.service === service), list);
      assert.deepEqual(await ids(list, { service: newId() }), [], list);
    }
    const tenancyGroup = people[0]!.group;
    assert.deepEqual(await ids('memberships', { tenancyGroup }), await expected('memberships', (item) => item.tenancyGroup === tenancyGroup));
    assert.deepEqual(await ids('memberships', { tenancyGroup: newId() }), []);
    assert.deepEqual(await ids('memberships', { person: id, tenancyGroup, service }), [memberships[1].id]);
    assert.deepEqual(await ids('serviceAccesses', { person: id, service: s.wishlist.id }), []);
    assert.deepEqual(await ids('invitedServices', { invite: invite.id }), await expected('invitedServices', (item) => item.invite === invite.id));
    assert.deepEqual(await ids('invitedServices', { invite: newId() }), []);
  });

  it('keeps ended ways to sign in and addresses that were let go of', async () => {
    const { id, subject, address } = await s.newPerson();
    await s.addWay(id);
    const [first] = await s.methodsOf(id);
    await s.owner('endSignInMethod', { id: first.id });
    await s.letGo(id, address);
    assert.deepEqual((await s.methodsOf(id)).map((method) => [method.subject === subject, method.status]), [[true, 'ENDED'], [false, 'ACTIVE']]);
    assert.ok((await s.addressesOf(id)).some(([each, status]) => each === address && status === 'LET_GO'));
  });

  it('lists nobody as invited by a person yet', async () => {
    assert.deepEqual(await s.owner('people', { invitedByPerson: people[0]!.id }), { items: [], next: null });
  });

  // @spec(entities.invite.lifecycles.status.transitions.lapse)
  it('holds only the invites with the status they have now', async () => {
    const [waiting, withdrawn, lapsed] = [await s.makeCode(), await s.makeCode(), await s.makeCode()];
    await s.owner('withdrawInvite', { id: withdrawn.invite.id });
    await membership.lapse('invite', lapsed.invite.id);
    const made = { WAITING: waiting.invite.id, WITHDRAWN: withdrawn.invite.id, LAPSED: lapsed.invite.id, USED: people[0]!.invite.id };
    for (const [status, id] of Object.entries(made)) {
      const listed = await ids('invites', { status });
      assert.ok(listed.includes(id), status);
      assert.deepEqual(listed, await expected('invites', (item) => item.status === status), status);
    }
  });

  // @spec(entities.account-code.lifecycles.status.transitions.lapse)
  it('holds only the account codes with the status they have now, and the person\'s when both are asked', async () => {
    const { id } = await s.newPerson();
    const used = await s.makeAccountCode(id);
    worked(await s.useCode({ subject: newSubject() }, used.code));
    const lapsed = await s.makeAccountCode(id);
    await membership.lapse('account_code', lapsed.accountCode.id);
    const withdrawn = await s.makeAccountCode(id);
    const waiting = await s.makeAccountCode(id);
    const made = { USED: used, LAPSED: lapsed, WITHDRAWN: withdrawn, WAITING: waiting };
    for (const [status, { accountCode }] of Object.entries(made)) {
      assert.deepEqual(await ids('accountCodes', { person: id, status }), [accountCode.id], status);
      assert.deepEqual(await ids('accountCodes', { status }), await expected('accountCodes', (item) => item.status === status), status);
    }
  });
});
