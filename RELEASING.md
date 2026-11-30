# Releasing

A release is one tag and one approval. `.github/workflows/release.yml` does the rest.

## Cut a release

1. Open a PR that sets the version in `package.json` and `package-lock.json` (`npm version <x.y.z> --no-git-tag-version`). Merge it.
2. Tag the merge commit and push the tag:

   ```bash
   git tag -a v<x.y.z> -m "sportsclaw-engine-core <x.y.z>" <merge commit>
   ```

   ```bash
   git push origin v<x.y.z>
   ```

3. The **Release** workflow starts. Its first job needs no secrets: it checks that the tag matches `package.json` and is on `main`, builds, runs the full test suite and packs the npm package once.
4. The run then waits on the `release` environment. Open the run, click **Review deployments**, tick `release`, then **Approve and deploy**.
5. After approval, in order:
   - the packed file is published to npm;
   - the GitHub release is created with the package and its checksum attached (or they are attached to a release that already exists);
   - the relay image is built from the tagged commit and pushed as `sportsclaw-relay:v<x.y.z>` and `latest`.

Pushing the image does not roll it out. Deploying to a cluster is a separate step.

To release a tag that already exists, run the workflow by hand from `main` (**Actions → Release → Run workflow**) and give it the tag.

Re-running is safe: a version already on npm is skipped, and an existing GitHub release only gets its files replaced. If only the image build fails, re-run that job; it does not ask for approval again.

## One-time setup

These are repository and npm settings. Until they exist, the publish job cannot run.

1. **Environment.** Settings → Environments → New environment → `release`.
   - Required reviewers: the one person who approves releases.
   - Deployment branches and tags: selected tags only, pattern `v*`. On a public repository this keeps a branch from reaching the publish job.
2. **npm trusted publishing.** On npmjs.com, open the `sportsclaw-engine-core` package → Settings → Trusted publisher → GitHub Actions:
   - Organization or user: `machina-sports`
   - Repository: `sportsclaw`
   - Workflow filename: `release.yml`
   - Environment: `release`

   The workflow then publishes with a short-lived identity from GitHub. No npm token is stored in the repository.
3. **Tag protection.** Settings → Rules → Rulesets → New tag ruleset, target `v*`, restrict creations, updates and deletions to the release approver.
4. **Image registry.** The image job uses the existing `DOCKER_USERNAME`, `DOCKER_PASSWORD` and `REGISTRY_URL` secrets.

## Other workflows

- `build-relay.yml` still builds a relay image from a `relay-v*` tag, for an image-only rebuild between releases.
- `build-site.yml` deploys the site on a version tag. It is independent of this workflow.
