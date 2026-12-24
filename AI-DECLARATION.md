---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude, an AI coding agent, in an unattended session from a brief. The owner has approved neither the contract in `spec/` nor the code, migrations, tests and documentation, and nobody has reviewed them.
- What checks exist: tests of the service through real HTTP over JSON-RPC, with real signed tokens from a local issuer, against a real PostgreSQL 18 prepared by the deployment setup's own code. They include simultaneous uses of one code and of one address, and the statements that would change who invited a person.
- What doesn't: no human code review, no security audit, no load test, no deployment. The README lists what isn't verified.
