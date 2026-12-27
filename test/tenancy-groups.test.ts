// Everyone's own tenancy group, its name and tenant ID, and putting people in somebody else's.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { DIRECTORY, startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  BAD_INPUT, DAY, newAddress, newId, newSubject, RECIPES, refusal, setUp, WISHLIST, worked, type Scenario, type ServiceWithRole,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
let both: ServiceWithRole[];
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
  both = [{ service: s.wishlist.id }, { service: s.recipes.id }];
});
after(() => membership.close());

const signInOf = async (subject: string, audience = WISHLIST) => worked(await s.resolve({ subject, audience })).signIn;
/** The tenancy groups a sign-in has at a service, by name, and the one it works in. */
const groupsOf = async (subject: string, audience = WISHLIST) => {
  const { tenancyGroups, defaultTenantId } = await signInOf(subject, audience);
  const names: string[] = tenancyGroups.map((group: any) => group.name);
  return { names, worksIn: tenancyGroups.find((group: any) => group.tenantId === defaultTenantId).name as string };
};
/** Somebody whose tenancy group goes by a name of its own. */
const named = async (name: string, services = both) => {
  const { code, invite } = await s.makeCode(services, name);
  const subject = newSubject();
  const { signIn } = worked(await s.useCode({ subject }, code));
  const id: string = (await s.get('invite', invite.id)).usedBy;
  const { ownTenancyGroup } = await s.get('person', id);
  return { id, subject, name, group: ownTenancyGroup as string, tenantId: signIn.defaultTenantId as string };
};

const GOOD_NAMES = [
  'x'.repeat(40), 'Ana', "O'Neil", 'J. R.-R.', '7', '.', '\u6797\u5bb6', '\u0661', 'n\u0303a', '\u0915\u093f\u0924\u093e\u092c', '\u{20000}'.repeat(40),
];
const BAD_NAMES = [
  '', ' ', ' Ana', 'Ana ', 'x'.repeat(41), 'a\nb', 'a\tb', 'a\u00a0b', 'a@b', 'a_b', 'a,b', '"a"', 'a/b', '\ud83c\udfe0', '\u0301a', 'a \u0301', '1\u0301',
  'a\u200db', 'a\ufe0f', '\u115f', '\u1160', '\u3164', '\uffa0', 'a\u20ddb', '\u00bd', '\u2167', 'a\u2010b', 'a\ud800', '\u2018a', '\u{20000}'.repeat(41),
];

// @spec(entities.tenancy-group.rules.first-name)
describe('the first name of a tenancy group', () => {
  it('is its person\'s name when that fits', async () => {
    // A person's name is at most 64 as JavaScript counts them, and a group's 40 code points.
    for (const name of GOOD_NAMES.filter((each) => each.length <= 64)) {
      assert.equal((await s.get('tenancyGroup', (await named(name)).group)).name, name.normalize('NFC'), name);
    }
    const curly = await named('O\u2019Neil');
    assert.equal((await s.get('person', curly.id)).name, 'O\u2019Neil');
    assert.equal((await s.get('tenancyGroup', curly.group)).name, "O'Neil");
  });

  it('is "Group" and its tenant ID when it doesn\'t', async () => {
    for (const name of ['Ana (work)', 'ana@example.org', 'x'.repeat(41), '\ud83c\udfe0 home']) {
      const { group, tenantId } = await named(name);
      const made = await s.get('tenancyGroup', group);
      assert.deepEqual([made.name, made.tenantId], [`Group ${tenantId}`, tenantId]);
    }
  });

  it('doesn\'t follow the person\'s name afterwards', async () => {
    const { id, group } = await named('Bo');
    await s.edit('renamePerson', { id, name: 'Bob' });
    assert.equal((await s.get('tenancyGroup', group)).name, 'Bo');
  });
});

