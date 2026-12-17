# Releasing

**Nothing has been released yet.** Three things in `npm run check:release` stand in the way on purpose, so that it cannot happen by accident.

## Version numbers

Versions follow [Semantic Versioning](https://semver.org). Before 1.0, the middle number is the breaking one: `0.1.x` to `0.2.0` may break, `0.1.0` to `0.1.1` may not.

Types are only part of the contract. These are breaking too, even if every type stays the same:

| Change | Why |
|---|---|
| A night that was blocked is now free, or needs no approval | It can cause a double booking |
| How an event's key is made | Every stored block would look removed and added again |
| How outbound event IDs are made | Every site would see all events replaced |
| What is kept in a `BlockStore`, or the SQLite tables | Existing data must be converted. Raise `SCHEMA_VERSION` and add the step |
| The text of a `ReleaseProposal.id` | Reviewed approvals would no longer match |
| A newer minimum Node version | Hosts may not be able to install it |

Blocking *more* in an unclear case is a fix, not a break, but the changelog must say so: hosts will notice it.

`api.txt` lists the public API. `npm run verify` fails when it changes, until you run `npm run api:accept` and commit the difference. It cannot see the behaviour in the table above.

## How a release works

```
tag v0.1.0 ──► build: every check, then one .tgz
                 └► stage: the same .tgz waits on npm
                      └► draft: the same .tgz in a draft GitHub release
                           └► you approve on npm, then publish the draft
```

- **The file you approve is the file that was tested.** It is built once and passed along.
- **No npm password or token is stored.** GitHub proves to npm which workflow is running (*trusted publishing*), and gets a short-lived permission to stage, not to publish.
- **A person makes it public**, with two-factor authentication on npm.
- **The job that may talk to npm runs no dependency code.** Building and staging are separate jobs.

## Before the repository is public

Publishing cannot be undone, so these were settled first:

- **License:** MIT, confirmed by the owner on 16 December 2026.
- **Author's address:** every commit uses a GitHub no-reply address.

Just before making it public, run `npm run check:private -- --history` once more and read the result. It knows common shapes only, so also read the files.

## Setting up, once

1. Push to GitHub and wait for CI to pass.
2. In `package.json`, add `repository` with the GitHub address and remove `"private": true`. Commit.
3. On GitHub, under *Settings*:
   - *Environments*: create `npm`, allow only tags matching `v*`, and require your approval.
   - *Rules*: protect tags matching `v*`.
   - Turn on immutable releases and private vulnerability reporting.
4. On npm, turn on two-factor authentication. Check that the name `rental-sync` is free: open `https://www.npmjs.com/package/rental-sync`.
5. npm needs the package to exist before it can trust a workflow. From a clean checkout, with npm 11.15 or newer, run `npm login` and `npm stage publish`. This creates a public placeholder, version `0.0.0-stage`. Then reject the staged 0.1.0, because the workflow should build the real one.
6. In the package's settings on npm, add a trusted publisher: this repository, `release.yml`, environment `npm`. Leave direct publishing off. It expires if unused for two days, so continue at once.
7. Under *Publishing access*, choose to require two-factor authentication and disallow tokens.

Step 5 follows npm's documentation, but has not been tried. If npm does not accept a trusted publisher for a placeholder, or will not take 0.1.0 again after a rejection, approve the hand-staged 0.1.0 instead and use the workflow from 0.1.1.

## Each release

1. Set the version with `npm version 0.1.0 --no-git-tag-version` (leave this out if it is already right).
2. In `CHANGELOG.md`, change the heading to `## 0.1.0 (2026-12-31)`, with the real version and date.
3. Run `npm run verify` and `npm run check:release`. Commit.
4. Push, and wait for CI. Then:

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

5. Approve the `npm` environment on GitHub when asked.
6. On npm, open *Staged Packages*, look through the files, and approve.
7. On GitHub, read the draft release and publish it.
8. In an empty folder, run `npm install rental-sync@0.1.0` and `npm audit signatures`.

## If a release is bad

Never reuse a version number. Run `npm deprecate rental-sync@0.1.0 "what is wrong"` and release a fix. Unpublishing breaks everyone who pinned it, and npm allows it only in some cases.

## Using it without npm

A packed file works as a pinned dependency, with nothing published:

```bash
npm pack
```

Copy `rental-sync-0.1.0.tgz` into the other project and install it from there. The lock file records its hash, so a changed file is refused.
