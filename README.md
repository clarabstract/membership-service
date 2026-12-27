# membership-service

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, code unreviewed, never deployed.** The owner reviewed and
> approved the contract in [spec/](spec) on 2026-12-27. Claude, an AI coding
> agent, wrote the code, the tests and this page, and no human has reviewed
> them. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Keeps which people the owner let into which services, for several services that
share one sign-in. A sign-in asks it who somebody is. Its owner manages it all on
its admin page.

- **Person**: one account, with one user ID in every service. It has one or more
  ways to sign in, and the services it may use, each as an admin or a member.
- **Tenancy group**: what services keep things by. Everyone has one of their own,
  made with them, and its tenant ID is the `tenant_id` that services use. The owner
  can put a person in somebody else's as well, for one service at a time.
- **Other roles**: what a service declares beyond admin and member. The owner gives
  them to members one by one. An admin has them all.
- **Invite**: how a person gets in, by a code they type or by a Google address
  that is waiting for them. Each lets in one person once.

It doesn't check who somebody is, issue tokens or send email.

[How memberships work](docs/how-memberships-work.html) has the diagrams (open the
file in a browser). [The schema](spec/schema.graphql) says exactly what each
operation does.

## Services

A service gets on the list by itself: the membership Action calls
`makeServiceKnown` when someone tries to sign in to it, with the audience, the name
and the roles from the Action's settings. So try to sign in to a new service once, then let
people in. Being listed lets nobody in. A service is never removed, and one whose
audience changes is another service, which nobody has been let into.

A role that a service stops declaring stays on whoever has it, marked `(no longer
declared)` in their `standing`, and can't be given any more. When the service
declares it again, it is the same role.

## Let people in

At `<address>/admin`, signed in as the owner:

- `createInviteCode`, and give the person the code yourself. It is shown once.
- Or `addPersonByAddress`, for somebody who will sign in with Google and that
  address. It sends no email.

Each names at least one of the `services`, with a role (`MEMBER` unless you say
`ADMIN`) and, for a member, any `otherRoles`. With a `tenancyGroup`, whoever gets
in is also put in that person's group, in each service the invite newly opens, and
works there.

For somebody who is here already, `allowService` opens one more service and
`changeServiceRole` changes their role in one. `giveRole` and `takeRoleAway` are for
the other roles. A change reaches somebody's token when it is next renewed.

An edit says which `version` of the record it is based on, as `expectedVersion`. If
the record has changed since, the edit is refused: read it again.

## Share a tenancy group

`putInTenancyGroup` puts a person in somebody else's group for one service. They
work there from then on, unless you say `worksThere: false`, and
`changeDefaultTenancyGroup` changes it later. `removeFromTenancyGroup` ends it. A
person is in at most 16 groups for one service, their own included.

A group's first name is its person's, or `Group` and its tenant ID when that doesn't
fit a group's name. `renameTenancyGroup` changes it.

## Move a service that already keeps things

It keeps them under a tenant ID and a user ID of its own. Let its person in first,
then give them those: `changeTenantId` for their tenancy group, and `changeUserId`
for the person. Both count in every service, so anything a service already kept
under the old ones is no longer found. Do it before they use any service.

## Codes

A code is typed by somebody who isn't let in yet. Capitals, white space
and any kind of dash don't matter, O is read as 0, and I and L as 1.

| Code | What it does | Works |
| --- | --- | --- |
| Invite code (`createInviteCode`) | Lets in whoever types it first, at a service it opens: a new person, or somebody here already, who gets the services it opens and keeps the roles they have. It lets a removed person back in as the same person | Once, for 30 days, or 7 when it names a tenancy group |
| Account code (`createAccountCode`) | Adds one more way to sign in to one person's account, for a sign-in that belongs to nobody. It opens no service, so it works only at one the person may use | Once, for a day |

A new code takes the place of one that still waits: an account code for the same
person, and an invite code with the same `intendedFor` for the same services. So
two people who go by the same name need a different `intendedFor` each.
`createInviteCode` answers with the one it replaced, as `replacedInvite`.
`intendedFor` is only your label: it isn't compared with who types the code.

## Take access away

A change takes effect when a token is next renewed.

| To | Use |
| --- | --- |
| Stop an invite or a code that still waits | `withdrawInvite`, `withdrawAccountCode` |
| Stop somebody using one service | `removeServiceAccess` |
| Take one of a member's other roles away | `takeRoleAway` |
| Take somebody out of another person's tenancy group | `removeFromTenancyGroup` |
| Take a way to sign in off | `endSignInMethod`, but not the last one. It can't be undone: that sign-in is never used here again |
| Take somebody out altogether | `removePerson` |
| Let them back in | `allowService`, once for each service, or an invite code. They are the same person |

