import { readFileSync } from 'node:fs';
import type { HostedService } from 'service-surfaces-host';
import { handlers } from './handlers.ts';

// The same relative path from src/ and from dist/.
const specFile = (path: string) => readFileSync(new URL(`../spec/${path}`, import.meta.url), 'utf8');

const ENTITIES = [
  'tenancy-group', 'person', 'person-address', 'address-verification', 'sign-in-method', 'membership', 'service', 'service-role',
  'service-access', 'given-role', 'invite', 'invited-service', 'account-code',
];

/** The membership service, ready for `startService`. Importing it starts nothing. */
export const service: HostedService = {
  name: 'membership',
  schema: specFile('schema.graphql'),
  entitySpecs: ENTITIES.map((entity) => specFile(`entities/${entity}.yaml`)),
  // The admin page needs GraphQL, and the membership Action calls JSON-RPC.
  surfaces: { rest: false, connect: false, mcp: false },
  handlers,
};