// @spec(entities.tenancy-group.properties.name)
describe('renaming a tenancy group', () => {
  it('saves the name in NFC with a straight apostrophe, and shows it at the next sign-in', async () => {
    const { group, subject } = await named('Home');
    for (const name of GOOD_NAMES) {
      assert.equal((await s.edit('renameTenancyGroup', { id: group, name })).tenancyGroup.name, name.normalize('NFC'), name);
    }
    await s.edit('renameTenancyGroup', { id: group, name: 'Rook\u2019s Cafe\u0301' });
    assert.deepEqual((await groupsOf(subject)).names, ["Rook's Caf\u00e9"]);
  });

  it('refuses a name that breaks its format, and an unknown group', async () => {
    const { group } = await named('Home');
    const before = await s.get('tenancyGroup', group);
    for (const name of BAD_NAMES) assert.equal((await s.tryEdit('renameTenancyGroup', { id: group, name })).code, BAD_INPUT, JSON.stringify(name));
    assert.deepEqual(await s.get('tenancyGroup', group), before);
    assert.equal(refusal(await s.tryEdit('renameTenancyGroup', { id: newId(), name: 'x' })), 'NotFound');
  });
});

// @spec(entities.tenancy-group.rules.chosen-id)
describe('giving a tenancy group another tenant ID', () => {
  it('holds in every service, for everyone in it', async () => {
    const [one, two] = [await named('One'), await named('Two')];
    await s.putIn(two.id, one.group);
    const tenantId = newId();
    const { tenancyGroup } = await s.edit('changeTenantId', { id: one.group, tenantId });
    assert.deepEqual([tenancyGroup.id, tenancyGroup.tenantId, tenancyGroup.name], [one.group, tenantId, 'One']);
    for (const audience of [WISHLIST, RECIPES]) assert.equal((await signInOf(one.subject, audience)).defaultTenantId, tenantId);
    assert.equal((await signInOf(two.subject)).defaultTenantId, tenantId);
    // Back again, and once more, which changes nothing.
    await s.edit('changeTenantId', { id: one.group, tenantId: one.tenantId });
    const before = await s.everything();
    await s.edit('changeTenantId', { id: one.group, tenantId: one.tenantId });
    assert.deepEqual(await s.everything(), before);
  });

  it('changes a name that is still "Group" and the ID along with it', async () => {
    const { group } = await named('ana@example.com');
    const [first, second] = [newId(), newId()];
    assert.equal((await s.edit('changeTenantId', { id: group, tenantId: first })).tenancyGroup.name, `Group ${first}`);
    await s.edit('renameTenancyGroup', { id: group, name: `Group ${second}` });
    assert.equal((await s.edit('changeTenantId', { id: group, tenantId: first })).tenancyGroup.name, `Group ${second}`);
  });

  it('refuses one that another group has, a removed person\'s included, and says which', async () => {
    const [one, two] = [await named('One'), await named('Two')];
    for (const removed of [false, true]) {
      if (removed) await s.remove(two.id);
      const answer = await s.tryEdit('changeTenantId', { id: one.group, tenantId: two.tenantId });
      assert.equal(refusal(answer), 'TenantIdTaken');
      assert.deepEqual(answer.error.tenancyGroup, await s.get('tenancyGroup', two.group));
    }
  });

  it('refuses this service\'s own tenant, another form, and an unknown group', async () => {
    const { group } = await named('One');
    for (const tenantId of [DIRECTORY, 'home', '', newId().slice(1), '123e4567-e89b-12d3-a456-426614174000']) {
      assert.equal((await s.tryEdit('changeTenantId', { id: group, tenantId })).code, BAD_INPUT, tenantId);
    }
    assert.equal(refusal(await s.tryEdit('changeTenantId', { id: newId(), tenantId: newId() })), 'NotFound');
  });
});

