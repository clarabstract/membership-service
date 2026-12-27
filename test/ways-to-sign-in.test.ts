// @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
// Account codes, taking a way to sign in off, letting go of an address, and recording a verified one.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  assertNow, BAD_INPUT, DAY, ISSUER, newAddress, newId, newSubject, ownAddress, provider, refusal, setUp, worked, type Scenario,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const call = (operation: string, args: object) => membership.call('owner', operation, args);

describe('making an account code', () => {
  it('shows a code once, which waits for one day', async () => {
    const { id } = await s.newPerson();
    const answer = await s.makeAccountCode(id);
    const { accountCode, code } = answer;
    assert.deepEqual(accountCode, {
      id: accountCode.id, person: id, status: 'WAITING', madeAt: accountCode.madeAt, lapsesAt: accountCode.lapsesAt,
    });
    assertNow(accountCode.madeAt);
    assert.equal(Date.parse(accountCode.lapsesAt) - Date.parse(accountCode.madeAt), DAY);
    assert.ok(code.replaceAll(/[- ]/g, '').length >= 12, code);
    assert.deepEqual(await s.get('accountCode', accountCode.id), accountCode);
  });

  it('withdraws the person\'s waiting one, and nobody else\'s', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const theirs = await s.makeAccountCode(two.id);
    const first = await s.makeAccountCode(one.id);
    const second = await s.makeAccountCode(one.id);
    assert.notEqual(second.code, first.code);
    assert.equal(await s.accountCodeStatus(first.accountCode.id), 'WITHDRAWN');
    assert.equal(await s.accountCodeStatus(second.accountCode.id), 'WAITING');
    assert.equal(await s.accountCodeStatus(theirs.accountCode.id), 'WAITING');
  });

  it('leaves a lapsed one lapsed', async () => {
    const { id } = await s.newPerson();
    const { accountCode } = await s.makeAccountCode(id);
    await membership.lapse('account_code', accountCode.id);
    await s.makeAccountCode(id);
    assert.equal(await s.accountCodeStatus(accountCode.id), 'LAPSED');
  });

  it('refuses an unknown person and an idempotency key', async () => {
    assert.equal(refusal(await call('createAccountCode', { person: newId() })), 'NotFound');
    const { id } = await s.newPerson();
    assert.equal((await call('createAccountCode', { person: id, idempotencyKey: 'again' })).code, BAD_INPUT);
  });
});

describe('withdrawing an account code', () => {
  it('ends it at once, and it stays on the list', async () => {
    const { id } = await s.newPerson();
    const { code, accountCode } = await s.makeAccountCode(id);
    const answer = await s.owner('withdrawAccountCode', { id: accountCode.id });
    assert.deepEqual(answer, { accountCode: { ...accountCode, status: 'WITHDRAWN' }, errors: [] });
    assert.deepEqual(await s.get('accountCode', accountCode.id), answer.accountCode);
    assert.equal(refusal(await s.useCode({ subject: newSubject() }, code)), 'CodeRefused');
  });

  it('is refused for one that was used, withdrawn or has lapsed, and shows it', async () => {
    const { id } = await s.newPerson();
    const used = await s.makeAccountCode(id);
    worked(await s.useCode({ subject: newSubject() }, used.code));
    const lapsed = await s.makeAccountCode(id);
    await membership.lapse('account_code', lapsed.accountCode.id);
    const withdrawn = await s.makeAccountCode(id);
    await s.owner('withdrawAccountCode', { id: withdrawn.accountCode.id });
    for (const { accountCode } of [used, lapsed, withdrawn]) {
      const now = await s.get('accountCode', accountCode.id);
      const answer = await call('withdrawAccountCode', { id: accountCode.id });
      assert.equal(refusal(answer), 'AccountCodeNotWaiting');
      assert.deepEqual(answer.error.accountCode, now);
    }
    assert.equal(refusal(await call('withdrawAccountCode', { id: newId() })), 'NotFound');
  });
});

