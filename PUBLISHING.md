# Publishing Repo Map

How to make `npx repo-map` work for other people. This is a one-time setup, then one command per release.

**Until step 4 is done, the `npx repo-map` commands in the README do not work for anyone.** The name is not
yours on npm yet, so do not send the README to people before then (see "Sharing before it is on npm" at the end
for a way that works straight away).

## 1. Choose the name

The name in `package.json` is what people type after `npx`. It is currently `repo-map`.

npm refuses names that are too close to an existing package, and `repomap` (no hyphen) already exists, so
`repo-map` may be refused when you publish. If it is, the two simplest fixes are:

- a different name (free at the time of writing: `repo-shores`, `twoshores`, `git-shores`), or
- a name under your npm username, such as `@yourname/repo-map`, which is always available.
  People then type `npx @yourname/repo-map`.

Changing the name means changing `"name"` in `package.json`. Everything else reads it from there, except the
README, where the commands are written out and need a find-and-replace.

## 2. Create an npm account (once)

Sign up at https://www.npmjs.com/signup, then in a terminal:

```
npm login
```

## 3. Check what would be published

```
node --test
npm pack --dry-run
```

The second command lists the files that go into the package. It should be `bin`, `lib`, `public`, `README.md`,
`LICENSE` and `package.json`, and nothing else.

## 4. Publish

```
npm publish --access public
```

If npm says the name is too similar to another package, go back to step 1.

## 5. Turn on the update notice (after the first publish)

In `package.json`, change `"repoMap": { "updateCheck": false }` to `true`, raise the version, and publish again.
From then on, a running Repo Map asks npm once a day whether a newer version exists and tells the person how to
update. Leave it off until the name is yours on npm: with it on, Repo Map would trust whoever owns that name.

## Releasing a new version later

```
npm version patch        # or minor / major: raises the number in package.json and makes a Git tag
npm publish
git push --follow-tags
```

## Sharing before it is on npm

People can run it straight from the GitHub repo, as long as the repo is public and they have Git installed:

```
npx github:OWNER/REPO
```