`removePerson` keeps the account, its tenancy group, its ways to sign in and its
addresses. It withdraws the account code that waits for it and invites that name
its tenancy group. People you put in that group stay in it. An invite code isn't
tied to who gets it: withdraw one they may have yourself.

Taking a service away also ends the other roles and other people's tenancy groups
they had there. Letting them in again brings none of it back.

When somebody's last way to sign in is in the wrong hands, use `removePerson`. If
you let the person in again, that way gets in too, until an account code has added
another and you take the old one off.

## Undo a mistake

**The wrong person used an invite code.** If the code made them a new person,
`removePerson`. Their address stays with the removed account. To let somebody else
use it, `releaseAddress`. If they were here already, `removeServiceAccess` for each
service they couldn't use before; if you had removed them, `removePerson` again.

**The wrong person typed an account code.** `endSignInMethod` on the way they
added. If their address became the account's (see `personAddresses`), first write
down the account's `serviceAccesses`, `givenRoles` and `memberships`, because
`removePerson` deletes them. Then `removePerson`, `releaseAddress` for that address,
and `allowService` for each service on your list, with its role and the rest. They can then be
invited as themselves, with that address and another sign-in.

**To give a released address back** to the person who had it, first withdraw any
invite that waits for it. Until you do, a new sign-in with it either uses that
invite and becomes another person for good, or has an account code of theirs
refused. Let back in, they get the address again at their next sign-in that has it
verified, unless it is somebody's or an invite waits for it by then.

## What it holds to

- **An address belongs to one person at most.** A new sign-in whose verified
  address is somebody's never becomes a second person, not even with a good code.
  It can only join that person's account, with an account code. An address by
  itself never joins anything.
- **Nobody new without a verified address.** A provider vouches for it, or a
  message of yours verified it. For an email address and a password, only the
  message counts.
- **An invite by address never lets a removed person back in.**
- **Who invited a person is never lost.** People, their ways to sign in and
  addresses, invites and account codes are ended and never deleted. Services,
  other roles and tenancy groups taken away are deleted, and no history has them yet.
- **Codes are kept only as SHA-256 hashes**, of 80 random bits. Nothing counts
  wrong codes: their length is what keeps them from being guessed.
- **A refusal doesn't say why.** `CodeRefused` is the same whatever is wrong.
  `InviteNeeded` tells only that a new sign-in's verified address has an account,
  and which provider it signs in with.

## Call it from a sign-in

The membership Action calls JSON-RPC at `<address>/jsonrpc`, with a token that has
the role `SCRIPT` and the scopes `membership:write` and `membership:admin`. Without
the second, no role counts.

```
curl <address>/jsonrpc -H "Authorization: Bearer $ACTION_TOKEN" -H 'Content-Type: application/json' -d '{
  "jsonrpc": "2.0", "id": 1, "method": "resolveSignIn",
  "params": {
    "audience": "https://notes.example.org/mcp",
    "issuer": "https://example.eu.auth0.com/",
    "subject": "google-oauth2|123",
    "address": "someone@example.org",
    "providerVouches": true
  }
}'
```

- `audience` is the one the issuer is issuing this token for, never what the
  request asked for. Don't call for one the Action's settings don't list.
- `address` is the one the provider gave at this sign-in, verified or not. Leave
  it out when there is none. `providerVouches` says whether the provider vouches
  for it.
- Take all of these from the issuer's record of the sign-in, never from a form.

`useSignInCode` takes the same and `code`, what the person typed. Call it after
`resolveSignIn` answered `InviteNeeded`.

A sign-in that gets in is a `result` with `signIn` and `addressUnverified`. `signIn`
has `userId`, `role`, `otherRoles` (names), `defaultTenantId` and `tenancyGroups`,
each with its `tenantId` and `name`, the person's own first. A refusal is a
JSON-RPC error with code `-32009`, and its name is in
`error.data.errors[0].__typename`. Both calls are safe to repeat.

