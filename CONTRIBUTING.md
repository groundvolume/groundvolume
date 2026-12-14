# Contributing

Thanks for wanting to help. Contributions are welcome.

## Sign your commits (Developer Certificate of Origin)

Every commit must carry a sign-off line certifying the [Developer Certificate of Origin](DCO) (version 1.1, the same one used by the Linux kernel):

```
Signed-off-by: Your Name <you@example.com>
```

Add it automatically with `git commit -s`. By signing off you certify that you wrote the contribution or otherwise have the right to submit it under the project's licence. There is no contributor licence agreement, and you keep the copyright in your contribution.

Use a name and an email address you are happy to have recorded permanently: the sign-off becomes part of the public history.

## Licences

See [LICENSING.md](LICENSING.md) for which licence covers which part. Your contribution is licensed under the licence of the part of the repository it changes.

## Ground rules

These are not style preferences; they protect users and the data sources the project talks to.

1. **Own data only, with consent.** A connector reads only what the connecting user owns or administers, with recorded consent, read-only by default. Pull requests that read data the user does not own, collect anything in the background, or bypass a platform's terms or access controls will be declined.
2. **Be polite to public endpoints.** Respect robots.txt, rate limits and blocks; identify the requester; do not add evasion or CAPTCHA-solving.
3. **Honest data labels.** Anything estimated or modelled must say so. Never report "no data" when a request failed, and never present a hint as a measurement.
4. **Isolation is a feature.** One app must never see another app's data. New data paths need tests that prove this, and a deliberately broken version of the check should make a test fail.
5. **Licence hygiene.** Do not add dependencies under AGPL, GPL, non-commercial or source-available licences to the core without discussing it first.
6. **No secrets in the repository.** Credentials come from the environment. `.env` is ignored.

## Development

```bash
npm install
git config core.hooksPath .githooks   # blocks commits containing secrets (needs gitleaks or Docker)
npm run typecheck
npm test          # about two minutes; each database test starts an embedded Postgres
```

Please include tests with changes.

## Reporting security problems

See [SECURITY.md](SECURITY.md). Please do not open public issues for vulnerabilities.