// @spec(entities.person.rules.own-id)
describe('giving a person another user ID', () => {
  it('holds in every service, and they stay the same person here', async () => {
    const { id, subject } = await named('One');
    const [before, userId] = [await s.get('person', id), newId()];
    const { person } = await s.edit('changeUserId', { id, userId });
    assert.deepEqual(person, { ...before, version: before.version + 1, userId });
    for (const audience of [WISHLIST, RECIPES]) assert.equal((await signInOf(subject, audience)).userId, userId);
  });

  it('refuses one that another person has, removed or not, and says who', async () => {
    const [one, two] = [await named('One'), await named('Two')];
    const { userId } = await s.get('person', two.id);
    for (const removed of [false, true]) {
      if (removed) await s.remove(two.id);
      const answer = await s.tryEdit('changeUserId', { id: one.id, userId });
      assert.equal(refusal(answer), 'UserIdTaken');
      assert.deepEqual(answer.error.person, await s.get('person', two.id));
    }
  });

  it('refuses another form, and an unknown person', async () => {
    const { id } = await named('One');
    assert.equal((await s.tryEdit('changeUserId', { id, userId: 'rook' })).code, BAD_INPUT);
    assert.equal(refusal(await s.tryEdit('changeUserId', { id: newId(), userId: newId() })), 'NotFound');
  });
});

// @spec(entities.membership)
describe('putting a person in somebody else\'s tenancy group', () => {
  it('holds for that service alone, and they work there', async () => {
    const [ana, rook] = [await named('Ana'), await named('Rook')];
    const { membership: joined } = await s.owner('putInTenancyGroup', { person: rook.id, tenancyGroup: ana.group, service: s.wishlist.id });
    assert.deepEqual(joined, { id: joined.id, person: rook.id, tenancyGroup: ana.group, service: s.wishlist.id });
    assert.deepEqual(await groupsOf(rook.subject), { names: ['Rook', 'Ana'], worksIn: 'Ana' });
    assert.deepEqual(await groupsOf(rook.subject, RECIPES), { names: ['Rook'], worksIn: 'Rook' });
    assert.deepEqual(await groupsOf(ana.subject), { names: ['Ana'], worksIn: 'Ana' });
    assert.equal((await s.accessTo(rook.id)).defaultTenancyGroup, ana.group);
  });

  it('leaves them working where they do when the owner says so', async () => {
    const [ana, rook] = [await named('Ana'), await named('Rook')];
    await s.putIn(rook.id, ana.group, { worksThere: false });
    assert.deepEqual(await groupsOf(rook.subject), { names: ['Rook', 'Ana'], worksIn: 'Rook' });
  });

  // @spec(entities.membership.identity)
  it('changes nothing when they are in it already, not even where they work', async () => {
    const [ana, rook] = [await named('Ana'), await named('Rook')];
    const joined = await s.putIn(rook.id, ana.group, { worksThere: false });
    const before = await s.everything();
    assert.deepEqual(await s.putIn(rook.id, ana.group), joined);
    assert.deepEqual(await s.everything(), before);
  });

  it('lists groups with their own first, then in the order they were put in them', async () => {
    const [b, a, rook] = [await named('B'), await named('A'), await named('Rook')];
    await s.putIn(rook.id, b.group);
    await s.putIn(rook.id, a.group);
    assert.deepEqual((await groupsOf(rook.subject)).names, ['Rook', 'B', 'A']);
  });

  it('is refused for their own, and for a service they may not use', async () => {
    const [ana, rook] = [await named('Ana'), await named('Rook', s.toWishlist)];
    const put = (args: object) => membership.call('owner', 'putInTenancyGroup', { person: rook.id, tenancyGroup: ana.group, service: s.wishlist.id, ...args });
    assert.equal(refusal(await put({ tenancyGroup: rook.group })), 'OwnTenancyGroup');
    assert.equal(refusal(await put({ service: s.recipes.id })), 'ServiceNotAllowed');
    for (const unknown of ['person', 'tenancyGroup', 'service']) assert.equal(refusal(await put({ [unknown]: newId() })), 'NotFound', unknown);
    await s.remove(rook.id);
    assert.equal(refusal(await put({})), 'ServiceNotAllowed');
  });

  // @spec(entities.membership.rules.at-most-sixteen)
  it('is refused beyond 16 for one service, their own included', async () => {
    const rook = await named('Rook');
    const groups: string[] = [];
    for (let i = 0; i < 16; i++) groups.push((await named(`G ${i}`)).group);
    for (const group of groups.slice(0, 15)) await s.putIn(rook.id, group);
    const one = (service: string) => membership.call('owner', 'putInTenancyGroup', { person: rook.id, tenancyGroup: groups[15], service });
    assert.equal(refusal(await one(s.wishlist.id)), 'TooManyTenancyGroups');
    worked(await one(s.recipes.id));
    assert.equal((await signInOf(rook.subject)).tenancyGroups.length, 16);
    // One they are in already is no refusal.
    await s.putIn(rook.id, groups[0]!);
  });
});

