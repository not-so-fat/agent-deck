Read [ARCHITECTURE.md](ARCHITECTURE.md) first.

## Development

Use Node.js 24 from `.nvmrc`. Run commands from the repository root.

- Install dependencies with `npm ci` and build with `npm run build`.
- Start the development services with `npm run dev:all`.
- Run `npm run lint` and `npm test`. See [Testing](docs/TESTING.md) for targeted checks.
- Follow the [development guide](docs/DEVELOPMENT.md) for workspace commands and file locations.

## Changes

- Update the architecture in the same PR as any ownership, contract or deployment change.
  Explain any change under `contract/` that leaves the architecture untouched.
- Keep setup instructions in [Setup](docs/SETUP.md) and user workflows in [User flows](docs/USER_FLOWS.md).
- Edit generated harness guidance in `packages/cli/src/agent-harness.ts` and keep the checked-in block in sync.
- Keep version bumps and tags for the [release workflow](docs/PUBLISHING.md).
