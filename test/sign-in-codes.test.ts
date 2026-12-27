// useSignInCode: who each kind of code lets in, what happens to the code and to a waiting invite, and what is refused.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startMembership, type Answer, type RunningMembership } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';
import {
  assertNow, newAddress, newSubject, RECIPES, refusal, setUp, WISHLIST, worked, type Scenario, type SignInArguments,
} from './support/scenario.ts';

let membership: RunningMembership;
let s: Scenario;
before(async () => {
  membership = await startMembership(testServer());
  s = await setUp(membership);
});
after(() => membership.close());

const UNKNOWN = 'https://unknown.example.org/mcp';
const gotIn = async (signIn: SignInArguments, code: string) => worked(await s.useCode(signIn, code));
/** Which person it is. */
const whoIs = async (signIn: SignInArguments, code: string) => s.personWith((await gotIn(signIn, code)).signIn.userId);
const refused = async (signIn: SignInArguments, code: string) => {
  const answer = await s.useCode(signIn, code);
  assert.equal(refusal(answer), 'CodeRefused', JSON.stringify(answer));
  return answer;
};
/** Somebody who had the address, is let in again if asked, and has the invite for it waiting. */
const formerHolder = async ({ letBackIn = true, services = s.toRecipes } = {}) => {
  const person = await s.newPerson();
  await s.letGo(person.id, person.address);
  if (letBackIn) await s.letIn(person.id);
  return { ...person, awaited: await s.awaitAddress(person.address, services) };
};

describe('an invite code typed by a new sign-in', () => {
  it('makes a new person with a tenancy group of their own, in the services it opens, and is then used', async () => {
    const subject = newSubject('oauth2|discord');
    const { code, invite } = await s.makeCode([{ service: s.wishlist.id, role: 'ADMIN' }, { service: s.recipes.id }], 'Rook from work');
    const answer = await gotIn({ subject }, code);
    const { userId, defaultTenantId } = answer.signIn;
    const id = await s.personWith(userId);
    assert.deepEqual(answer, {
      signIn: {
        userId, role: 'ADMIN', otherRoles: [], defaultTenantId,
        tenancyGroups: [{ tenantId: defaultTenantId, name: 'Rook from work' }],
      },
      addressUnverified: false,
      errors: [],
    });
    const used = await s.get('invite', invite.id);
    assert.deepEqual([used.status, used.usedBy], ['USED', id]);
    assertNow(used.usedAt);
    const person = await s.get('person', id);
    assert.deepEqual([person.name, person.invite, person.invitedByPerson], ['Rook from work', invite.id, null]);
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'ADMIN'], [s.recipes.id, 'MEMBER']].sort());
    assert.deepEqual((await s.methodsOf(id)).map((method) => [method.subject, method.provider]), [[subject, 'oauth2|discord']]);
    // The same again answers the same, and no code is needed from then on.
    assert.deepEqual(await gotIn({ subject }, code), answer);
    assert.deepEqual(worked(await s.resolve({ subject })), answer);
    await refused({ subject: newSubject() }, code);
  });

  it('lets in an email address and a password once our message verified the address', async () => {
    const [subject, address] = [newSubject('auth0'), newAddress()];
    const { code } = await s.makeCode();
    assert.equal(refusal(await s.useCode({ subject, address }, code)), 'VerifiedAddressNeeded');
    await s.verify(subject, address);
    assert.equal((await gotIn({ subject, address }, code)).addressUnverified, false);
  });
});

// @spec(entities.invite.rules.code-kept-as-hash)
describe('a typed code', () => {
  const codes = {
    'an invite code': async () => (await s.makeCode()).code,
    'an account code': async () => (await s.makeAccountCode((await s.newPerson()).id)).code,
  };
  for (const [kind, make] of Object.entries(codes)) {
    it(`is read forgivingly: ${kind}`, async () => {
      /** A code that shows the digit, so that a letter can stand in for it. */
      const having = async (digit: string) => {
        for (let tries = 0; tries < 100; tries++) {
          const code = await make();
          if (code.includes(digit)) return code;
        }
        throw new Error(`No code with ${digit}.`);
      };
      const typed = [
        (await make()).toLowerCase(),
        (await make()).replaceAll(/[- ]/g, ''),
        ` ${(await make()).replaceAll('-', ' ')} `,
        (await make()).split('').join('-'),
        (await make()).replaceAll('-', '\u2013'),
        `\t${(await make()).replaceAll('-', '\u2014')}\u00a0\n`,
        (await having('0')).replaceAll('0', 'O'),
        (await having('0')).replaceAll('0', 'o'),
        (await having('1')).replaceAll('1', 'I'),
        (await having('1')).replaceAll('1', 'l'),
      ];
      for (const code of typed) worked(await s.useCode({ subject: newSubject() }, code));
    });
  }

  it('is refused in any other form', async () => {
    const { code, invite } = await s.makeCode();
    for (const typed of [code.split('').join('_'), `${code}.`, `"${code}"`, code.slice(0, -1), `${code}0`]) {
      await refused({ subject: newSubject() }, typed);
    }
    assert.equal(await s.inviteStatus(invite.id), 'WAITING');
  });
});

