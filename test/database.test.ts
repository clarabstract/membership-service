// What only the tables' side can show: what happens when calls come at the
// same moment, what the database itself refuses, and what it holds of a code.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { TransactionSql } from 'postgres';
import { newId } from 'service-surfaces-host';
import { lockAddress, lockPerson } from '../src/locks.ts';
import { DIRECTORY, startMembership, uuid, type Answer, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';

const ISSUER = 'https://issuer.example.org/';
const WISHLIST = 'https://wishlist.example.org/mcp';
const RECIPES = 'https://recipes.example.org/mcp';

let membership: RunningMembership;
let wishlist: string;
let recipes: string;
before(async () => {
  membership = await startMembership(testServer());
  wishlist = (await action('makeServiceKnown', { audience: WISHLIST, name: 'Wishlist' })).service.id;
  recipes = (await action('makeServiceKnown', { audience: RECIPES, name: 'Recipes' })).service.id;
});
after(() => membership.close());

function worked(answer: Answer): any {
  assert.ok(answer.result !== undefined, JSON.stringify(answer));
  return answer.result;
}
/** The declared error a call ended with, or undefined when it worked. */
function refusal(answer: Answer): string | undefined {
  if (answer.result !== undefined) return undefined;
  const type = answer.error?.__typename ?? answer.error?.type;
  assert.ok(type !== undefined, JSON.stringify(answer));
  return type;
}
const count = (answers: Answer[], error: string | undefined) => answers.filter((answer) => refusal(answer) === error).length;
const atOnce = (times: number, call: (i: number) => Promise<Answer>) => Promise.all(Array.from({ length: times }, (_, i) => call(i)));

const action = async (operation: string, args: object) => worked(await membership.call('action', operation, args));
const owner = async (operation: string, args: object) => worked(await membership.call('owner', operation, args));

let made = 0;
const newAddress = () => `person${++made}@example.org`;
const newSubject = (provider = 'google-oauth2') => `${provider}|${++made}`;

interface SignIn {
  subject: string;
  address?: string;
  audience?: string;
  providerVouches?: boolean;
}
const signIn = (given: SignIn) => ({ audience: WISHLIST, issuer: ISSUER, providerVouches: true, ...given });
const resolve = (given: SignIn) => membership.call('action', 'resolveSignIn', signIn(given));
const useCode = (given: SignIn, code: string) => membership.call('action', 'useSignInCode', { ...signIn(given), code });
const awaitAddress = (address: string, more: object = {}) =>
  membership.call('owner', 'addPersonByAddress', { address, services: [{ service: wishlist }], ...more });
const makeCode = (intendedFor = `Guest ${++made}`): Promise<{ code: string; invite: any }> =>
  owner('createInviteCode', { intendedFor, services: [{ service: wishlist }] });
const inviteStatus = async (id: string) => (await owner('invite', { id })).status;
const addressesOf = async (person: string): Promise<any[]> => (await owner('personAddresses', { person })).items;

/** Somebody who got in with a code, by a way to sign in and an address of their own. */
async function newPerson() {
  const given = { subject: newSubject(), address: newAddress() };
  const { invite, code } = await makeCode();
  const id: string = worked(await useCode(given, code)).signIn.userId;
  return { id, invite, ...given };
}
async function removed() {
  const person = await newPerson();
  await owner('removePerson', { id: person.id });
  return { ...person, addressId: (await addressesOf(person.id))[0].id as string };
}

/** Starts the calls while a lock stops them, each once the one before it waits, and then lets them go in that order. */
async function inTurn(hold: (tx: TransactionSql) => Promise<unknown>, ...calls: (() => Promise<Answer>)[]): Promise<Answer[]> {
  const started: Promise<Answer>[] = [];
  await membership.asLogin(async (tx) => {
    await hold(tx);
    for (const call of calls) {
      started.push(call());
      for (let tries = 0; ; tries++) {
        const [found] = await membership.asLogin((other) => other`
          select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
        if (found!['waiting'] === started.length) break;
        assert.ok(tries < 500, `call ${started.length} doesn't wait for the lock`);
        await new Promise((next) => setTimeout(next, 10));
      }
    }
  });
  return Promise.all(started);
}
const holdPerson = (id: string) => (tx: TransactionSql) => lockPerson(tx, uuid(id));
const holdAddress = (address: string) => (tx: TransactionSql) => lockAddress(tx, address);
const holdGroup = (tx: TransactionSql) => tx`select id from tenancy_group for update`;

// First, because the group can be removed only until an invite is made.
describe('the tenancy group', () => {
  // @spec(entities.tenancy-group.identity)
  it('is one, when several are made at once', async () => {
    const answers = await atOnce(6, (i) => membership.call('owner', 'createTenancyGroup', { name: `Home ${i}` }));
    assert.equal(count(answers, undefined), 1);
    assert.equal(count(answers, 'TenancyGroupExists'), 5);
    assert.equal((await owner('tenancyGroups', {})).items.length, 1);
  });

  // @spec(entities.tenancy-group.rules.removed-only-unused)
  it('is either removed or has an invite, when both are asked for at once', async () => {
    const [first] = (await owner('tenancyGroups', {})).items;
    const remove = (id: string) => () => membership.call('owner', 'removeTenancyGroup', { id });
    const invite = () => awaitAddress(newAddress());
    const removedFirst = await inTurn(holdGroup, remove(first.id), invite);
    assert.deepEqual(removedFirst.map(refusal), [undefined, 'TenancyGroupNeeded']);
    const { id } = (await owner('createTenancyGroup', { name: 'Home' })).tenancyGroup;
    const invitedFirst = await inTurn(holdGroup, invite, remove(id));
    assert.deepEqual(invitedFirst.map(refusal), [undefined, 'TenancyGroupUsed']);
  });
});

// @spec(entities.service.identity)
it('one audience made known several times at once is one service', async () => {
  const audience = 'https://twice.example.org/mcp';
  const answers = await atOnce(6, () => membership.call('action', 'makeServiceKnown', { audience, name: 'Twice' }));
  assert.equal(new Set(answers.map((answer) => worked(answer).service.id)).size, 1);
  assert.equal((await owner('services', {})).items.filter((service: any) => service.audience === audience).length, 1);
});

describe('a code used or made at the same moment', () => {
  // @spec(entities.invite.lifecycles.status.transitions.use-code)
  it('lets in one of many sign-ins', async () => {
    for (let round = 0; round < 3; round++) {
      const { code } = await makeCode();
      const before = (await membership.asLogin((tx) => tx`select id from person`)).length;
      const answers = await atOnce(8, () => useCode({ subject: newSubject(), address: newAddress() }, code));
      assert.deepEqual([count(answers, undefined), count(answers, 'CodeRefused')], [1, 7]);
      assert.equal((await membership.asLogin((tx) => tx`select id from person`)).length, before + 1);
    }
  });

  // @spec(entities.sign-in-method.identity)
  it('makes one person when it is one sign-in that uses it several times', async () => {
    const { code } = await makeCode();
    const given = { subject: newSubject(), address: newAddress() };
    const answers = await atOnce(6, () => useCode(given, code));
    assert.equal(new Set(answers.map((answer) => worked(answer).signIn.userId)).size, 1);
  });

  it('makes one person when one sign-in uses two good codes, and the other code still waits', async () => {
    for (let round = 0; round < 5; round++) {
      const codes = [await makeCode(), await makeCode()];
      const given = { subject: newSubject(), address: newAddress() };
      const answers = await Promise.all(codes.map(({ code }) => useCode(given, code)));
      assert.equal(new Set(answers.map((answer) => worked(answer).signIn.userId)).size, 1);
      const statuses = await Promise.all(codes.map(({ invite }) => inviteStatus(invite.id)));
      assert.deepEqual(statuses.sort(), ['USED', 'WAITING']);
    }
  });

  // @spec(entities.account-code.lifecycles.status.transitions.withdraw)
  it('adds a way to sign in or not, when it is an account code withdrawn or replaced meanwhile', async () => {
    for (const operation of ['withdrawAccountCode', 'createAccountCode']) {
      for (const useFirst of [true, false]) {
        const { id } = await newPerson();
        const { code, accountCode } = await owner('createAccountCode', { person: id });
        const end = () => membership.call('owner', operation, operation === 'createAccountCode' ? { person: id } : { id: accountCode.id });
        const addWay = () => useCode({ subject: newSubject(), address: newAddress() }, code);
        const hold = (tx: TransactionSql) =>
          operation === 'createAccountCode' ? lockPerson(tx, uuid(id)) : tx`select id from account_code where id = ${uuid(accountCode.id)} for update`;
        const answers = await inTurn(hold, ...(useFirst ? [addWay, end] : [end, addWay]));
        const second = useFirst ? (operation === 'createAccountCode' ? undefined : 'AccountCodeNotWaiting') : 'CodeRefused';
        assert.deepEqual(answers.map(refusal), [undefined, second]);
        assert.equal((await owner('accountCode', { id: accountCode.id })).status, useFirst ? 'USED' : 'WITHDRAWN');
        assert.equal((await owner('signInMethods', { person: id })).items.length, useFirst ? 2 : 1);
      }
    }
  });

  // @spec(entities.account-code.lifecycles.status.transitions.use)
  it('adds one way to sign in when it is an account code', async () => {
    const { id } = await newPerson();
    const { code } = await owner('createAccountCode', { person: id });
    const answers = await atOnce(6, () => useCode({ subject: newSubject(), address: newAddress() }, code));
    assert.deepEqual([count(answers, undefined), count(answers, 'CodeRefused')], [1, 5]);
    assert.equal((await owner('signInMethods', { person: id })).items.length, 2);
  });

  // @spec(entities.invite.identity)
  it('leaves one waiting when several are made for one label', async () => {
    const codes = await atOnce(6, () => membership.call('owner', 'createInviteCode', { intendedFor: 'Ben', services: [{ service: wishlist }] }));
    const statuses = await Promise.all(codes.map((answer) => inviteStatus(worked(answer).invite.id)));
    assert.deepEqual(statuses.sort(), ['WAITING', ...Array(5).fill('WITHDRAWN')]);
    const replaced = codes.map((answer) => worked(answer).replacedInvite?.id);
    assert.equal(new Set(replaced).size, 6);
    assert.equal(replaced.filter((id) => id == null).length, 1);
  });

  // @spec(entities.account-code.identity)
  it('leaves one waiting when several are made for one account', async () => {
    const { id } = await newPerson();
    await atOnce(6, () => membership.call('owner', 'createAccountCode', { person: id }));
    assert.equal((await owner('accountCodes', { person: id, status: 'WAITING' })).items.length, 1);
    assert.equal((await owner('accountCodes', { person: id, status: 'WITHDRAWN' })).items.length, 5);
  });

  it('is either used or withdrawn', async () => {
    for (let round = 0; round < 5; round++) {
      const { code, invite } = await makeCode();
      const [used, withdrawn] = await Promise.all([
        useCode({ subject: newSubject(), address: newAddress() }, code), membership.call('owner', 'withdrawInvite', { id: invite.id }),
      ]);
      const outcome = [refusal(used), refusal(withdrawn), await inviteStatus(invite.id)];
      assert.deepEqual(outcome, outcome[0] === undefined ? [undefined, 'InviteNotWaiting', 'USED'] : ['CodeRefused', undefined, 'WITHDRAWN']);
    }
  });
});

describe('an address at the same moment', () => {
  // @spec(entities.invite.lifecycles.status.transitions.accept-address)
  it('that an invite waits for lets in one of several sign-ins', async () => {
    const address = newAddress();
    worked(await awaitAddress(address));
    const answers = await atOnce(6, () => resolve({ subject: newSubject(), address }));
    assert.deepEqual([count(answers, undefined), count(answers, 'InviteNeeded')], [1, 5]);
  });

  it('that an invite waits for makes one person of one sign-in that comes several times', async () => {
    const address = newAddress();
    const { invite } = worked(await awaitAddress(address));
    const subject = newSubject();
    const answers = await atOnce(6, () => resolve({ subject, address }));
    const [id, ...others] = new Set(answers.map((answer) => worked(answer).signIn.userId));
    assert.deepEqual(others, []);
    assert.equal((await owner('invite', { id: invite.id })).usedBy, id);
    assert.equal((await owner('signInMethods', { person: id })).items.length, 1);
  });

  // @spec(entities.invite.identity)
  it('gets one invite when several are made for it', async () => {
    const address = newAddress();
    const answers = await atOnce(6, () => awaitAddress(address));
    assert.deepEqual([count(answers, undefined), count(answers, 'AddressAlreadyWaiting')], [1, 5]);
  });

  // @spec(entities.invite.rules.address-ends-waiting)
  // @spec(entities.person-address.rules.no-invite-while-held)
  it('is never both somebody’s and waited for, when an invite is made while somebody gets in with it', async () => {
    for (const inviteFirst of [true, false]) {
      const address = newAddress();
      const { code } = await makeCode();
      const invite = () => awaitAddress(address);
      const getIn = () => useCode({ subject: newSubject('oauth2|discord'), address }, code);
      const answers = await inTurn(holdAddress(address), ...(inviteFirst ? [invite, getIn] : [getIn, invite]));
      if (inviteFirst) {
        const [invited, gotIn] = answers.map(worked);
        assert.equal(await inviteStatus(invited.invite.id), 'WITHDRAWN');
        assert.deepEqual((await addressesOf(gotIn.signIn.userId)).map((held) => [held.address, held.status]), [[address, 'HELD']]);
      } else assert.deepEqual(answers.map(refusal), [undefined, 'AddressTaken']);
    }
  });

  // @spec(entities.person-address.identity)
  it('goes to one of two sign-ins that become people with it, and the other’s code still waits', async () => {
    for (let round = 0; round < 5; round++) {
      const address = newAddress();
      const codes = [await makeCode(), await makeCode()];
      const answers = await Promise.all(codes.map(({ code }) => useCode({ subject: newSubject(), address }, code)));
      assert.deepEqual(answers.map(refusal).sort(), ['CodeRefused', undefined]);
      const statuses = await Promise.all(codes.map(({ invite }) => inviteStatus(invite.id)));
      assert.deepEqual(statuses, answers.map((answer) => (refusal(answer) === undefined ? 'USED' : 'WAITING')));
    }
  });

  // @spec(entities.invite.rules.not-for-last-holder)
  // @spec(entities.account-code.rules.only-a-new-way)
  it('that was let go of is either its person’s again by an account code or waited for by an invite', async () => {
    for (const inviteFirst of [true, false]) {
      const { id, address, addressId } = await removed();
      await owner('releaseAddress', { id: addressId });
      await owner('allowService', { person: id, service: wishlist });
      const { code, accountCode } = await owner('createAccountCode', { person: id });
      const invite = () => awaitAddress(address);
      const addWay = () => useCode({ subject: newSubject('oauth2|discord'), address }, code);
      const answers = await inTurn(holdAddress(address), ...(inviteFirst ? [invite, addWay] : [addWay, invite]));
      assert.deepEqual(answers.map(refusal), [undefined, inviteFirst ? 'CodeRefused' : 'AddressTaken']);
      assert.equal((await owner('accountCode', { id: accountCode.id })).status, inviteFirst ? 'WAITING' : 'USED');
      assert.deepEqual((await addressesOf(id)).map((held) => held.status), inviteFirst ? ['LET_GO'] : ['LET_GO', 'HELD']);
      if (inviteFirst) assert.equal(await inviteStatus(worked(answers[0]!).invite.id), 'WAITING');
    }
  });

  // @spec(entities.person-address.rules.let-go-when-removed)
  it('is let go of or its person is back, when a code lets them in meanwhile', async () => {
    for (const releaseFirst of [true, false]) {
      const { id, subject, address, addressId } = await removed();
      const { code } = await makeCode();
      const release = () => membership.call('owner', 'releaseAddress', { id: addressId });
      const comeBack = () => useCode({ subject, address }, code);
      const answers = await inTurn(holdAddress(address), ...(releaseFirst ? [release, comeBack] : [comeBack, release]));
      assert.deepEqual(answers.map(refusal), [undefined, releaseFirst ? undefined : 'PersonNotRemoved']);
      assert.deepEqual((await addressesOf(id)).map((held) => held.status), releaseFirst ? ['LET_GO', 'HELD'] : ['HELD']);
    }
  });

  // @spec(entities.address-verification.identity)
  it('is verified once for a sign-in that records it several times', async () => {
    const args = { issuer: ISSUER, subject: newSubject('auth0'), address: newAddress() };
    const answers = await atOnce(6, () => membership.call('action', 'recordVerifiedAddress', args));
    assert.equal(new Set(answers.map((answer) => JSON.stringify(worked(answer)))).size, 1);
  });
});

// @spec(entities.person.rules.own-id)
describe('an ID chosen for a person', () => {
  it('is promised by one of several invites made at once', async () => {
    const personId = '01jdq8m2k4t9v6x3c5b7n0p301';
    const answers = await atOnce(6, () => awaitAddress(newAddress(), { personId }));
    assert.deepEqual([count(answers, undefined), count(answers, 'PersonIdTaken')], [1, 5]);
  });

  it('is not promised again while the invite that promised it makes the person', async () => {
    const [personId, address] = ['01jdq8m2k4t9v6x3c5b7n0p302', newAddress()];
    worked(await awaitAddress(address, { personId }));
    const [gotIn, promised] = await inTurn(
      holdGroup, () => resolve({ subject: newSubject(), address }), () => awaitAddress(newAddress(), { personId }));
    assert.equal(worked(gotIn!).signIn.userId, personId);
    assert.equal(refusal(promised!), 'PersonIdTaken');
  });
});

describe('a person at the same moment', () => {
  const secondWay = async (id: string) => {
    const subject = newSubject('oauth2|discord');
    const { code } = await owner('createAccountCode', { person: id });
    worked(await useCode({ subject, address: newAddress() }, code));
    return subject;
  };

  // @spec(entities.person.rules.keeps-a-way-in)
  it('keeps one way to sign in when the last two are taken off', async () => {
    const { id } = await newPerson();
    await secondWay(id);
    const methods: any[] = (await owner('signInMethods', { person: id })).items;
    const answers = await inTurn(holdPerson(id), ...methods.map((method) => () => membership.call('owner', 'endSignInMethod', { id: method.id })));
    assert.deepEqual(answers.map(refusal), [undefined, 'LastSignInMethod']);
  });

  it('is removed, or their way to sign in taken off, before or after a sign-in and never halfway', async () => {
    for (const operation of ['removePerson', 'endSignInMethod']) {
      for (const signInFirst of [true, false]) {
        const { id } = await newPerson();
        const subject = await secondWay(id);
        const method = (await owner('signInMethods', { person: id })).items[1];
        const end = () => membership.call('owner', operation, { id: operation === 'removePerson' ? id : method.id });
        const address = newAddress();
        const enter = () => resolve({ subject, address });
        const answers = await inTurn(holdPerson(id), ...(signInFirst ? [enter, end] : [end, enter]));
        assert.deepEqual(answers.map(refusal), [undefined, signInFirst ? undefined : 'InviteNeeded']);
        assert.equal((await addressesOf(id)).some((held) => held.address === address), signInFirst);
        assert.equal(refusal(await resolve({ subject })), 'InviteNeeded');
      }
    }
  });

  // @spec(entities.person.rules.removal-ends-waiting)
  it('is removed for good, when an account code is used or made meanwhile', async () => {
    for (const removeFirst of [true, false]) {
      const { id } = await newPerson();
      const { code } = await owner('createAccountCode', { person: id });
      const given = { subject: newSubject('oauth2|discord'), address: newAddress() };
      const remove = () => membership.call('owner', 'removePerson', { id });
      const addWay = () => useCode(given, code);
      const answers = await inTurn(holdPerson(id), ...(removeFirst ? [remove, addWay] : [addWay, remove]));
      assert.deepEqual(answers.map(refusal), [undefined, removeFirst ? 'CodeRefused' : undefined]);
      assert.equal(refusal(await resolve(given)), 'InviteNeeded');
      const counts = await membership.asLogin((tx) => tx`
        select (select count(*)::int from membership where person_id = ${uuid(id)}) as groups,
          (select count(*)::int from service_access where person_id = ${uuid(id)}) as services`);
      assert.deepEqual({ ...counts[0] }, { groups: 0, services: 0 });
    }
  });

  it('who loses a service while an invite for their address would open another keeps neither half', async () => {
    const { id, subject } = await newPerson();
    const address = newAddress();
    const { invite } = worked(await awaitAddress(address, { services: [{ service: recipes }] }));
    const access = (await owner('serviceAccesses', { person: id })).items[0];
    const answers = await inTurn(
      holdPerson(id), () => membership.call('owner', 'removeServiceAccess', { id: access.id }), () => resolve({ subject, address }));
    assert.deepEqual(answers.map(refusal), [undefined, 'InviteNeeded']);
    assert.equal(await inviteStatus(invite.id), 'WAITING');
  });

  it('and everything about them, all at once many times over, ends in no deadlock and no unexpected error', async () => {
    const people = await Promise.all(Array.from({ length: 3 }, () => newPerson()));
    for (let round = 0; round < 6; round++) {
      const { code } = await makeCode();
      const answers = await Promise.all(people.flatMap(({ id, subject, address }, i) => {
        const other = people[(i + 1) % people.length]!;
        return [
          membership.call('owner', 'removePerson', { id }), resolve({ subject, address }), resolve({ subject, address: other.address }),
          useCode({ subject, address: other.address }, code), awaitAddress(address),
          membership.call('owner', 'allowService', { person: id, service: recipes }), membership.call('owner', 'createAccountCode', { person: id }),
          addressesOf(id).then(([held]) => membership.call('owner', 'releaseAddress', { id: held.id })),
        ];
      }));
      // Neither of these is a declared error, which `refusal` insists on.
      answers.forEach(refusal);
      const both = await membership.asLogin((tx) => tx`
        select a.address from person_address a join invite i on i.way_in = 'ADDRESS' and i.intended_for = a.address
        where a.status = 'HELD' and i.status = 'WAITING'`);
      assert.equal(both.length, 0);
    }
  });
});

const TENANT = `'${uuid(DIRECTORY)}'`;

// @spec(entities.person.rules.invitation-kept)
// @spec(entities.invite.rules.kept)
describe('the database itself', () => {
  const refuses = async (statements: string[], why: RegExp) => {
    for (const statement of statements) await assert.rejects(membership.asLogin((tx) => tx.unsafe(statement)), why, statement);
  };

  it('lets no statement of the service’s own login change or lose what is kept', async () => {
    const { id, invite } = await newPerson();
    const other = await newPerson();
    await owner('createAccountCode', { person: id });
    const verified = { issuer: ISSUER, subject: newSubject('auth0'), address: newAddress() };
    await action('recordVerifiedAddress', verified);
    const [person, used, others] = [uuid(id), uuid(invite.id), uuid(other.id)];
    await refuses([
      `update person set invite_id = '${uuid(other.invite.id)}' where id = '${person}'`,
      `update person set created_at = now() where id = '${person}'`,
      `update person set id = gen_random_uuid() where id = '${person}'`,
      `update person set invited_by_person_id = '${others}' where id = '${person}'`,
      `delete from person where id = '${person}'`,
      `update invite set used_by_person_id = '${others}' where id = '${used}'`,
      `update invite set used_at = now() where id = '${used}'`,
      `update invite set intended_for = 'Somebody else' where id = '${used}'`,
      `update invite set status = 'WAITING', used_by_person_id = null, used_at = null where id = '${used}'`,
      `delete from invite where id = '${used}'`,
      `update invited_service set role = 'ADMIN' where invite_id = '${used}'`,
      `delete from invited_service where invite_id = '${used}'`,
      `update sign_in_method set person_id = '${others}' where person_id = '${person}'`,
      `update sign_in_method set subject = 'google-oauth2|0' where person_id = '${person}'`,
      `delete from sign_in_method where person_id = '${person}'`,
      `update person_address set person_id = '${others}' where person_id = '${person}'`,
      `update person_address set address = 'other@example.org' where person_id = '${person}'`,
      `delete from person_address where person_id = '${person}'`,
      `update address_verification set address = 'other@example.org' where subject = '${verified.subject}'`,
      `delete from address_verification where subject = '${verified.subject}'`,
      `update account_code set lapses_at = now() + interval '1 year' where person_id = '${person}'`,
      `delete from account_code where person_id = '${person}'`,
      `update service set audience = 'other' where id = '${uuid(wishlist)}'`,
      `delete from service where id = '${uuid(recipes)}'`,
      'update tenancy_group set id = gen_random_uuid()',
    ], /kept as it is|may change/);
    await refuses([
      'truncate person cascade', 'alter table person disable trigger all', 'drop table account_code', 'set session_replication_role = replica',
    ], /permission denied|must be owner/);
  });

  it('keeps what has ended as it ended', async () => {
    const { id } = await newPerson();
    const { code, accountCode } = await owner('createAccountCode', { person: id });
    worked(await useCode({ subject: newSubject(), address: newAddress() }, code));
    const method = (await owner('signInMethods', { person: id })).items[0];
    await owner('endSignInMethod', { id: method.id });
    const letGo = await removed();
    await owner('releaseAddress', { id: letGo.addressId });
    await refuses([
      `update account_code set status = 'WAITING' where id = '${uuid(accountCode.id)}'`,
      `update sign_in_method set status = 'ACTIVE' where id = '${uuid(method.id)}'`,
      `update person_address set status = 'HELD' where id = '${uuid(letGo.addressId)}'`,
    ], /kept as it is/);
  });

  it('has room for one of what there is one of', async () => {
    const person = await newPerson();
    const ended = await newPerson();
    await owner('createAccountCode', { person: person.id });
    const waiting = worked(await awaitAddress(newAddress())).invite;
    const code = (await makeCode()).invite;
    const copy = (table: string, id: string, columns: string, hash = '') => `
      insert into ${table} (tenant_id, id, ${columns}${hash && ', code_hash'}) select tenant_id, gen_random_uuid(), ${columns}${hash} from ${table} where ${id}`;
    await refuses([
      copy('tenancy_group', 'true', 'name'),
      copy('service', `id = '${uuid(wishlist)}'`, 'name, audience'),
      copy('invite', `id = '${uuid(waiting.id)}'`, 'way_in, intended_for, services_hash, tenancy_group_id'),
      copy('invite', `id = '${uuid(code.id)}'`, 'way_in, intended_for, services_hash, tenancy_group_id', ', sha256(code_hash)'),
      copy('account_code', `person_id = '${uuid(person.id)}'`, 'person_id', ', sha256(code_hash)'),
      `insert into person_address (tenant_id, id, person_id, address) values (${TENANT}, gen_random_uuid(), '${uuid(ended.id)}', '${person.address}')`,
      `insert into sign_in_method (tenant_id, id, person_id, issuer, subject, verified_address)
        values (${TENANT}, gen_random_uuid(), '${uuid(ended.id)}', '${ISSUER}', '${person.subject}', '${ended.address}')`,
    ], /duplicate key value/);
  });

  // @spec(entities.invited-service.rules.at-least-one)
  it('takes an invite only with services, all of them at once', async () => {
    const { invite } = await makeCode();
    await refuses([
      `insert into invite (tenant_id, id, way_in, intended_for, services_hash, tenancy_group_id)
        select tenant_id, gen_random_uuid(), 'ADDRESS', 'nothing@example.org', sha256(''), id from tenancy_group`,
      `insert into invited_service (tenant_id, id, invite_id, service_id, role)
        values (${TENANT}, gen_random_uuid(), '${uuid(invite.id)}', '${uuid(recipes)}', 'ADMIN')`,
    ], /opens at least one service/);
  });

  // @spec(entities.person.rules.in-the-group)
  it('has nobody use a service outside the group, or be in it without it being their default', async () => {
    const { id } = await newPerson();
    const gone = await removed();
    await refuses([
      `insert into service_access (tenant_id, id, person_id, service_id, role)
        values (${TENANT}, gen_random_uuid(), '${uuid(gone.id)}', '${uuid(wishlist)}', 'MEMBER')`,
      `delete from membership where person_id = '${uuid(id)}'`,
      `update person set default_tenancy_group_id = null where id = '${uuid(id)}'`,
      `update person set default_tenancy_group_id = (select id from tenancy_group) where id = '${uuid(gone.id)}'`,
      'delete from tenancy_group',
    ], /violates (foreign key|RESTRICT)/);
  });

  // @spec(entities.person-address.rules.let-go-when-removed)
  it('lets go of no address of somebody who isn’t removed', async () => {
    const { id } = await newPerson();
    await refuses([`update person_address set status = 'LET_GO' where person_id = '${uuid(id)}'`], /not removed/);
  });

  it('shows and takes nothing of another tenant', async () => {
    const { id } = await newPerson();
    const seen = await membership.asLogin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${newId()}, true)`;
      const tables = await tx`select tablename as name from pg_tables where schemaname = 'public'`;
      assert.equal(tables.length, 12);
      const counts = await Promise.all(tables.map(({ name }) => tx`select id from ${tx(name === 'idempotency_key' ? 'person' : name)}`));
      return counts.flat().length;
    });
    assert.equal(seen, 0);
    await refuses([`insert into person_address (tenant_id, id, person_id, address) values (gen_random_uuid(), gen_random_uuid(), '${uuid(id)}', 'a@example.org')`],
      /row-level security/);
  });
});

// Letters picked at random, so that Postgres can't make an index entry fit by compressing it.
describe('the longest values the contract takes, all in letters', () => {
  for (const [bytes, first, last] of [[3, 0x4e00, 0x9fa5], [4, 0x20000, 0x2a6d6]] as const) {
    const letter = () => String.fromCodePoint(first + Math.floor(Math.random() * (last - first)));
    /** As many as fit in `length`, counted as JavaScript counts, filled up with an `x`. */
    const letters = (length: number) => Array.from({ length: Math.floor(length / letter().length) }, letter).join('').padEnd(length, 'x');

    it(`of ${bytes} bytes each, work in every operation that saves or looks for one`, async () => {
      const [audience, issuer, name] = [letters(500), letters(500), letters(64)];
      const { id: service } = await action('makeServiceKnown', { audience, name }).then((answer) => answer.service);
      assert.equal((await action('makeServiceKnown', { audience, name })).service.id, service);
      const services = [{ service }];

      const subject = `${letters(250)}|${letters(249)}`;
      const address = `${letters(200)}@${letters(53)}`;
      assert.deepEqual([audience, issuer, subject, address, name].map((value) => value.length), [500, 500, 500, 254, 64]);
      const given = { audience, issuer, subject, address, providerVouches: false };
      const { addressVerification } = await action('recordVerifiedAddress', { issuer, subject, address });
      assert.deepEqual((await action('recordVerifiedAddress', { issuer, subject, address })).addressVerification, addressVerification);
      const { code } = await owner('createInviteCode', { intendedFor: name, services });
      const next = await owner('createInviteCode', { intendedFor: name, services });
      assert.equal(refusal(await membership.call('action', 'useSignInCode', { ...given, code })), 'CodeRefused');
      const { signIn: gotIn } = await action('useSignInCode', { ...given, code: next.code });
      assert.equal((await action('resolveSignIn', given)).signIn.userId, gotIn.userId);
      const [method] = (await owner('signInMethods', { person: gotIn.userId })).items;
      assert.deepEqual([method.issuer, method.subject, method.verifiedAddress], [issuer, subject, address]);

      // Another sign-in, though all but its last letter is the same. So is one with the pair cut in another place.
      const almost = `${subject.slice(0, -1)}y`;
      for (const other of [{ issuer, subject: almost }, { issuer: issuer.slice(0, -2), subject: `${issuer.slice(-2)}${subject.slice(0, -3)}` }]) {
        assert.equal(refusal(await membership.call('action', 'resolveSignIn', { ...given, ...other })), 'VerifiedAddressNeeded');
      }

      const awaited = `${letters(200)}@${letters(53)}`;
      const waiting = { address: awaited, services };
      worked(await membership.call('owner', 'addPersonByAddress', waiting));
      assert.equal(refusal(await membership.call('owner', 'addPersonByAddress', waiting)), 'AddressAlreadyWaiting');
      const google = { audience, issuer, subject: `google-oauth2|${letters(486)}`, address: awaited, providerVouches: true };
      assert.equal(google.subject.length, 500);
      const { userId } = (await action('resolveSignIn', google)).signIn;
      await owner('removePerson', { id: userId });
      const [held] = await addressesOf(userId);
      await action('recordVerifiedAddress', { issuer, subject: google.subject, address: awaited });
      assert.equal((await owner('releaseAddress', { id: held.id })).personAddress.address, awaited);
    });
  }
});

// @spec(entities.person.properties.invited-by-person)
it('people whom a person invited are listed for that person, a page at a time', async () => {
  const inviter = await newPerson();
  const invited = Array.from({ length: 3 }, newId);
  for (const id of invited) {
    await membership.asLogin((tx) => tx`
      insert into person (tenant_id, id, name, invite_id, invited_by_person_id)
      values (${uuid(DIRECTORY)}, ${id}, 'Guest', ${uuid(inviter.invite.id)}, ${uuid(inviter.id)})`);
  }
  const first = await owner('people', { invitedByPerson: inviter.id, first: 2 });
  const second = await owner('people', { invitedByPerson: inviter.id, first: 2, after: first.next });
  const listed: any[] = [...first.items, ...second.items];
  assert.deepEqual(listed.map((person) => uuid(person.id)), invited);
  assert.ok(listed.every((person) => person.invitedByPerson === inviter.id));
  assert.equal(second.next, null);
});

// @spec(entities.invite.rules.code-kept-as-hash)
// @spec(entities.account-code.rules.kept-as-hash)
it('a code is in no table in the form it is shown or typed, whether made, used, or typed in vain', async () => {
  const used = await makeCode();
  worked(await useCode({ subject: newSubject(), address: newAddress() }, used.code));
  const { id } = await newPerson();
  const codes = [used.code, (await makeCode()).code, (await owner('createAccountCode', { person: id })).code, 'ABCD-EFGH-JKMN-PQRS'];
  assert.equal(refusal(await useCode({ subject: newSubject(), address: newAddress() }, codes.at(-1)!)), 'CodeRefused');
  // One keyed change, so that the key table has a row to look through.
  worked(await awaitAddress('kept.answer@example.org', { idempotencyKey: 'kept-key' }));
  let everything = '';
  await membership.database.owner.begin(async (tx) => {
    await tx`select set_config('app.tenant_id', ${uuid(DIRECTORY)}, true)`;
    const tables = await tx`select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname !~ '^(pg_|information_schema)'`;
    for (const { name } of tables) {
      const [found] = await tx.unsafe(`select coalesce(string_agg(to_jsonb(t)::text, E'\\n'), '') as text from ${name} t`);
      everything += `${name}\n${found!['text']}\n`;
    }
  });
  assert.ok(everything.includes('kept.answer@example.org') && everything.includes('kept-key'));
  const plain = everything.toUpperCase();
  for (const code of codes) {
    const bare = code.replaceAll('-', '');
    assert.ok(!plain.replaceAll('-', '').includes(bare));
    // As the bytes of a bytea column, which are written in hex.
    for (const form of [code, bare, code.toLowerCase(), bare.toLowerCase()]) assert.ok(!plain.includes(Buffer.from(form).toString('hex').toUpperCase()));
  }
});
