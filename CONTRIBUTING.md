# Contributing

Bug reports, feature ideas and pull requests are welcome, including ones written with coding agents.

**Never include real lead data, keys or secrets** in issues, logs, code or tests. Use made-up names and numbers.
**Security problems** do not go in issues: see [SECURITY.md](SECURITY.md).

## Report a bug

[Open a bug report](https://github.com/crypticsoft/lead-platform/issues/new?template=bug_report.md). The most useful
reports have:

- what you did: the command or request, and the smallest config that shows the problem;
- what you expected, and what happened instead;
- your Node version, and whether you use PGlite or Postgres.

It helps to say whether `pnpm smoke` passes on your machine.

## Suggest a feature

[Open a feature request](https://github.com/crypticsoft/lead-platform/issues/new?template=feature_request.md). Start
with the job you are trying to do and what you do today, then the change you have in mind.

A connection to a particular service (CRM, ad platform, SMS carrier) is usually a plugin, not an engine change: see
[examples/plugins](examples/plugins/). Please open an issue before starting anything large.

## Send a pull request

`main` takes changes only through pull requests.

1. Fork, and set up as in the [README](README.md).
2. Create a branch. Keep each pull request to one change.
3. Add or update a test, and the docs if behavior changes for a user.
4. Run `pnpm verify` and `pnpm smoke`. Both must pass; CI runs them again.
5. Open the pull request and say what changes for a user. A maintainer reviews and merges it.

The code conventions are in [AGENTS.md](AGENTS.md).

## Dependencies

Updates come from Dependabot and are reviewed weekly: see [docs/dependency-review.md](docs/dependency-review.md).

## License of contributions

The project is [Apache-2.0](LICENSE). What you submit is licensed under the same terms (section 5 of the license).
There is no contributor agreement to sign. Only submit work you have the right to share.
