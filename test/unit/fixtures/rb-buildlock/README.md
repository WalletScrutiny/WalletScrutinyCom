Real output of each JavaScript package manager for `package.json` here (one
normal dependency with a nested older `is-number`, one scoped, one dev
dependency `ms`, one macOS-only optional `fsevents`), installed on Linux.
`test/unit/rb-buildlock.test.mjs` copies the `installed.*` files to where the
tool leaves them: `node_modules/` is not committed.

- `npm/`: npm 10, `npm install --omit=dev`; `installed.package-lock.json` is `node_modules/.package-lock.json`
- `yarn1/`: Yarn 1.22.22, `yarn install --production`
- `yarn4/`: Yarn 4.12.0, `nodeLinker: node-modules`, `yarn install`; `installed.yarn-state.yml` is `node_modules/.yarn-state.yml`
- `yarn4-peer/`: Yarn 4.12.0, `nodeLinker: node-modules`, `yarn install` of its own `package.json` (react, react-dom, resolve): react-dom has a peer dependency, so `.yarn-state.yml` lists it as a `virtual:` copy, and yarn patches resolve
- `pnpm/`: pnpm 10.33.0, `pnpm install --prod`; `installed.lock.yaml` is `node_modules/.pnpm/lock.yaml`, `installed.modules.yaml` is `node_modules/.modules.yaml` (storeDir replaced)
- `bun/`: bun 1.3.11, `bun install`, then `bun install --production --frozen-lockfile` left `bun.lock` unchanged
