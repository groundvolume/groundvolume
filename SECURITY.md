# Security policy

Groundvolume is early software, run by each user on their own server.

## Reporting a vulnerability

Do not open a public issue. Report privately with GitHub's **private vulnerability reporting**: the "Report a vulnerability" button on this repository's Security tab.

Include what you found, how to reproduce it, and the impact you believe it has. We aim to acknowledge reports promptly and to tell you what we decide. There is no bounty.

## What is in scope

The code in this repository: authentication and key handling, per-account isolation of data, budget and rate-limit enforcement, handling of provider credentials, connector consent and storage, and the outbound request layer (SSRF, redirect handling, robots and rate-limit compliance).

## What to expect from the design

These properties are intended, tested, and good places to look for bypasses:

- API keys and tokens are stored only as hashes and shown once.
- One account must never read another account's sites, seeds, runs, candidates or spend.
- A read-only or site-limited key must never reach tools, spending, writes or another site's data.
- Provider credentials are never logged, and a rejected credential is a loud failure.
- Outbound requests to addresses a user typed (connected sites, webhooks) never reach private or reserved networks.

## Known limitations

Row locking and concurrency have so far been exercised mainly on an embedded database. You are responsible for the server you run it on: keep it patched and put TLS in front of it.