describe('taking a person out of a tenancy group', () => {
  // @spec(entities.service-access.rules.works-where-they-are)
  it('ends it for that service, and they work in their own when it was where they worked', async () => {
    const [ana, bo, rook] = [await named('Ana'), await named('Bo'), await named('Rook')];
    const inAna = await s.putIn(rook.id, ana.group);
    await s.putIn(rook.id, ana.group, { service: s.recipes.id });
    const inBo = await s.putIn(rook.id, bo.group, { worksThere: false });
    assert.deepEqual(await s.owner('removeFromTenancyGroup', { id: inBo.id }), { id: inBo.id, errors: [] });
    assert.deepEqual(await groupsOf(rook.subject), { names: ['Rook', 'Ana'], worksIn: 'Ana' });
    await s.owner('removeFromTenancyGroup', { id: inAna.id });
    assert.deepEqual(await groupsOf(rook.subject), { names: ['Rook'], worksIn: 'Rook' });
    assert.deepEqual(await groupsOf(rook.subject, RECIPES), { names: ['Rook', 'Ana'], worksIn: 'Ana' });
    assert.equal(refusal(await membership.call('owner', 'removeFromTenancyGroup', { id: inAna.id })), 'NotFound');
  });

  // @spec(entities.membership.rules.only-where-allowed)
  it('happens with their access to the service, and being let in again brings nothing back', async () => {
    const [ana, rook] = [await named('Ana'), await named('Rook')];
    await s.putIn(rook.id, ana.group);
    const inRecipes = await s.putIn(rook.id, ana.group, { service: s.recipes.id });
    await s.owner('removeServiceAccess', { id: (await s.accessTo(rook.id)).id });
    assert.deepEqual(await s.all('memberships', { person: rook.id }), [inRecipes]);
    await s.letIn(rook.id);
    assert.deepEqual(await groupsOf(rook.subject), { names: ['Rook'], worksIn: 'Rook' });
  });
});

describe('changing which tenancy group a person works in', () => {
  it('takes their own, or one they are in for that service, and no other', async () => {
    const [ana, bo, rook] = [await named('Ana'), await named('Bo'), await named('Rook')];
    await s.putIn(rook.id, ana.group, { worksThere: false });
    await s.putIn(rook.id, bo.group, { service: s.recipes.id });
    const { id } = await s.accessTo(rook.id);
    for (const [group, name] of [[ana.group, 'Ana'], [ana.group, 'Ana'], [rook.group, 'Rook']] as const) {
      assert.equal((await s.edit('changeDefaultTenancyGroup', { id, tenancyGroup: group })).serviceAccess.defaultTenancyGroup, group);
      assert.equal((await groupsOf(rook.subject)).worksIn, name);
    }
    assert.equal(refusal(await s.tryEdit('changeDefaultTenancyGroup', { id, tenancyGroup: bo.group })), 'NotInTenancyGroup');
    assert.equal(refusal(await s.tryEdit('changeDefaultTenancyGroup', { id, tenancyGroup: newId() })), 'NotFound');
    assert.equal(refusal(await s.tryEdit('changeDefaultTenancyGroup', { id: newId(), tenancyGroup: ana.group })), 'NotFound');
  });
});