// @spec(entities.sign-in-method.lifecycles.status.transitions.end)
describe('taking a way to sign in off', () => {
  /** A person with a Google way and a Discord one, the Google one taken off. */
  const withOneTakenOff = async () => {
    const person = await s.newPerson();
    const discord = await s.addWay(person.id);
    const [google, other] = await s.methodsOf(person.id);
    const answer = await s.owner('endSignInMethod', { id: google.id });
    return { ...person, discord, google, other, answer };
  };

  it('ends it, keeps it on the list, and keeps the address it brought', async () => {
    const { id, address, google, other, answer, discord } = await withOneTakenOff();
    assert.deepEqual(answer, { signInMethod: { ...google, status: 'ENDED' }, errors: [] });
    assert.deepEqual(await s.methodsOf(id), [answer.signInMethod, other]);
    assert.ok((await s.addressesOf(id)).some(([each, status]) => each === address && status === 'HELD'));
    assert.equal(await s.personWith(worked(await s.resolve(discord)).signIn.userId), id);
  });

  it('lets nobody in with it any more, and nothing changes when it is tried', async () => {
    const { subject } = await withOneTakenOff();
    const awaited = newAddress();
    await s.awaitAddress(awaited);
    const invited = await s.makeCode();
    const stranger = await s.makeAccountCode((await s.newPerson()).id);
    const before = await s.everything();
    for (const rest of [{}, { address: awaited }, { address: null }, { providerVouches: false }]) {
      assert.equal(provider(await s.resolve({ subject, ...rest })), null, JSON.stringify(rest));
      for (const code of [invited.code, stranger.code]) {
        assert.equal(refusal(await s.useCode({ subject, ...rest }, code)), 'CodeRefused', JSON.stringify(rest));
      }
    }
    assert.deepEqual(await s.everything(), before);
  });

  it('can\'t be undone, not even by an account code for the same person', async () => {
    const { id, subject } = await withOneTakenOff();
    const { code, accountCode } = await s.makeAccountCode(id);
    assert.equal(refusal(await s.useCode({ subject }, code)), 'CodeRefused');
    assert.equal(await s.accountCodeStatus(accountCode.id), 'WAITING');
  });

  it('is refused for one that was taken off already, and shows it', async () => {
    const { google } = await withOneTakenOff();
    const answer = await call('endSignInMethod', { id: google.id });
    assert.equal(refusal(answer), 'SignInMethodEnded');
    assert.deepEqual(answer.error.signInMethod, await s.get('signInMethod', google.id));
    assert.equal(refusal(await call('endSignInMethod', { id: newId() })), 'NotFound');
  });

  // @spec(entities.person.rules.keeps-a-way-in)
  it('is refused for the person\'s last one, a removed person\'s too', async () => {
    const { id, other } = await withOneTakenOff();
    assert.equal(refusal(await call('endSignInMethod', { id: other.id })), 'LastSignInMethod');
    await s.remove(id);
    assert.equal(refusal(await call('endSignInMethod', { id: other.id })), 'LastSignInMethod');
    assert.equal((await s.get('signInMethod', other.id)).status, 'ACTIVE');
  });

  it('leaves a removed person\'s last one getting in once they are let in again, until another replaces it', async () => {
    const { id, subject } = await s.newPerson();
    await s.remove(id);
    await s.letIn(id);
    assert.equal(await s.personWith(worked(await s.resolve({ subject })).signIn.userId), id);
    await s.addWay(id);
    const [first] = await s.methodsOf(id);
    await s.owner('endSignInMethod', { id: first.id });
    assert.equal(refusal(await s.resolve({ subject })), 'InviteNeeded');
  });
});

