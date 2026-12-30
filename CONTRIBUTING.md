# Contributing

## Propose a blocklist

Add one entry to [`blocklists.json`](blocklists.json) and open a pull request. [Edit it on GitHub](https://github.com/kidGodzilla/cloudnope/edit/main/blocklists.json).

```json
{
  "id": "gambling",
  "title": "Gambling",
  "about": "Betting sites, casinos and poker.",
  "url": "https://example.com/gambling.txt",
  "home": "https://example.com",
  "licence": "MIT",
  "format": "hosts"
}
```

- **id**: lowercase letters, numbers and dashes. It never changes.
- **title** and **about**: what people see. Plain words. Say so if it blocks something people may miss.
- **url**: the list itself. https, up to 5 MB.
- **home**: the project's page.
- **licence**: must allow redistribution. If it has to travel with the list, add its text to `scripts/licences`.
- **format**: `domains` (one per line), `hosts` (`0.0.0.0 example.com`) or `adblock` (`||example.com^`).

A good list has one clear purpose, is looked after, and is small. Cloudflare's Free plan leaves room for about 12,000 domains next to the base list, for all extras together.

A check runs on your pull request and says what's wrong. To run it yourself, with Node.js 22 and nothing to install:

```sh
node scripts/build-lists.mjs --check
```

## What happens to it

Lists update daily. Domains the base list already blocks are left out, and so are whole TLDs, shared suffixes like `github.io`, and what people need to sign in and update. If a source breaks, or its size suddenly changes a lot, people keep the last good version until someone looks.

If a big change is right, run the **Publish blocklists** workflow by hand with the list's id under `accept`.

## Code

`npm install`, then `npm run demo` to try it and `npm test` to check it.
