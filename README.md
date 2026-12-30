# CloudNope

**Ads? Nope.** An ad blocker for all your devices that runs in your own Cloudflare account, for free. Your history never leaves it.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kidGodzilla/cloudnope)

![The CloudNope dashboard with sample data](docs/dashboard.png)

## Install

1. **[Create your token](https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=%5B%7B%22key%22%3A%22teams%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&name=CloudNope).** The permissions are filled in. Copy the token.
2. **Click Deploy to Cloudflare** above. Paste the token and your email.
3. **Open your dashboard.** When the build finishes, its link is at the end of the log. It locks itself to your email, loads a blocklist and helps you set up your first device.

Setting up another device later? Open `/setup` at your address on that device.

You need a GitHub or GitLab account, because the button puts your own copy there. If you've never used Cloudflare Zero Trust, Cloudflare also asks you to pick its Free plan and add a payment method. The plan costs nothing.

**"Your GitHub authorization has expired"?** On GitHub, [revoke](https://github.com/settings/apps/authorizations) and then [uninstall](https://github.com/settings/installations) Cloudflare Workers and Pages. Reopen the Deploy page, choose **New GitHub connection** and allow **All repositories**. Builds for your other Cloudflare projects stop until you reconnect.

**No GitHub account, or the button still won't connect?** Install from a terminal instead. You need Node.js 22 or later.

```sh
git clone https://github.com/kidGodzilla/cloudnope && cd cloudnope && npm install && npm run setup
```

**Prefer to have your agent guide you?** Point it at [the guide for agents](site/public/agents.md).

## What you get

- Blocking on iPhone, iPad, Mac, Android, Windows browsers, or your whole home through the router
- Extra blocklists for social media, gambling and more, in Settings
- Known phishing, malware and scam sites blocked too, from Cloudflare's own list. Turn it off in Settings
- What everyone's devices looked up, and what got a nope
- One-tap allow or block, for everyone or one person
- Pause for a few minutes. It wakes up by itself
- 30 days of history, and blocklists that update daily

## Good to know

- **Cloudflare's Free plan has room for 3 names.** Use them for people, or one for your whole home. Each covers any number of devices. History shows the person, not which device, because Cloudflare's logs don't say.
- **Tailscale on a Mac needs one extra command.** Setup gives it to you, and your Tailscale names keep working.
- **It blocks whole domains.** Ads served from the same place as the content, like YouTube's, still get through.
- **History runs a few minutes behind.** Cloudflare may sample very busy accounts.
- **Whole home on a router:** use encrypted DNS or the IPv6 address if your router takes them. With plain IPv4 DNS, blocking stops when your provider changes your address, until you update it at home. The dashboard notices and walks you through it.
- **Your existing Gateway setup is safe.** CloudNope's rules only apply to people you add here.
- **Sign-in is handled by Cloudflare Access.** Nothing is served without it.

## Update or remove

**Update:** the dashboard tells you when there's a new version. Tap Update and commit the updater it offers to your GitHub copy. From then on, updating is one button. Your settings stay. Blocklists update by themselves. Installed from a terminal? Run `git pull && npm install && npm run setup`.

**Reinstall:** just install again. CloudNope finds everyone you'd set up and offers to take them over.

**Remove:** turn CloudNope off on each device, then choose Settings, Remove everything. After that, delete the Worker.

**Locked out?** In Cloudflare, delete the CloudNope app under Access and set a different `OWNER_EMAIL` on the Worker. Then open your address to lock it again. Only someone with access to your Cloudflare account can do that.

## Develop

```sh
npm install
npm run demo   # the whole app with a pretend Cloudflare
npm test
```

Blocklists: [OISD](https://oisd.nl), [HaGeZi](https://github.com/hagezi/dns-blocklists) and [StevenBlack](https://github.com/StevenBlack/hosts). [Suggest another](CONTRIBUTING.md). Not affiliated with Cloudflare.
