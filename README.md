# Repo Map

A live dashboard of every Git repo on your computer, next to its copy on GitHub.

If some of your work is made on your computer and pushed up, and some is made in the cloud (cloud agents,
automated updates, edits on github.com) and has to be pulled down, the two sides drift apart and it gets hard
to say what is where. Repo Map puts **this computer on the left**, **GitHub on the right**, and shows what is
waiting to cross: commits to push, commits to pull, files not committed yet, open pull requests, and branches
that exist on only one side. It stays current by itself.

It works on Windows, macOS and Linux.

## Start it

You need [Node.js](https://nodejs.org) 20 or newer and [Git](https://git-scm.com/downloads). Then, in a terminal
(on Windows: PowerShell or Command Prompt):

```
npx repo-map@latest
```

Your browser opens at `http://localhost:4517`. Leave the terminal window open while you use it; `Ctrl+C` stops it.

The first time, it looks through your home folder for repos. If you keep repos somewhere else, such as another
drive, press **Settings** and add that folder.

## Start it by itself at login

```
npx repo-map@latest install
```

This keeps its own copy of the program and starts it quietly every time you log in, so the dashboard is always
at `http://localhost:4517`. Bookmark it. Run the same command again to update to the newest version.

To remove it completely:

```
npx repo-map uninstall
```

## What it does, and what it does not

- **It only looks.** To compare the two sides it runs `git fetch`, which downloads GitHub's latest commits into
  each repo's hidden `.git` folder. Your files and branches are not touched.
- **It never pushes** and never changes anything on GitHub.
- **The Pull button is off until you turn it on** in Settings. When on, a Pull button appears wherever your
  computer is behind GitHub. It only ever moves a branch forward (a "fast-forward"). It never merges or rebases,
  and if files you have not committed would clash with the incoming commits, Git stops and nothing changes.
- **Nothing leaves your computer except questions to GitHub.** There is no account, no analytics, and no server
  of ours. The page is served from your own computer and only your own computer can open it.

## Signing in to GitHub

Repo Map has no sign-in of its own. It reuses one this computer already has, looking in this order:

1. a token you saved in Repo Map's Settings
2. a `GH_TOKEN` or `GITHUB_TOKEN` environment variable
3. the [GitHub command-line tool](https://cli.github.com) (`gh`), if you use it
4. the GitHub sign-in that Git itself has saved (Git Credential Manager on Windows, the Keychain on macOS)

Whichever it finds is held in memory, sent only to `api.github.com`, and never written to the log.

If it finds none (common if you only use GitHub Desktop, or connect to GitHub with SSH keys), it still shows
every folder and what is waiting to be pushed or pulled. To add pull requests and repos that are only on GitHub,
open **Settings → GitHub** and follow the steps there to paste in a read-only token.

## Commands

| Command | What it does |
|---|---|
| `npx repo-map` | Start it and open the dashboard |
| `npx repo-map install` | Keep a copy and start it at every login |
| `npx repo-map uninstall` | Stop it and remove everything `install` added |
| `npx repo-map open` | Open the dashboard, starting it in the background if needed |
| `npx repo-map stop` | Stop it for now |
| `npx repo-map status` | Show what it found on this computer (useful when asking for help) |

Options: `--port <number>` to use a port other than 4517, `--root <folder>` to look in a specific folder
(repeat it for more than one), `--no-open` to leave the browser alone.

## Where it keeps things

| | Windows | macOS | Linux |
|---|---|---|---|
| Settings, and the copy made by `install` | `%LOCALAPPDATA%\RepoMap` | `~/Library/Application Support/RepoMap` | `~/.local/share/repo-map` |
| What starts it at login | `Repo Map.cmd` in your Startup folder | `~/Library/LaunchAgents/local.repo-map.plist` | `~/.config/autostart/repo-map.desktop` |
| Log | `%LOCALAPPDATA%\RepoMap\repo-map.log` | `~/Library/Logs/RepoMap.log` | `~/.local/share/repo-map/repo-map.log` |

`uninstall` deletes exactly these and nothing else.

## If something is not right

- **"Repo Map needs Git and could not find it."** Install Git (the page tells you how for your system). The page
  comes alive by itself within a minute; nothing needs restarting.
- **A repo is missing.** It may be outside the folders Repo Map looks in. Add its folder in Settings. Folders
  whose names start with a dot, and system folders, are skipped.
- **"couldn't check GitHub" on one repo.** Git could not fetch that repo in the background, usually because it
  needs a password or passphrase that only a terminal can ask for. Run `git fetch` in that folder once to see
  what Git says.
- **Port 4517 is taken.** Use another: `npx repo-map --port 4600`.
- **On a Mac, a notice says "node" was added as a background item.** That is Repo Map, after `install`.
- **On Windows, a window flashes for a moment at login.** That is the Startup entry starting Repo Map. It closes
  itself straight away.
- **Asking for help?** Send the output of `npx repo-map status`. It contains no passwords or tokens.

One thing to know: Repo Map answers only to the computer it runs on, but other accounts signed in to the *same*
computer at the same time could open the page too. It is meant for a computer that is yours.

Only github.com is supported for the right-hand side (not GitHub Enterprise, GitLab or Bitbucket).

## Developing

There are no dependencies and no build step.

```
node bin/repo-map.js        # run from a checkout
node --test                 # run the tests
```

The tests build throwaway repos in a temporary folder and never touch real ones. They run on Windows, macOS
and Linux on every push (see `.github/workflows/test.yml`).

- `bin/repo-map.js` the commands
- `lib/server.js` reading repos, comparing them with GitHub, and serving the page
- `lib/platform.js` everything that differs between Windows, macOS and Linux
- `lib/github.js` finding a GitHub sign-in and asking GitHub questions
- `lib/autostart.js` starting at login
- `public/index.html` the page

## License

MIT
