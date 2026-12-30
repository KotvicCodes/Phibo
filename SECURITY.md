# Security Policy

Phibo handles health data, so please report security and privacy problems privately.

## Reporting a problem

Use [GitHub's private report form](https://github.com/KotvicCodes/Phibo/security/advisories/new). Only you and the maintainer can see the report until it is published. Please do not put the details in a public issue, pull request, or discussion.

If the form is unavailable, open an [issue](https://github.com/KotvicCodes/Phibo/issues) that says only that you found a security problem, **without any details**, and a private channel will be arranged.

**Never include real health data, an Oura export, or Oura credentials**, even in a private report. Reproduce the problem with the [synthetic dataset](docs/demo/README.md) and check that screenshots and logs show nothing personal.

A useful report includes the Phibo version, your browser, the steps to reproduce, and what an attacker could gain.

This is a one-person project, so replies can take some time. Please allow time for a fix before sharing the details publicly.

## Supported versions

Only the latest version on the `main` branch is supported. Fixes are not backported.

## Scope

In scope, for example:

- Health data, tags, dates, or Oura credentials (your application's client ID and secret, and the sign-in tokens) leaving your device, other than those credentials and the requested date range being sent to Oura for the optional sync
- Personal data or Oura credentials appearing in error messages or logs
- A crafted import file that runs code or reads data it should not
- A web page or another extension reading Phibo's data

Problems in Oura's own app, website, or API should go to Oura. Ordinary bugs are welcome as normal issues.
