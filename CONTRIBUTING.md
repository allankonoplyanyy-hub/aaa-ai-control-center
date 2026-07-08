# Contributing

Thank you for your interest in AAA AI Control Center.

## Development setup

```bash
npm install
cp .env.example .env
npm run check
npm test
npm run smoke
npm start
```

## Contribution guidelines

- Keep changes small and focused.
- Do not commit secrets, `.env`, logs, backups, or customer data.
- Add or update tests for behavior changes.
- Preserve tenant isolation: company A must never read or write company B data.
- Prefer clear code over clever abstractions.
- Update documentation when changing setup, security, env variables, or APIs.

## Before opening a PR

Run:

```bash
npm run check
npm test
npm run smoke
```

If you touch production behavior, also review:

- `docs/SECURITY_HARDENING.md`
- `docs/PRODUCTION_CHECKLIST.md`
- `docs/COMPANY_LIMITS.md`
- `docs/OBSERVABILITY.md`

## Areas where help is welcome

- Provider integrations
- Security review
- Documentation and examples
- UI/UX improvements
- Business-specific prompt templates
- Deployment guides
- Test coverage
