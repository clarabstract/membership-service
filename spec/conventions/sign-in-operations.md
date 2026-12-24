# membership-service: the three operations the Action calls

Draft, 2026-12-24, written before the service's own contract so both can
be built at once. The service's `spec/schema.graphql` replaces it.

JSON-RPC 2.0, `POST <service address>/jsonrpc`, bearer token with the
scope `<service name>:write`, role `SCRIPT`. All are mutations declared
idempotent, so none takes an `idempotencyKey` and each call answers from
what is stored at that moment. All take:

| Argument | Type | What it is |
| --- | --- | --- |
| `audience` | `String!` | The audience of the service being signed in to |
| `issuer` | `String!` | The token issuer, as in a token's `iss` |
| `subject` | `String!` | The issuer's own ID for the login |

The first two also take:

| Argument | Type | What it is |
| --- | --- | --- |
| `email` | `String` | The Google address, only when the login is a Google one and the address is verified; otherwise left out |
| `verifiedEmail` | `String` | The address, when any provider says it is verified; otherwise left out |

- `resolveSignIn(audience, issuer, subject, email, verifiedEmail)`
- `useSignInCode(audience, issuer, subject, email, verifiedEmail, code: String!)`
- `linkSignIn(audience, issuer, subject, verifiedEmail: String!, existingSubject: String!)`:
  only right after the same person has signed in to `existingSubject` too

Each answers with a payload whose `signIn` is, on success:

- `userId`: ID, the person's internal user ID
- `role`: `ADMIN` or `MEMBER`, in the service asked about
- `defaultTenancyGroupId`: ID
- `tenancyGroups`: a non-empty list of `{ tenancyGroupId: ID, name: String }`

Or with one declared error:

- `InviteNeeded`, from any: this login can't use this service, and no
  waiting address matches it. Says nothing about why. Its
  `existingAccountProvider` (`String`, or null) is set only when the login
  belongs to nobody and `verifiedEmail` is an address of an account that is
  in use: that account's provider, such as `google-oauth2`.
- `CodeRefused`, from `useSignInCode` only: the code is unknown, used,
  lapsed, withdrawn, for another service or not for this login, never
  saying which.
- `LinkRefused`, from `linkSignIn` only, never saying why.

`resolveSignIn` accepts a waiting address by itself. `useSignInCode` takes
invite codes and account codes. For someone who can already use the
service it answers as `resolveSignIn` does and leaves the code unused.
