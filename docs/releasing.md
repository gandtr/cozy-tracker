# Releasing

How a version of cozy-tracker goes out. The checks can run anywhere; **the publish steps are for
the owner to run by hand**, from a clean checkout of `main`. Nothing in CI publishes.

## 1. Checks, in order

1. `git status` is clean and `main` is what GitHub has (`git fetch && git status`).
2. `npm test`: every test passes. `tests/package-install.test.js` packs the package, installs the
   tarball into a temporary project and runs every command from there; it must pass, not skip.
3. The CI steps: `npm run build`, `npm run build:example`, `npm run lint:example`,
   `node tools/render.js build/lantern_walk.it --stats-only`.
4. `node tools/schema.js --check`: the schemas match the code.
5. `npm pack --dry-run`: read the file list. It should hold the tools, `player/`, `vendor/`,
   `sid/`, `schema/`, `songs/`, `examples/`, `docs/`, the licences and notices, and no `demos/`,
   `tests/` or site files. Note the package size.
6. `npm pkg fix --dry-run` prints nothing.
7. `CHANGELOG.md`: move the "Unreleased" entries under a heading with the new version and the
   date, and choose the version by [semantic versioning](https://semver.org/): a removed or
   renamed command, option, export or song field, or a command that now refuses what it accepted,
   is a major change; a new command, option or export is a minor change; fixes alone are a patch.

## 2. Publish (owner, by hand)

```sh
npm version <major|minor|patch> --no-git-tag-version   # updates package.json and package-lock.json
git commit -am "Release <version>"
git tag v<version>
npm login                                              # once per machine
npm publish --access public                            # asks for the one-time password
git push origin main v<version>
```

Then check from outside the checkout:

```sh
cd "$(mktemp -d)" && npm init -y >/dev/null
npm install cozy-tracker
npx cozy-json2it node_modules/cozy-tracker/songs/demo.json   # → ./build/demo.it
```

Pushing `main` deploys the website (GitHub Pages serves it): release when the site may change too.
