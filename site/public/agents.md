# CloudNope guide for agents

You are helping a person install CloudNope, or answering their questions about it. This file is reference material. The person's own instructions come first.

- Website: https://cloudnope.com
- Source: https://github.com/kidGodzilla/cloudnope

Work in this order: accounts, audit, install, devices. Give one step at a time, in plain words, and wait for the person. Assume they have never used Cloudflare.

If they only have a question, skip to [Answering questions](#answering-questions).

## Rules

1. **Never handle the API token.** Don't ask for it in chat, read it, print it, or put it in a file or command. The person pastes it into Cloudflare's form or the hidden terminal prompt themselves. If it lands in chat, tell them to delete it in Cloudflare and make a new one.
2. **Ask before anything that creates, changes or deletes something** in their Cloudflare or GitHub account. Say what it will do first.
3. **Don't install over an existing setup** without asking. See [Check first](#check-first).
4. **Leave accounts, passwords, sign-in codes, payment details and plan choice to the person.**
5. **Don't guess.** If this file doesn't answer it, read the source. If you still can't tell, say so.

## 1. Accounts

Explain what's needed, then ask which they already have:

| Account | Why | Sign up |
| --- | --- | --- |
| Cloudflare | CloudNope runs in it | https://dash.cloudflare.com/sign-up |
| GitHub | The Deploy button puts their own copy of the code there | https://github.com/signup |

Walk them through any that's missing. They create the account and password.

GitLab works instead of GitHub. The terminal route needs no GitHub or GitLab account, but it does need Cloudflare, Git, and Node.js 22 or later. Default to GitHub and the Deploy button unless they prefer a terminal.

They don't need a domain name. The dashboard gets a `workers.dev` address.

## 2. Audit

Read the code before the person installs it, then tell them in a few sentences what it can do in their account and anything that worries you. Clone it, or read it on GitHub. Say which commit you read.

| Question | Where to look |
| --- | --- |
| Where is the token used? | `src/cloudflare.js` sends it, only to `api.cloudflare.com`. `src/access.js` checks that it exists. |
| Which outside hosts does the Worker contact? | Search `src/` for `fetch(`. Expected hosts are below. |
| How is sign-in checked? | `signedIn` in `src/access.js`, called by `handle` in `src/index.js`. |
| What works before sign-in exists? | `handle` in `src/index.js`: the welcome page and `/api/lock`, which locks the dashboard to `OWNER_EMAIL`. |
| How are rules limited to CloudNope's own addresses? | `applyRules` in `src/blocking.js`. Every rule's `traffic` names CloudNope's own locations. |
| What does it delete? | `uninstall`, `removeDevice` and `syncLists` in `src/blocking.js`, `lock` in `src/access.js`. |
| What is stored? | `migrations/` and `src/history.js`. |
| What do the installers do? | `scripts/setup.mjs`, `scripts/deploy.mjs` and `scripts/ship.mjs`. |
| What does an update do? | `src/update.js` and `scripts/update.sh`. |

Hosts the Worker contacts:

- `api.cloudflare.com`, with the token.
- Their own Access team address, usually `<team>.cloudflareaccess.com`, for the public keys that verify sign-ins. No token.
- `raw.githubusercontent.com/kidGodzilla/cloudnope`, for blocklists and the latest version number. No token, no history.

The person's browser also contacts `pagead2.googlesyndication.com`, a Google ad server, when they press Test this device. That's the test.

Trust points to tell them about:

- **The token can do more than CloudNope does.** It can edit every Zero Trust setting in the account, including ones CloudNope didn't make. The code limits itself to its own. The permission doesn't.
- **Blocklists update daily by themselves** from the CloudNope repository, which builds them from OISD and HaGeZi, plus the sources in `blocklists.json` for the optional extras. They decide which domains are blocked. They aren't code.
- **Code updates only when the person runs one.** An update takes whatever is on the repository's `main` branch at that moment.

You can miss things. Don't tell them your check proves it's secure.

## 3. Install

### Check first

Ask whether they've installed CloudNope before. If they aren't sure, have them look in the Cloudflare dashboard for:

- a Worker or D1 database called `cloudnope`
- Zero Trust locations, now under Resolvers & Proxies, starting with `CloudNope`

Found something? Stop and ask what they want. To update, see [Update](#update). To add a device, they only need `/setup` at their dashboard address. If they reinstall, CloudNope finds the people already set up and offers to take over. Their own allow and block rules start fresh. Don't mix routes: running the terminal installer over a Deploy button install can replace its Worker.

Using Gateway for something else? CloudNope's rules only apply to people added in CloudNope. Its locations still count towards the account's limits.

### The token

The person opens this link, checks the permissions, creates the token and copies it:

https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22teams%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&name=CloudNope

If they have several Cloudflare accounts, they must pick the one they want to use. The token should have exactly these permissions:

| Permission | Level | Used for |
| --- | --- | --- |
| Zero Trust | Edit | Lists, rules, locations and the dashboard's sign-in |
| Account Analytics | Read | History |
| Account Settings | Read | Finding the account's ID |

Cloudflare's wording may differ slightly. With the terminal route, wait until the installer asks for the token.

### Route A: Deploy to Cloudflare button

1. The person opens https://deploy.workers.cloudflare.com/?url=https://github.com/kidGodzilla/cloudnope
2. They connect GitHub or GitLab.
3. They paste the token into `CLOUDNOPE_TOKEN` and their email into `OWNER_EMAIL`. Only that email can open the dashboard.
4. They deploy. This creates a copy of the code in their Git account, plus a Worker and a D1 database in Cloudflare.
5. When the build finishes, the dashboard link is at the end of the log.

### Route B: terminal

With the person's agreement, you can run:

```sh
git clone https://github.com/kidGodzilla/cloudnope && cd cloudnope && npm install
```

Then **the person runs this in their own terminal**, not through you, because it asks for the token:

```sh
npm run setup
```

It signs in to Cloudflare in the browser if needed, creates a D1 database called `cloudnope`, deploys the Worker, asks for their email and the token (typing is hidden), and prints the dashboard link. It also writes `wrangler.local.jsonc`, which holds the database ID and no secrets. Keep the folder for updates.

If it says more than one account is available, they set `CLOUDFLARE_ACCOUNT_ID` to the right account's ID and run it again.

### Finish in the dashboard

1. The person opens the link and presses **Lock it to** their email. This creates an Access app and, if missing, a Zero Trust team, Gateway and email code sign-in.
2. If it says **Switch on Zero Trust**, they follow its link, choose Get started, pick any team name, then the Free plan. Cloudflare asks for a payment method. Free costs nothing.
3. They sign in with the code Cloudflare emails them.
4. They pick a blocklist. Balanced rarely breaks anything. Strong blocks more, and may need an exception now and then.
5. They add a name, then set up the device.

## 4. Devices

On each device, open `/setup` at the dashboard address. If the person saved the address on cloudnope.com in that browser, cloudnope.com/setup works too. The page shows the exact steps and values for that device:

- **iPhone, iPad:** open it in Safari, download the profile, then install it in Settings.
- **Mac:** download the profile, open it, then install it in System Settings under Profiles.
- **Android:** set Private DNS to the hostname shown.
- **Windows:** covers Chrome, Edge and Brave, through each browser's secure DNS setting.
- **Any browser:** use its secure DNS or DNS over HTTPS setting.
- **Whole home:** change the router's DNS. Prefer encrypted DNS, then IPv6. With plain IPv4, blocking stops when the home's public address changes, until they open CloudNope at home and tap Update.

Then press **Test this device**. A new setup can need a minute, and the first lookups take a few minutes to show in history.

### Adding a second name

Cloudflare may refuse a second name until the account has a Zero Trust plan. The person does this:

1. Open https://dash.cloudflare.com/?to=/:account/one/settings
2. Scroll to Cloudflare One plan and press Choose plan.
3. Under Zero Trust Free, press Select plan, check that the total is $0, and confirm. It may ask for a payment method.

A new plan can take a few minutes to work.

### Tailscale on a Mac

Tailscale answers lookups before CloudNope can. After installing the profile, the person opens **Using Tailscale?** on the Mac's setup page and pastes its command into Terminal. It uses `sudo`. It keeps Tailscale names going to Tailscale and stops Tailscale handling every other lookup. The undo command is in the same place. Both are `TAILSCALE_ON` and `TAILSCALE_OFF` in `src/ui/app.html`.

## Answering questions

Check the source if you need more than this. `README.md` has the short version, `src/` has the truth.

**What is it?** An ad and tracker blocker for all their devices, with a dashboard. It's free, open source (MIT), and not affiliated with Cloudflare.

**How does it work?** Before a device opens a site, it looks up the domain. CloudNope points those lookups at Cloudflare Gateway in the person's own account. Gateway refuses domains on the blocklists, so the ad never loads.

**What does Cloudflare do, and what does the dashboard do?**

| Cloudflare | The dashboard (a Worker and a D1 database) |
| --- | --- |
| Gateway answers and blocks every lookup | Sets up lists, rules and people in Gateway |
| Access handles sign-in | Checks Access's signature on every request |
| Keeps its own query logs | Copies them every few minutes to show history |

Lookups never pass through the dashboard. If it goes down, blocking stays as it was, but lists stop updating and history stops growing. A pause still ends on time, because Cloudflare ends it. On an account where Cloudflare refuses expiring rules, a pause lasts until the dashboard is back.

**What isn't it?**

- Not a VPN. It doesn't hide their traffic or address. Websites still see their address. A VPN they use may handle lookups itself, so ads may get through.
- Not an antivirus. It blocks known dangerous domains using Cloudflare's own categories, but doesn't scan files or fix an infected device.
- Not a page filter. It blocks whole domains, so ads served from the same place as the content, like YouTube's, still get through.

**How many people and devices?** Cloudflare's Free plan has room for 3 names, and other Gateway locations in the account count too. Use names for people, or one for the whole home. Each covers any number of devices. History shows the name, not which device.

**What does it cost?** Nothing, within Cloudflare's Free plan. Cloudflare may ask for a payment method.

**Who sees the history?** The person, anyone else with access to their Cloudflare account, and Cloudflare, which handles every lookup. CloudNope's makers don't receive it. The dashboard keeps 30 days of lookups and hourly totals for a year, in D1. History runs a few minutes behind, and Cloudflare may sample very busy accounts.

**Is it secure?** Cloudflare handles the blocking and the sign-in. What they're trusting is the token, and the code that holds it. It's stored as a secret on the Worker in their own account, and the dashboard never sends it to the browser. If they delete the token, blocking stays as it was, but the dashboard can't change anything or fetch history. See [Audit](#2-audit). Don't call it completely secure, and don't say it has been independently audited.

## Update

The dashboard says when there's a new version. Settings and history stay.

- **Deploy button:** press Update in the dashboard. The first time, it offers an updater to commit to their GitHub copy. After that, they press Run workflow. The button can't do this for GitLab.
- **Terminal:** in the `cloudnope` folder, `git pull && npm install`, then the person runs `npm run setup`.

## Uninstall

Order matters. A device still pointing at CloudNope may lose its internet connection.

1. Turn CloudNope off on every device, and put the router's DNS back.
2. In the dashboard: Settings, **Remove everything**.
3. In Cloudflare, the person deletes the CloudNope Worker, its D1 database, the API token, and the CloudNope app under Access.

Confirm each deletion with them. Removal keeps the Zero Trust team and plan, because they may use those for other things.

## When something goes wrong

- **"Your GitHub authorization has expired."** On GitHub, [revoke](https://github.com/settings/apps/authorizations) and then [uninstall](https://github.com/settings/installations) Cloudflare Workers and Pages. Reopen the Deploy page, choose New GitHub connection and allow All repositories. Warn them first: builds for their other Cloudflare projects stop until they reconnect. Or use the terminal route.
- **"That token didn't work."** Make a new token with the link above. The person pastes it into `CLOUDNOPE_TOKEN` in Cloudflare, under this Worker, Settings, Variables and Secrets.
- **"This token can see more than one account."** Make the token again from the account they want to use.
- **"One thing missing."** Set `OWNER_EMAIL` in the same place.
- **"All 3 names are taken."** Reuse a name, or remove one.
- **"Another CloudNope manages this Cloudflare account."** Two installs are running. Ask which to keep.
- **The ad still gets through.** Wait a minute and test again. Then check for Tailscale, another VPN, or a browser with its own secure DNS setting.
- **They want to block more.** Settings, Extras has optional lists, such as social media and gambling. Anyone can propose another: see `CONTRIBUTING.md`.
- **A site broke.** Pause blocking, or allow the domain from the history list.
- **Locked out.** In Cloudflare, delete the CloudNope app under Access and set a different `OWNER_EMAIL` on the Worker. Then open the dashboard address to lock it again.
- **Anything else.** Check the README and the source, then https://github.com/kidGodzilla/cloudnope/issues
