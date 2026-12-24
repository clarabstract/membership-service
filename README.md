# membership-service

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, unreviewed, and its contract is not approved by the
> owner.** Claude, an AI coding agent, wrote the contract, the code, the tests
> and this page in an unattended session; no human has read them. The tests run
> the whole service against a real PostgreSQL 18, but it has never been
> deployed. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Keeps who belongs to which tenancy group and may use which service, for several
services that share one sign-in. A sign-in asks it who somebody is. Its owner
manages it all on its admin page.

- **Tenancy group**: people who share what they keep in the services. It has a
  name, and its ID is the tenant ID that the services use.
- **Person**: one account, with one ID in every service. It has one or more ways
  to sign in, the tenancy groups it is in, and the services it may use, each as
  an admin or a member.
- **Invite**: how a person gets in, by a code they type or by an address that is
  waiting for them. Each works once and lapses after 30 days.

It doesn't check who somebody is, issue tokens or send email.

## Let people in

At `<address>/admin`, signed in as the owner:

1. `addService` for each service, with the audience its tokens carry, such as
   `https://wishlist.example.org/mcp`.
2. `createTenancyGroup`, with its name.
3. `createInviteCode`, and give the person the code yourself. It is shown once.
   Or `addPersonByAddress`, for somebody whose sign-in will bring that address.

While there is one tenancy group, neither needs it named.

For a service that already keeps things under a tenant ID and a user ID of its
own, give those: `createTenancyGroup` takes the group's as `id`, and
`addPersonByAddress` takes the person's as `personId`. Do it before that person
first signs in, because neither ID can change afterwards.

| To | Use |
| --- | --- |
| Let somebody use one more service | `allowService`, or another invite |
| Make somebody an admin of one service, or a member again | `changeServiceRole` |
| Give an account another way to sign in | `createAccountCode`. The code works once, for a day, and a new one replaces it |
| Take a way to sign in off | `endSignInMethod`, but not the last one. It stays held for that person |
| Undo that the wrong person typed an account code | `releaseSignInMethod`, which also lets go of the address it brought. They can then be invited as themselves |
| Put somebody who is here already in a tenancy group | `addMember`. It opens no service: that is `allowService` |
| Stop an invite or a code | `withdrawInvite`, `withdrawAccountCode` |
| Take somebody out | `removeServiceAccess`, `removeMember`, or `removePerson` for everything at once |
| See who used an invite, and when | `invite`, `invites` |
| Change what a service is called, or its address | `renameService`, `changeServiceAudience` |

A change reaches somebody's token when it is next renewed.

A new code takes the place of one that still waits: an account code for the same
person, and an invite code with the same `intendedFor` for the same services and
tenancy group. So two people who go by the same name need a different `intendedFor`
each, or the first one's code stops working. `createInviteCode` answers with the one
it replaced, as `replacedInvite`.

`removePerson` also withdraws the account code and the invites by address that wait
for them. An invite code isn't tied to a person: withdraw it yourself if they may
have one. Somebody who is here already, removed or not, is let in again with
`addMember` and `allowService`, or by an invite code. An invite for their address is
refused, and says whose it is. One made before the address was theirs never lets back
in a person who is in no tenancy group.

## What it holds to

- **An address belongs to one person at most.** A new sign-in whose verified
  address is somebody's never becomes a second person, not even with a valid
  invite. It can only join that person's account, with an account code. An
  address by itself never joins anything. Only `releaseSignInMethod` frees one.
- **Nobody new without a verified address.** A sign-in that belongs to nobody and
  brings none is refused with `VerifiedAddressNeeded`, whatever code it has.
- **Who invited a person is never lost.** People, their ways to sign in, invites
  and account codes are ended and never deleted. The database itself refuses to
  delete them, or to change who was invited by whom and who used what. Somebody
  who was removed and is let in again is the same person, unless their way to sign
  in was released.
- **Codes are kept only as SHA-256 hashes**, of 80 random bits. Nothing counts
  wrong codes; their length is what keeps them from being guessed.
- **A refusal doesn't say whether a code or an address was ever good.** The one
  accepted exception: a good invite code typed by someone whose verified address
  is another account's gets `InviteNeeded`, and a bad one `CodeRefused`.

## Call it from a sign-in

`resolveSignIn` and `useSignInCode`, over JSON-RPC at `<address>/jsonrpc`, with a
token that has the role `SCRIPT` and the scope `membership:write`.
[The schema](spec/schema.graphql) says what each does, and
[sign-in-operations.md](spec/conventions/sign-in-operations.md) is the short form.

```
curl <address>/jsonrpc -H "Authorization: Bearer $ACTION_TOKEN" -H 'Content-Type: application/json' -d '{
  "jsonrpc": "2.0", "id": 1, "method": "resolveSignIn",
  "params": {
    "audience": "https://wishlist.example.org/mcp",
    "issuer": "https://example.eu.auth0.com/",
    "subject": "google-oauth2|123",
    "email": "rook@example.org",
    "verifiedEmail": "rook@example.org"
  }
}'
```

`email` is what an invite by address is matched to. `verifiedEmail` is what makes an
address the person's, and a sign-in that is new here needs it. Send either only when
the provider has verified it.

## Run it locally

Needs Node 22.18 or later, and these packages in folders beside this one, since
they aren't on npm: `service-surfaces-host`, `service-deployment-setup`,
`jwt-tenant-auth` and the packages those name with `file:` in their
`package.json`, each installed and built.

```
npm install
npm run build
npm run serve-locally
```

starts it at `http://127.0.0.1:8080` (`PORT` changes that) with nobody in it, a
PostgreSQL of its own and a stand-in for the sign-in, and prints a token for the
owner and one for the Action. Ctrl+C stops it, and all it kept is gone.

`npm test` builds, checks the types and runs every test. `npm install` runs no
install scripts, here or in the packages beside this one (`.npmrc`). npm keeps
copies of those packages: after one changes, delete its folder from `node_modules`
and install again.

## How it is built

The contract is in [spec/](spec). `@spec(...)` comments in the code and the SQL say
which part of it each piece implements.

Two things here are called a tenant, and they are not the same. The runtime keeps
every row in the tenant of whoever calls, and this service's own callers, the owner
and the Action, all have one tenant: the directory. So `tenant_id` is the directory
in every row of every table. A `tenancy_group_id` is only a value here. It is the
other services that use it as their `tenant_id`.

For the same reason this service's own sign-in can't ask this service. It keeps one
fixed tenant, so the owner gets in also when everything else here is wrong.

Only the owner makes invites, and each lets one person in. Codes for several people,
invites that people make and services that anyone may join would each need a
migration. Every person already has the person who invited them
(`person.invited_by_person_id`), which is empty for now: the owner did. Which tenancy
groups a sign-in works in may one day differ by service; `groupsFor` in
`src/sign-ins.ts` is the one place that decides it.

## Deploy it

With [service-deployment-setup](../service-deployment-setup), after `npm run build`.
The owner needs the roles `CHAT` and `OWNER`, and the Action's credential `SCRIPT`
alone. With `SCRIPT` as well, the owner's admin page would also show the two
operations that only the Action is to call. An applied migration can't be changed: add a new file.

## Not verified

- A deployment: Cloud Run, Neon and its pooler, and real Auth0 tokens.
- The admin page in a browser. The tests only see that it is served.
- The membership Action calling it. It is built apart, from the same short form.