| Answer | What the caller does |
| --- | --- |
| `signIn` | Puts it in the token. |
| `signIn` with `addressUnverified: true` | The same: the person is in. It may offer to verify the address, but not promise that it becomes theirs. |
| `VerifiedAddressNeeded` | Sends a message to the address, calls `recordVerifiedAddress` once they typed back what it said, and calls again. For an email address and a password, nothing else works. With any other provider they can also verify the address there and sign in again, which is the only way when it gave no address. A code wasn't looked at. |
| `InviteNeeded` with `existingAccountProvider` | Tells them they already have an account that signs in with that provider: they sign in that way, or type an account code made for it. |
| `InviteNeeded` | Says they need an invite, and asks for a code. |
| `CodeRefused` | Says the code can't be used. Nothing changed. |
| Anything else | Fails the sign-in. `-32602` is bad input. |

`recordVerifiedAddress` takes `issuer`, `subject` and `address`. Call it only once
the person typed back what your message said, in the same sign-in. It lets nobody
in, so call `resolveSignIn` next. `AddressAlreadyVerified` means it was recorded
before, and is as good as a result. So is `ServiceAlreadyKnown` from
`makeServiceKnown`, when nothing was new.

## Run it locally

Needs Node 22.18 or later, and these packages in folders beside this one, since
they aren't on npm: `service-surfaces-host`, `service-deployment-setup`,
`graphql-command-runner`, `jwt-tenant-auth`, the packages those name with `file:` in their `package.json`,
and the ones those name in turn, down to `pg-tenant-guard`. Each has to be
installed and built.

```
npm install
npm run build
npm run serve-locally
```

starts it at `http://127.0.0.1:8080` (`PORT` changes that) with nothing in it, a
PostgreSQL of its own and a stand-in for the sign-in, and prints a token for the
owner and one for the Action. There is no Action running, so call
`makeServiceKnown` with its token to get a service on the list. Ctrl+C stops it,
and all it kept is gone.

`npm test` builds, checks the types and runs every test. `npm install` runs no
install scripts, here or in the packages beside this one (`.npmrc`). npm keeps
copies of those packages: after one changes, delete its folder from `node_modules`
and install again.

## How it is built

The contract is in [spec/](spec). `@spec(...)` comments in the code and the SQL say
which part of it each piece implements. `src/locks.ts` says how calls at the same
moment take turns.

Two things here are called a tenant, and they are not the same. The runtime keeps
every row in the tenant of whoever calls, and this service's own callers, the owner
and the Action, all have one tenant: the directory. So `tenant_id` is the directory
in every row of every table. A tenancy group's own tenant ID
(`tenancy_group.service_tenant_id`) is only a value here. It is the other services
that use it as their `tenant_id`.

Records have IDs that only the owner sees. Services are told a person's `userId` and
a group's `tenantId`, which the owner can change.

For the same reason this service's own sign-in can't ask this service. It keeps one
fixed tenant, so the owner gets in also when everything else here is wrong.

Only the owner makes invites. Invites that people make and codes for several people
would each need a migration. Every person has a column for who invited them
(`person.invited_by_person_id`), empty for now.

`makeServiceKnown` refuses this service's own audience. An operation isn't told the
service's address, so `src/text-formats.ts` reads it from `PUBLIC_ADDRESS`, which a
deployed service always has. Where that isn't set, it isn't checked.

## Deploy it

With [service-deployment-setup](../service-deployment-setup), after `npm run build`.
It gives the owner every role on the admin page, `SCRIPT` included, so that page
also shows the four operations meant for the Action. Give the Action's credential
`SCRIPT` alone. An applied migration can't be changed: add a new file.

**Not yet deployable.** What the other packages still owe it:

- The setup doesn't make the `operation_run` table, which every change writes to, or
  let the service's login insert into it. The tests do that themselves.
- Nothing asks for the `membership:admin` scope yet: not the admin page's sign-in,
  nor the setup for the Action's credential. Without it nobody has a role.
- **No history is kept yet**, though the contract asks for one: after a person is
  taken out of a tenancy group, nothing says they were in it. `operation_run` has
  only who ran what, when. [pg-record-history](../pg-record-history) does it, but the
  setup has to install it for the service's login first.
- `jsonrpc-surface` answers an edit of an outdated record as an unexpected error.
  The admin page uses GraphQL, which says `CONFLICT`.

In the setup's config, set `script.access` to `read-and-write`, since `init`
writes `read`: this is the Action's credential, and every call it makes needs
`membership:write` and `membership:admin`. The setup can't give write alone yet. The read scope that
comes with it opens nothing here, because every query is for `OWNER` only.

## Not verified

- A deployment: Cloud Run, Neon and its pooler, and real Auth0 tokens.
- The admin page in a browser. The tests see that it is served and which
  operations it offers the owner.
- The membership Action calling it. It isn't part of this package.