// @spec(entities.person-address.lifecycles.status.transitions.let-go)
describe('letting go of an address', () => {
  const heldBy = async (person: string) => (await s.all('personAddresses', { person }))[0];

  // @spec(entities.person-address.rules.let-go-when-removed)
  it('is refused while the person isn\'t removed', async () => {
    const { id, address } = await s.newPerson();
    const held = await heldBy(id);
    assert.equal(refusal(await call('releaseAddress', { id: held.id })), 'PersonNotRemoved');
    assert.deepEqual(await s.addressesOf(id), [[address, 'HELD']]);
    assert.equal(refusal(await call('releaseAddress', { id: newId() })), 'NotFound');
  });

  it('frees it for somebody else, and keeps it on the removed person\'s list with their ways to sign in', async () => {
    const { id, subject, address } = await s.newPerson();
    await s.remove(id);
    const [held, methods] = [await heldBy(id), await s.methodsOf(id)];
    const answer = await s.owner('releaseAddress', { id: held.id });
    assert.deepEqual(answer, { personAddress: { ...held, status: 'LET_GO' }, errors: [] });
    assert.deepEqual(await s.get('personAddress', held.id), answer.personAddress);
    assert.deepEqual(await s.methodsOf(id), methods);

    // Somebody else can get in with it, and the old account stays nobody else's.
    await s.awaitAddress(address);
    const other = await s.personWith(worked(await s.resolve({ subject: newSubject(), address })).signIn.userId);
    assert.notEqual(other, id);
    worked(await s.useCode({ subject }, (await s.makeCode()).code));
    assert.equal(await s.personWith(worked(await s.resolve({ subject })).signIn.userId), id);
    assert.deepEqual(await s.addressesOf(other), [[address, 'HELD']]);
  });

  it('is refused for one that was let go of already, whether the person is removed or not', async () => {
    const { id, address } = await s.newPerson();
    await s.letGo(id, address);
    const held = await heldBy(id);
    for (const letBackIn of [false, true]) {
      if (letBackIn) await s.letIn(id);
      const answer = await call('releaseAddress', { id: held.id });
      assert.equal(refusal(answer), 'AddressLetGo');
      assert.deepEqual(answer.error.personAddress, held);
    }
  });

  // @spec(entities.address-verification.definitions.verified-address)
  it('forgets that a message verified it for the person\'s sign-ins, and for no other', async () => {
    const { id, address } = await s.newPerson();
    const added = newSubject('auth0');
    const first = await s.verify(added, address);
    await s.addWay(id, { subject: added, address });
    const stranger = newSubject('auth0');
    const theirs = await s.verify(stranger, address);
    await s.letGo(id, address);
    await s.letIn(id);

    assert.equal(worked(await s.resolve({ subject: added, address })).addressUnverified, true);
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO']]);
    assert.notEqual((await s.verify(added, address)).id, first.id);
    assert.equal(worked(await s.resolve({ subject: added, address })).addressUnverified, false);
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO'], [address, 'HELD']]);
    assert.deepEqual(await s.verify(stranger, address), theirs);
  });

  it('doesn\'t give it back to a person once it is somebody else\'s', async () => {
    const { id, subject, address } = await s.newPerson();
    await s.letGo(id, address);
    const other = await s.newPerson({ address });
    await s.letIn(id);
    assert.equal(await s.personWith(worked(await s.resolve({ subject, address })).signIn.userId), id);
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO']]);
    assert.deepEqual(await s.addressesOf(other.id), [[address, 'HELD']]);
  });
});

// @spec(entities.address-verification.identity)
describe('recording a verified address', () => {
  const record = (args: object) => membership.call('action', 'recordVerifiedAddress', args);

  it('keeps it in lower case, and keeps the first time when recorded again', async () => {
    const [subject, address] = [newSubject('auth0'), newAddress()];
    const first = await s.verify(subject, address.toUpperCase());
    assert.deepEqual(first, { id: first.id, issuer: ISSUER, subject, address, verifiedAt: first.verifiedAt });
    assertNow(first.verifiedAt);
    const again = await record({ issuer: ISSUER, subject, address });
    assert.equal(refusal(again), 'AddressAlreadyVerified');
    assert.deepEqual(again.error.addressVerification, first);
  });

  it('holds for that sign-in and that address alone', async () => {
    const [subject, address] = [newSubject('auth0'), newAddress()];
    const verification = await s.verify(subject, address);
    const others = [
      await s.verify(subject, newAddress()), await s.verify(newSubject('auth0'), address),
      await s.verify(subject, address, 'https://other.example.org/'),
    ];
    assert.equal(new Set([verification, ...others].map((each) => each.id)).size, 4);
    for (const signIn of [
      { subject, address: newAddress() }, { subject: newSubject('auth0'), address },
      { subject, address, issuer: 'https://third.example.org/' },
    ]) {
      assert.equal(refusal(await s.resolve(signIn)), 'VerifiedAddressNeeded', JSON.stringify(signIn));
    }
    assert.equal(provider(await s.resolve({ subject, address })), null);
  });

  it('lets nobody in and gives nobody the address', async () => {
    const before = await s.everything();
    const subject = newSubject('auth0');
    await s.verify(subject);
    assert.deepEqual(await s.everything(), before);
    assert.equal(provider(await s.resolve({ subject })), null);
    await s.awaitAddress(ownAddress(subject));
  });

  it('refuses what breaks its format', async () => {
    const good = { issuer: ISSUER, subject: newSubject('auth0'), address: newAddress() };
    for (const change of [
      { issuer: '' }, { issuer: 'a'.repeat(501) }, { subject: 'nobar' }, { subject: '|1' }, { subject: 'auth0|' },
      { subject: `a|${'1'.repeat(499)}` }, { address: 'nobody' }, { address: ' a@example.org' }, { address: 'a@b@c' },
      { address: `${'a'.repeat(243)}@example.org` }, { address: 'a\u200d@example.org' },
    ]) {
      assert.equal((await record({ ...good, ...change })).code, BAD_INPUT, JSON.stringify(change));
    }
  });
});
