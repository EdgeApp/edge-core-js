# Releasing edge-core-js

Pushing a tag named `v<version>` publishes that version to npm. The
[npm publish](../.github/workflows/npm-publish.yml) workflow builds the tagged
commit, runs `npm run verify`, and publishes the package with a provenance
attestation. It uses npm trusted publishing, so there is no npm token. Only
repository admins can push `v*` tags.

## Cut a release

1. On `master`, set the version in `package.json` and `package-lock.json`, and
   move the `Unreleased` entries in `CHANGELOG.md` under a heading for the new
   version. `npm version <version> --no-git-tag-version` edits both JSON files.
2. Commit, tag and push:

   ```sh
   git commit -am v2.57.0
   git tag v2.57.0
   git push --atomic origin master refs/tags/v2.57.0
   ```

   Keep `--atomic`. Without it, GitHub can reject `master` and still take the
   tag, which publishes a commit that is not on `master`. If the push is
   rejected, delete the local tag, update the release commit on top of the
   latest `master`, and tag it again.

   Use the full `refs/tags/` name. It works even when a branch has the same
   name as the tag.

3. Follow the run on the repository's Actions page. Then check the result:

   ```sh
   npm view edge-core-js dist-tags
   ```

The tag must be `v` plus the version in `package.json`, or the run fails
before it builds anything. The version picks the npm dist-tag:

| Version                               | Dist-tag   |
| ------------------------------------- | ---------- |
| Higher than npm's `latest`            | `latest`   |
| Lower than npm's `latest`             | `backport` |
| A prerelease, such as `2.57.0-beta.0` | `beta`     |

If npm already has the version, the run passes with a warning and
publishes nothing.

Tags publish one at a time, so each run compares with npm's current `latest`.
GitHub keeps only one run waiting, and a newer tag cancels it. If that happens,
choose "Re-run all jobs" on the cancelled run.

To try the build without publishing, run the workflow by hand from the Actions
page. A manual run never publishes.

## Cut a beta

Commit a prerelease version, such as `2.57.0-beta.0`, on any branch. Then tag
it and push the branch and the tag the same way, with `--atomic`. `latest`
does not move. `beta` always moves to the last prerelease published, even one
lower than the current `beta`.

## Cut a backport

GitHub runs the workflow file in the tagged commit. A tag on a commit without
`npm-publish.yml` publishes nothing and reports nothing.

1. Branch from the old release's tag. These steps work from v2.45.0 on. An older
   branch also needs a `package-lock.json`, which `npm ci` reads.
2. If the branch does not have `.github/workflows/npm-publish.yml`, cherry-pick
   the commit that added it, "Publish to npm from a version tag". It needs no
   other commit, and the branch keeps its own `verify` script. If the account
   or wallet cache tests fail now and then on a branch from v2.54.0 to v2.56.0,
   also cherry-pick "Fix a race in the account cache tests".
3. Add the fixes, then commit the version, tag it and push the branch and the
   tag as above, with `--atomic`.

## When a publish fails

To try a run again, choose "Re-run all jobs", never "Re-run failed jobs". The
second one reuses the dist-tag from the first try, which can move `latest` back
to an older version.

- **Build and verify failed**: npm has nothing. If the cause was temporary,
  re-run it. If the code needs a fix, commit it, delete the tag here and on
  GitHub, and tag the new commit.
- **Publish failed**: check `npm view edge-core-js versions` first. If the
  version is missing, fix the cause and re-run. If the version is there, the
  publish worked and there is nothing to do.
- **The tag is on the wrong commit**: cancel the run first, since deleting the
  tag does not stop it. Then check `npm view edge-core-js versions`. If the
  version is missing, delete the tag here and on GitHub, and tag the right
  commit. If the version is there, treat it as a bad package.
- **The package is bad**: npm versions cannot be replaced. Publish the next
  version, and mark the bad one with `npm deprecate`.

## One-time setup

On GitHub:

1. An environment named `npm-publish`, with deployments limited to tags
   matching `v*`.
2. A tag ruleset on `v*` that lets only repository admins create, update or
   delete tags. A pushed tag publishes, using the workflow file in the tagged
   commit, so without this rule anyone with write access could publish.

On npmjs.com, as an owner of the package:

1. Under Settings → Trusted publishing, add a GitHub Actions publisher:
   organization `EdgeApp`, repository `edge-core-js`, workflow
   `npm-publish.yml`, environment `npm-publish`. Allow `npm publish`.
2. Publish something through it within 2 days, such as a beta. An unused
   publisher expires, and npm does not check its values until that first
   publish. An expired one cannot be edited, so delete it and add it again.
3. Under Publishing access, choose "Require two-factor authentication and
   disallow tokens", and revoke any npm token used for this package.

## Checks after a `/rebase`, `/autosquash` or `/fixup` comment

Each of these comments makes GitHub Actions push the rebased branch, and GitHub
holds the checks on that push. Someone with write access has to approve them
on the pull request before `verify` runs.