describe('a refused code', () => {
  it('gets the same answer whatever is wrong, changes nothing, and still waits if it did', async () => {
    const used = await s.makeCode();
    worked(await s.useCode({ subject: newSubject() }, used.code));
    const lapsed = await s.makeCode();
    await membership.lapse('invite', lapsed.invite.id);
    const withdrawn = await s.makeCode();
    await s.owner('withdrawInvite', { id: withdrawn.invite.id });
    const replaced = await s.makeCode(s.toWishlist, 'Dee');
    await s.makeCode(s.toWishlist, 'Dee');
    const elsewhere = await s.makeCode(s.toRecipes);
    const good = await s.makeCode();
    const { id, address } = await s.newPerson();
    const replacedAccount = await s.makeAccountCode(id);
    const withdrawnAccount = await s.makeAccountCode(id);
    await s.owner('withdrawAccountCode', { id: withdrawnAccount.accountCode.id });
    const lapsedAccount = await s.makeAccountCode(id);
    await membership.lapse('account_code', lapsedAccount.accountCode.id);
    const account = await s.makeAccountCode(id);
    const other = await s.makeAccountCode((await s.newPerson()).id);
    const before = await s.everything();

    const answers: Answer[] = [];
    for (const code of [used, lapsed, withdrawn, replaced, elsewhere, replacedAccount, withdrawnAccount, lapsedAccount]
      .map((each) => each.code).concat('0000-0000-0000-0000', 'nonsense', '', 'U'.repeat(16))) {
      answers.push(await refused({ subject: newSubject() }, code));
    }
    // Good codes: at a service nobody may use, and with an address that is another person's.
    for (const code of [good.code, account.code]) answers.push(await refused({ subject: newSubject(), audience: UNKNOWN }, code));
    answers.push(await refused({ subject: newSubject(), address }, good.code));
    answers.push(await refused({ subject: newSubject(), address }, other.code));
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    assert.deepEqual(await s.everything(), before);
  });

  // @spec(entities.person.rules.verified-first)
  it('is not looked at for a new sign-in without a verified address', async () => {
    const invited = await s.makeCode();
    const account = await s.makeAccountCode((await s.newPerson()).id);
    const before = await s.everything();
    for (const rest of [{ address: null }, { providerVouches: false }, { address: 'nonsense' }, { subject: newSubject('auth0') }]) {
      const signIn = { subject: newSubject(), ...rest };
      const answers = [];
      for (const code of [invited.code, account.code, 'nonsense']) answers.push(await s.useCode(signIn, code));
      for (const answer of answers) assert.deepEqual(answer, answers[0]);
      assert.equal(refusal(answers[0]!), 'VerifiedAddressNeeded');
    }
    assert.deepEqual(await s.everything(), before);
  });
});

describe('a code typed by a sign-in that gets in without it', () => {
  it('is left unused, and the answer is the same as without', async () => {
    const { id, subject } = await s.newPerson();
    const invited = await s.makeCode([{ service: s.wishlist.id, role: 'ADMIN' }, { service: s.recipes.id }]);
    const account = await s.makeAccountCode(id);
    const other = await s.makeAccountCode((await s.newPerson()).id);
    const before = await s.everything();
    const without = worked(await s.resolve({ subject }));
    for (const code of [invited.code, account.code, other.code, 'nonsense']) {
      assert.deepEqual(await gotIn({ subject }, code), without);
    }
    assert.deepEqual(await s.everything(), before);
    assert.equal((await gotIn({ subject, providerVouches: false }, 'nonsense')).addressUnverified, true);
  });

  it('is left unused when an address the owner added lets it in', async () => {
    const [address, subject] = [newAddress(), newSubject()];
    const awaited = await s.awaitAddress(address);
    const invited = await s.makeCode();
    const id = await whoIs({ subject, address }, invited.code);
    assert.equal((await s.get('person', id)).invite, awaited.id);
    assert.equal(await s.inviteStatus(invited.invite.id), 'WAITING');
  });
});

