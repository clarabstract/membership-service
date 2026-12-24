import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { newId } from 'service-surfaces-host';
import { handlers } from '../src/handlers.ts';
import { DIRECTORY, startMembership, uuid, type CallerName, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import { ISSUER, newAddress, newSubject, RECIPES, refusal, setUp, WISHLIST, worked, type Scenario } from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const BAD_INPUT = -32602;
const NOT_ALLOWED = -32003;
const SIGN_IN_OPERATIONS = ['resolveSignIn', 'useSignInCode'];

/** Runs SQL in the directory tenant as the role that owns the tables. */
const asOwnerOfTables = (work: (tx: any) => Promise<unknown>) =>
  membership.database.owner.begin(async (tx) => {
    await tx`select set_config('app.tenant_id', ${uuid(DIRECTORY)}, true)`;
    await work(tx);
  });

// @spec(framework-runtime:requirements.memberships.owner-manages)
describe('who may call what', () => {
  it('is the owner for everything but the two sign-in operations, and the Action for those alone', async () => {
    const allowed = async (caller: CallerName, operation: string) => (await membership.call(caller, operation)).code !== NOT_ALLOWED;
    for (const operation of Object.keys(handlers)) {
      const isSignIn = SIGN_IN_OPERATIONS.includes(operation);
      assert.equal(await allowed('owner', operation), !isSignIn, `owner, ${operation}`);
      assert.equal(await allowed('action', operation), isSignIn, `action, ${operation}`);
      assert.equal(await allowed('other', operation), false, `other, ${operation}`);
    }
  });

  it('shows on the admin page: the owner gets a form for all but the sign-in operations', async () => {
    const answer = await fetch(`${membership.address}/admin/description.json`, {
      headers: { Authorization: `Bearer ${await membership.token('owner')}` },
    });
    const { operations } = (await answer.json()) as { operations: { name: string }[] };
    const expected = Object.keys(handlers).filter((operation) => !SIGN_IN_OPERATIONS.includes(operation));
    assert.deepEqual(operations.map((operation) => operation.name).sort(), expected.sort());
  });

  it('needs a token on JSON-RPC and GraphQL', async () => {
    for (const path of ['/jsonrpc', '/graphql']) {
      const answer = await fetch(`${membership.address}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.equal(answer.status, 401, path);
    }
  });

  it('leaves REST, Connect and MCP off', async () => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${await membership.token('owner')}` };
    for (const path of ['/mcp', '/api/people', '/membership.v1.MembershipService/People']) {
      assert.equal((await fetch(`${membership.address}${path}`, { method: 'POST', headers, body: '{}' })).status, 404, path);
    }
  });
});

// @spec(framework-runtime:requirements.memberships.invited-by)
describe('who invited a person', () => {
  const invitedBy = async (id: string) => {
    const person = await s.owner('person', { id });
    return [person.invitedByPerson, person.invite];
  };

  it('is the owner directly, with the invite and the time, and stays so through everything after', async () => {
    const { id, subject, invite } = await s.newPerson();
    const before = await s.owner('person', { id });
    assert.deepEqual(await invitedBy(id), [null, invite.id]);
    assert.ok(Math.abs(Date.parse(before.joinedAt) - Date.now()) < 60_000);

    // A later invite, by address or by code, doesn't take its place.
    const address = newAddress();
    const later = await s.awaitAddress(address, [{ service: s.recipes.id }]);
    worked(await s.resolve({ subject, email: address }));
    assert.equal((await s.owner('invite', { id: later.id })).usedBy, id);
    assert.equal(refusal(await membership.call('owner', 'withdrawInvite', { id: invite.id })), 'InviteNotWaiting');
    await s.owner('renamePerson', { id, name: 'Rook' });
    await s.owner('removePerson', { id });
    const removed = await s.owner('person', { id });
    assert.deepEqual(removed, { ...before, name: 'Rook', defaultTenancyGroup: null, addresses: [...before.addresses, address] });

    // The same sign-in is still the same person.
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
    assert.equal(worked(await s.useCode({ subject }, (await s.makeCode()).code)).signIn.userId, id);
    assert.deepEqual(await invitedBy(id), [null, invite.id]);
  });

  it('can be a person, whose invited people the owner lists a page at a time', async () => {
    const inviter = await s.newPerson();
    // No operation lets a person invite anyone yet, so their rows are written here.
    const invited = Array.from({ length: 3 }, newId);
    for (const id of invited) {
      await membership.asLogin((tx) => tx`
        insert into person (tenant_id, id, name, invite_id, invited_by_person_id)
        values (${uuid(DIRECTORY)}, ${id}, 'Guest', ${uuid(inviter.invite.id)}, ${uuid(inviter.id)})`);
    }
    await s.owner('removePerson', { id: inviter.id });
    const first = await s.owner('people', { invitedByPerson: inviter.id, first: 2 });
    const second = await s.owner('people', { invitedByPerson: inviter.id, first: 2, after: first.next });
    const listed = [...first.items, ...second.items];
    assert.deepEqual(listed.map((person: any) => uuid(person.id)), invited);
    assert.ok(listed.every((person: any) => person.invitedByPerson === inviter.id));
    assert.equal(second.next, null);
  });

  it("can't be changed or lost by any statement of the service's own login", async () => {
    const { id, invite } = await s.newPerson({ verifiedEmail: newAddress() });
    const other = await s.newPerson();
    await s.makeAccountCode(id);
    const [person, made, othersInvite] = [uuid(id), uuid(invite.id), uuid(other.invite.id)];
    const statements = [
      `update person set invite_id = '${othersInvite}' where id = '${person}'`,
      `update person set created_at = now() where id = '${person}'`,
      `update person set id = gen_random_uuid() where id = '${person}'`,
      `delete from person where id = '${person}'`,
      `update person set invited_by_person_id = '${uuid(other.id)}' where id = '${person}'`,
      `update invite set used_by_person_id = '${uuid(other.id)}' where id = '${made}'`,
      `update invite set used_at = now() where id = '${made}'`,
      `update invite set created_at = now() where id = '${made}'`,
      `update invite set status = 'WAITING', used_by_person_id = null, used_at = null where id = '${made}'`,
      `delete from invite where id = '${made}'`,
      `delete from invite_service where invite_id = '${made}'`,
      `update invite_service set role = 'ADMIN' where invite_id = '${made}'`,
      `update sign_in_method set person_id = '${uuid(other.id)}' where person_id = '${person}'`,
      `delete from sign_in_method where person_id = '${person}'`,
      `update person_address set person_id = '${uuid(other.id)}' where person_id = '${person}'`,
      `delete from person_address where person_id = '${person}'`,
      `delete from account_code where person_id = '${person}'`,
      'truncate person cascade',
      'alter table person disable trigger all',
      'set session_replication_role = replica',
    ];
    for (const statement of statements) {
      await assert.rejects(membership.asLogin((tx) => tx.unsafe(statement)), /kept as it is|may change|permission denied|must be owner/, statement);
    }
    assert.deepEqual(await invitedBy(id), [null, invite.id]);
  });
});

// @spec(entities.invite.rules.code-kept-as-hash)
// @spec(entities.account-code.rules.kept-as-hash)
describe('a code in the database', () => {
  it('is in no row of any table in the form it is shown or typed, whether made, used, or typed in vain', async () => {
    const used = await s.makeCode();
    worked(await s.useCode({ subject: newSubject() }, used.code));
    const { id } = await s.newPerson();
    const codes = [used.code, (await s.makeCode()).code, (await s.makeAccountCode(id)).code, 'ABCD-EFGH-JKMN-PQRS'];
    await s.useCode({ subject: newSubject() }, codes.at(-1)!);
    // One keyed change, so that the key table has a row to look through.
    await s.owner('createTenancyGroup', { name: 'Kept answer', idempotencyKey: 'kept-answer' });
    let everything = '';
    await asOwnerOfTables(async (tx) => {
      const tables = await tx`select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname !~ '^(pg_|information_schema)'`;
      for (const { name } of tables) {
        const [{ text }] = await tx.unsafe(`select coalesce(string_agg(to_jsonb(t)::text, E'\\n'), '') as text from ${name} t`);
        everything += `${name}\n${text}\n`;
      }
    });
    assert.ok(everything.includes('Kept answer') && everything.includes('kept-answer'));
    const plain = everything.toUpperCase().replaceAll('-', '');
    for (const code of codes) assert.ok(!plain.includes(code.replaceAll('-', '')), code);
  });

  it('can be in no kept answer: what makes or takes a code refuses an idempotency key', async () => {
    const args = { intendedFor: 'Rook', services: [{ service: s.wishlist.id }], idempotencyKey: 'again' };
    assert.equal((await membership.call('owner', 'createInviteCode', args)).code, BAD_INPUT);
    const { id } = await s.newPerson();
    assert.equal((await membership.call('owner', 'createAccountCode', { person: id, idempotencyKey: 'again' })).code, BAD_INPUT);
    const signIn = { audience: WISHLIST, issuer: ISSUER, subject: newSubject(), idempotencyKey: 'again' };
    assert.equal((await membership.call('action', 'resolveSignIn', signIn)).code, BAD_INPUT);
    assert.equal((await membership.call('action', 'useSignInCode', { ...signIn, code: 'x' })).code, BAD_INPUT);
  });
});

// @spec(framework-runtime:requirements.memberships.current-groups-in-token)
describe('what the owner changes', () => {
  it('shows at the next sign-in: groups, their names, the default and the role', async () => {
    const { id, subject } = await s.newPerson();
    const { tenancyGroup: cabin } = await s.owner('createTenancyGroup', { name: 'Cabin' });
    const { code } = await s.owner('createInviteCode', { intendedFor: 'x', services: [{ service: s.recipes.id }], tenancyGroup: cabin.id });
    worked(await s.useCode({ subject, audience: RECIPES }, code));
    const answer = async () => worked(await s.resolve({ subject })).signIn;
    assert.equal((await answer()).defaultTenancyGroupId, s.tenancyGroup.id);
    assert.deepEqual((await answer()).tenancyGroups.map((group: any) => group.name), ['Home', 'Cabin']);

    await s.owner('renameTenancyGroup', { id: cabin.id, name: 'The cabin' });
    const { items } = await s.owner('memberships', { person: id });
    await s.owner('removeMember', { id: items[0].id });
    assert.deepEqual((await answer()).tenancyGroups, [{ tenancyGroupId: cabin.id, name: 'The cabin' }]);
    assert.equal((await answer()).defaultTenancyGroupId, cabin.id);

    await s.owner('removeMember', { id: items[1].id });
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
    assert.equal(refusal(await membership.call('owner', 'removeMember', { id: items[1].id })), 'NotFound');
  });

  it('ends one service and leaves the others', async () => {
    const { id, subject } = await s.newPerson();
    await s.owner('allowService', { person: id, service: s.recipes.id });
    const { items } = await s.owner('serviceAccesses', { person: id, service: s.wishlist.id });
    await s.owner('removeServiceAccess', { id: items[0].id });
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
    worked(await s.resolve({ subject, audience: RECIPES }));
  });

  it('lets nobody in to a service that has another audience since', async () => {
    const audience = 'https://old.example.org/mcp';
    const { service } = await s.owner('addService', { name: 'Old', audience });
    const { id, subject } = await s.newPerson();
    await s.owner('allowService', { person: id, service: service.id });
    worked(await s.resolve({ subject, audience }));
    await s.owner('changeServiceAudience', { id: service.id, audience: 'https://new.example.org/mcp' });
    assert.equal(refusal(await s.resolve({ subject, audience })), 'InviteNeeded');
    worked(await s.resolve({ subject, audience: 'https://new.example.org/mcp' }));
    const taken = await membership.call('owner', 'changeServiceAudience', { id: service.id, audience: WISHLIST });
    assert.equal(taken.error.service.id, s.wishlist.id);
    assert.equal(refusal(await membership.call('owner', 'addService', { name: 'Twin', audience: WISHLIST })), 'AudienceTaken');
    assert.equal((await s.owner('renameService', { id: service.id, name: 'New' })).service.name, 'New');
    assert.equal((await s.owner('service', { id: service.id })).name, 'New');
  });
});

// @spec(entities.tenancy-group.properties.name)
describe('a name', () => {
  const create = (name: string) => membership.call('owner', 'createTenancyGroup', { name });

  it('is saved trimmed and in NFC, up to 64 characters', async () => {
    assert.equal(worked(await create('  Cafe\u0301 ')).tenancyGroup.name, 'Caf\u00e9');
    assert.equal(worked(await create('🏠'.repeat(64))).tenancyGroup.name, '🏠'.repeat(64));
    assert.equal(worked(await create('👩‍👧 home')).tenancyGroup.name, '👩‍👧 home');
  });

  it('is refused with control, text-direction or invisible characters, empty or too long', async () => {
    for (const name of ['', '  ', 'a\u0000b', 'a\nb', 'a\u202eb', 'a\u2066b', 'a\u200eb', 'a\u200bb', '\u200d', 'x'.repeat(65)]) {
      assert.equal((await create(name)).code, BAD_INPUT, JSON.stringify(name));
    }
  });
});

describe('what the admin page reads', () => {
  it('finds each thing by its ID, and nothing for an unknown one', async () => {
    const { id } = await s.newPerson();
    const { accountCode } = await s.makeAccountCode(id);
    const one = async (list: string, args: object = {}) => (await s.owner(list, { first: 1, ...args })).items[0];
    const known: Record<string, any> = {
      service: s.wishlist, tenancyGroup: s.tenancyGroup, person: await one('people'), signInMethod: await one('signInMethods', { person: id }),
      membership: await one('memberships', { tenancyGroup: s.tenancyGroup.id }), serviceAccess: await one('serviceAccesses', { person: id }),
      invite: await one('invites', { status: 'USED' }), accountCode: await one('accountCodes', { person: id, status: 'WAITING' }),
    };
    assert.equal(known['accountCode'].id, accountCode.id);
    for (const [query, thing] of Object.entries(known)) {
      assert.deepEqual(await s.owner(query, { id: thing.id }), thing, query);
      assert.equal(refusal(await membership.call('owner', query, { id: DIRECTORY })), 'NotFound', query);
    }
  });

  it('refuses a page of nothing and a made-up cursor', async () => {
    for (const args of [{ first: 0 }, { after: 'x' }, { after: '9'.repeat(19) }]) {
      assert.equal((await membership.call('owner', 'invites', args)).code, BAD_INPUT);
    }
  });

  it('is served by the service itself', async () => {
    const answer = await fetch(`${membership.address}/admin`);
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type') ?? '', /text\/html/);
  });
});
