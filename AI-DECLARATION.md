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

- Written by Claude, an AI coding agent. The owner reviewed and approved the contract in `spec/` on 2026-12-27. No human has reviewed the code, the migrations, the tests or the documentation. It has never been deployed.
- What checks exist: tests of the service through real HTTP over JSON-RPC, with real signed tokens from a local issuer, against a real PostgreSQL 18 prepared by the deployment setup's own code. They cover who may call each operation, the sign-in and code cases, tenancy groups and roles, edits of outdated records, simultaneous calls, statements the database has to refuse, and that no table holds a code. The admin page is only checked as served and for the operations it offers.
- What doesn't: a review by another AI model but no human code review, no security audit, no load test, no deployment. The README lists what isn't verified.