describe('an invite code typed by someone who has an account', () => {
  it('lets them use what it opens too, as the same person, keeping the role they have', async () => {
    const { id, subject, invite: first } = await s.newPerson();
    const { code, invite } = await s.makeCode([{ service: s.recipes.id, role: 'ADMIN' }, { service: s.wishlist.id, role: 'ADMIN' }]);
    const people = await s.all('people');
    const { signIn } = await gotIn({ subject, audience: RECIPES }, code);
    assert.deepEqual([await s.personWith(signIn.userId), signIn.role, signIn.tenancyGroups.length], [id, 'ADMIN', 1]);
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'MEMBER'], [s.recipes.id, 'ADMIN']].sort());
    assert.equal((await s.get('invite', invite.id)).usedBy, id);
    assert.equal((await s.get('person', id)).invite, first.id);
    assert.equal((await s.all('people')).length, people.length);
  });

  it('works whatever address the sign-in brings, and moves nobody else\'s', async () => {
    const taken = await s.newPerson();
    for (const rest of [{ address: null }, { providerVouches: false }, { address: taken.address }]) {
      const { id, subject, address } = await s.newPerson();
      const { code } = await s.makeCode(s.toRecipes);
      const answer = await gotIn({ subject, audience: RECIPES, ...rest }, code);
      assert.deepEqual([await s.personWith(answer.signIn.userId), answer.addressUnverified], [id, rest.providerVouches === false]);
      assert.deepEqual(await s.addressesOf(id), [[address, 'HELD']]);
    }
    assert.deepEqual(await s.addressesOf(taken.id), [[taken.address, 'HELD']]);
  });

  // @spec(entities.person-address.rules.verified-first)
  it('makes a verified address that is nobody\'s theirs, but none that isn\'t verified', async () => {
    const { id, subject, address } = await s.newPerson();
    const [unverified, verified] = [newAddress(), newAddress()];
    const { code } = await s.makeCode(s.toRecipes);
    const answer = await gotIn({ subject, audience: RECIPES, address: unverified, providerVouches: false }, code);
    assert.equal(answer.addressUnverified, true);
    const [access] = await s.all('serviceAccesses', { person: id, service: s.recipes.id });
    await s.owner('removeServiceAccess', { id: access.id });
    await gotIn({ subject, audience: RECIPES, address: verified }, (await s.makeCode(s.toRecipes)).code);
    assert.deepEqual(await s.addressesOf(id), [[address, 'HELD'], [verified, 'HELD']]);
  });

  it('lets a removed person back in as the same person, to what it opens and no more', async () => {
    const taken = await s.newPerson();
    for (const rest of [{}, { address: null }, { providerVouches: false }, { address: taken.address }]) {
      const { id, subject } = await s.newPerson();
      const joined = await s.get('person', id);
      await s.remove(id);
      const { code, invite } = await s.makeCode(s.toRecipes);
      const answer = await gotIn({ subject, audience: RECIPES, ...rest }, code);
      assert.deepEqual([await s.personWith(answer.signIn.userId), answer.addressUnverified], [id, rest.providerVouches === false], JSON.stringify(rest));
      assert.deepEqual(await s.get('person', id), { ...joined, version: joined.version + 2 });
      assert.deepEqual(await s.accessesOf(id), [[s.recipes.id, 'MEMBER']]);
      assert.equal((await s.get('invite', invite.id)).usedBy, id);
    }
  });

  it('is refused when it doesn\'t open the service signed in to', async () => {
    const { id, subject } = await s.newPerson();
    const { code, invite } = await s.makeCode();
    await refused({ subject, audience: RECIPES }, code);
    await s.remove(id);
    const elsewhere = await s.makeCode(s.toRecipes);
    await refused({ subject }, elsewhere.code);
    assert.deepEqual([await s.inviteStatus(invite.id), await s.inviteStatus(elsewhere.invite.id)], ['WAITING', 'WAITING']);
    assert.deepEqual(await s.accessesOf(id), []);
  });
});