// @spec(entities.invite.properties.tenancy-group)
describe('an invite that names a tenancy group', () => {
  // @spec(entities.invite.properties.lapses-at)
  it('waits 7 days by code and 30 by address', async () => {
    const { group } = await named('Ana');
    const invites = [(await s.makeCode(s.toWishlist, undefined, group)).invite, await s.awaitAddress(newAddress(), s.toWishlist, group)];
    assert.deepEqual(invites.map((invite) => (Date.parse(invite.lapsesAt) - Date.parse(invite.madeAt)) / DAY), [7, 30]);
    assert.deepEqual(invites.map((invite) => invite.tenancyGroup), [group, group]);
    const answer = await membership.call('owner', 'createInviteCode', { intendedFor: 'Rook', services: s.toWishlist, tenancyGroup: newId() });
    assert.equal(refusal(answer), 'NotFound');
  });

  it('puts a new person in it too, in each service it opens, where they work', async () => {
    const ana = await named('Ana');
    const [byCode, byAddress] = [newSubject(), newSubject()];
    worked(await s.useCode({ subject: byCode }, (await s.makeCode(both, 'Rook', ana.group)).code));
    const address = newAddress();
    await s.awaitAddress(address, both, ana.group);
    worked(await s.resolve({ subject: byAddress, address }));
    for (const subject of [byCode, byAddress]) {
      for (const audience of [WISHLIST, RECIPES]) {
        const { names, worksIn } = await groupsOf(subject, audience);
        assert.deepEqual([names.length, names[1], worksIn], [2, 'Ana', 'Ana']);
      }
    }
  });

  // @spec(entities.invite.rules.gives-only-new-services)
  it('changes nothing at a service the person may already use', async () => {
    const [ana, rook] = [await named('Ana'), await named('Rook', s.toWishlist)];
    const before = await s.accessTo(rook.id);
    const services = [{ service: s.wishlist.id, otherRoles: [s.role.EDITOR] }, { service: s.recipes.id, otherRoles: [s.role.COOK] }];
    worked(await s.useCode({ subject: rook.subject, audience: RECIPES }, (await s.makeCode(services, undefined, ana.group)).code));
    assert.deepEqual(await s.accessTo(rook.id), before);
    assert.deepEqual(await groupsOf(rook.subject), { names: ['Rook'], worksIn: 'Rook' });
    assert.deepEqual(await groupsOf(rook.subject, RECIPES), { names: ['Rook', 'Ana'], worksIn: 'Ana' });
    assert.deepEqual((await signInOf(rook.subject, RECIPES)).otherRoles, ['COOK']);
  });

  it('makes no difference when it is the person\'s own', async () => {
    const rook = await named('Rook', s.toWishlist);
    worked(await s.useCode({ subject: rook.subject, audience: RECIPES }, (await s.makeCode(s.toRecipes, undefined, rook.group)).code));
    assert.deepEqual(await groupsOf(rook.subject, RECIPES), { names: ['Rook'], worksIn: 'Rook' });
    assert.deepEqual(await s.all('memberships', { person: rook.id }), []);
  });

  it('can name a removed person\'s group, and is replaced whatever group it names', async () => {
    const [ana, bo] = [await named('Ana'), await named('Bo')];
    await s.remove(ana.id);
    const first = await s.makeCode(s.toWishlist, 'Same', ana.group);
    const second = await s.makeCode(s.toWishlist, 'Same', bo.group);
    assert.equal(second.replacedInvite.id, first.invite.id);
    assert.equal(await s.inviteStatus(first.invite.id), 'WITHDRAWN');
  });
});