// @spec(entities.invite.rules.address-ends-waiting)
describe('an invite code, with an invite waiting for the sign-in\'s address', () => {
  it('uses both for a new sign-in: the person is the one the address invite makes', async () => {
    const [address, subject] = [newAddress(), newSubject()];
    const awaited = await s.awaitAddress(address, [{ service: s.recipes.id, role: 'ADMIN' }]);
    const { code, invite } = await s.makeCode([{ service: s.wishlist.id }, { service: s.recipes.id }]);
    const personId = await whoIs({ subject, address }, code);
    const person = await s.get('person', personId);
    assert.deepEqual([person.name, person.invite], [address, awaited.id]);
    for (const id of [awaited.id, invite.id]) assert.equal((await s.get('invite', id)).usedBy, personId);
    assert.deepEqual(await s.accessesOf(personId), [[s.wishlist.id, 'MEMBER'], [s.recipes.id, 'ADMIN']].sort());
  });

  it('uses both for someone who has an account', async () => {
    const { id, subject } = await s.newPerson();
    const [access] = await s.all('serviceAccesses', { person: id });
    await s.owner('removeServiceAccess', { id: access.id });
    const address = newAddress();
    const awaited = await s.awaitAddress(address, s.toRecipes);
    const { code, invite } = await s.makeCode();
    assert.equal(await whoIs({ subject, address }, code), id);
    for (const each of [awaited.id, invite.id]) assert.equal((await s.get('invite', each)).usedBy, id);
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'MEMBER'], [s.recipes.id, 'MEMBER']].sort());
  });

  it('withdraws the address invite when the sign-in couldn\'t use it', async () => {
    for (const [kind, providerVouches] of [['oauth2|discord', true], ['google-oauth2', false]] as const) {
      const [address, subject] = [newAddress(), newSubject(kind)];
      const awaited = await s.awaitAddress(address, s.toRecipes);
      await s.verify(subject, address);
      const { code, invite } = await s.makeCode();
      const id = await whoIs({ subject, address, providerVouches }, code);
      assert.equal(await s.inviteStatus(awaited.id), 'WITHDRAWN');
      assert.equal((await s.get('person', id)).invite, invite.id);
      assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'MEMBER']]);
      assert.deepEqual(await s.addressesOf(id), [[address, 'HELD']]);
    }
  });

  it('withdraws it for a removed person, who gets only what the code opens', async () => {
    const { id, subject } = await s.newPerson();
    await s.remove(id);
    const address = newAddress();
    const awaited = await s.awaitAddress(address, s.toRecipes);
    assert.equal(await whoIs({ subject, address }, (await s.makeCode()).code), id);
    assert.equal(await s.inviteStatus(awaited.id), 'WITHDRAWN');
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'MEMBER']]);
  });

  it('leaves the invite for an address let go of from them', async () => {
    for (const letBackIn of [false, true]) {
      const { id, subject, address, awaited } = await formerHolder({ letBackIn });
      if (letBackIn) {
        const [access] = await s.all('serviceAccesses', { person: id });
        await s.owner('removeServiceAccess', { id: access.id });
      }
      assert.equal(await whoIs({ subject, address }, (await s.makeCode()).code), id);
      assert.equal(await s.inviteStatus(awaited.id), 'WAITING');
      assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO']]);
    }
  });
});

// @spec(entities.account-code.rules.only-a-new-way)
// @spec(entities.sign-in-method.rules.added-by-code)
describe('an account code typed by a new sign-in', () => {
  it('adds one more way to sign in to its account, once, and nothing else', async () => {
    const { id, address } = await s.newPerson();
    const { code, accountCode } = await s.makeAccountCode(id);
    const [accesses, person] = [await s.accessesOf(id), await s.get('person', id)];
    const [subject, next] = [newSubject('oauth2|discord'), newAddress()];
    const answer = await gotIn({ subject, address: next }, code);
    assert.deepEqual([await s.personWith(answer.signIn.userId), answer.signIn.role, answer.addressUnverified], [id, 'MEMBER', false]);
    assert.equal(await s.accountCodeStatus(accountCode.id), 'USED');
    assert.deepEqual([await s.accessesOf(id), await s.get('person', id)], [accesses, person]);
    assert.deepEqual((await s.methodsOf(id)).map((method) => method.provider), ['google-oauth2', 'oauth2|discord']);
    assert.deepEqual(await s.addressesOf(id), [[address, 'HELD'], [next, 'HELD']]);
    assert.deepEqual(await gotIn({ subject, address: next }, code), answer);
    await refused({ subject: newSubject() }, code);
  });

  it('takes the person\'s own address', async () => {
    const { id, address } = await s.newPerson();
    await s.addWay(id, { address: address.toUpperCase() });
    assert.deepEqual(await s.addressesOf(id), [[address, 'HELD']]);
  });

  it('takes no other person\'s address', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const { code, accountCode } = await s.makeAccountCode(one.id);
    await refused({ subject: newSubject(), address: two.address }, code);
    assert.equal(await s.accountCodeStatus(accountCode.id), 'WAITING');
    assert.equal((await s.methodsOf(one.id)).length, 1);
  });

  it('works only where the person may use the service, and a removed one needs to be let in first', async () => {
    const { id } = await s.newPerson();
    const subject = newSubject();
    const first = await s.makeAccountCode(id);
    await refused({ subject, audience: RECIPES }, first.code);
    await s.remove(id);
    const { code, accountCode } = await s.makeAccountCode(id);
    await refused({ subject }, code);
    assert.equal(await s.accountCodeStatus(accountCode.id), 'WAITING');
    await s.letIn(id);
    assert.equal(await whoIs({ subject }, code), id);
  });

  it('never moves a sign-in that has an account', async () => {
    const [one, two] = [await s.newPerson(), await s.newPerson()];
    const { code, accountCode } = await s.makeAccountCode(one.id);
    await refused({ subject: two.subject, audience: RECIPES }, code);
    await s.remove(two.id);
    await refused({ subject: two.subject }, code);
    assert.equal(await s.accountCodeStatus(accountCode.id), 'WAITING');
    assert.equal((await s.methodsOf(two.id)).length, 1);
  });

  it('withdraws an invite that waits for the address, when that invite doesn\'t open the service', async () => {
    const { id } = await s.newPerson();
    const address = newAddress();
    const awaited = await s.awaitAddress(address, s.toRecipes);
    await s.addWay(id, { subject: newSubject(), address });
    assert.equal(await s.inviteStatus(awaited.id), 'WITHDRAWN');
    assert.deepEqual(await s.accessesOf(id), [[s.wishlist.id, 'MEMBER']]);
    assert.ok((await s.addressesOf(id)).some(([each]) => each === address));
  });

  it('is left unused when the waiting invite lets the sign-in in by itself', async () => {
    const { id } = await s.newPerson();
    const [address, subject] = [newAddress(), newSubject()];
    await s.awaitAddress(address);
    const { code, accountCode } = await s.makeAccountCode(id);
    assert.notEqual(await whoIs({ subject, address }, code), id);
    assert.equal(await s.accountCodeStatus(accountCode.id), 'WAITING');
  });

  // @spec(entities.invite.rules.not-for-last-holder)
  it('is refused while an invite waits for an address let go of from its person, by any holder', async () => {
    const last = await formerHolder();
    const earlier = await s.newPerson();
    await s.letGo(earlier.id, earlier.address);
    const later = await s.newPerson({ address: earlier.address });
    await s.letGo(later.id, earlier.address);
    await s.letIn(earlier.id);
    const awaited = await s.awaitAddress(earlier.address, s.toRecipes);
    for (const [person, address, invite] of [[last.id, last.address, last.awaited.id], [earlier.id, earlier.address, awaited.id]] as const) {
      const { code, accountCode } = await s.makeAccountCode(person);
      for (const subject of [newSubject(), newSubject('oauth2|discord')]) await refused({ subject, address }, code);
      assert.deepEqual([await s.accountCodeStatus(accountCode.id), await s.inviteStatus(invite)], ['WAITING', 'WAITING']);
    }
  });

  it('brings a let-go address back to its person when no invite waits for it', async () => {
    const { id, address } = await s.newPerson();
    await s.letGo(id, address);
    await s.letIn(id);
    await s.addWay(id, { address });
    assert.deepEqual(await s.addressesOf(id), [[address, 'LET_GO'], [address, 'HELD']]);
  });

  it('gives an address let go of by somebody else to its person, and withdraws the invite', async () => {
    const { address, awaited } = await formerHolder({ letBackIn: false });
    const other = await s.newPerson();
    await s.addWay(other.id, { address, audience: WISHLIST });
    assert.equal(await s.inviteStatus(awaited.id), 'WITHDRAWN');
    assert.ok((await s.addressesOf(other.id)).some(([each]) => each === address));
  });
});
