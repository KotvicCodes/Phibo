# Phibo

Phibo is a local-first desktop app, browser extension, and Android tagging app for understanding how your Oura tags relate to sleep, readiness, activity, and recovery. It imports your Oura export, then goes past raw tagged-versus-untagged averages: it fits a regression that holds your other habits, the weekday, the season, and long-term drift constant, corrects for testing many tags at once, and labels every finding with how much the data actually supports it.

It is built for people who track real-life context in Oura: sleeping solo, room temperature, late meals, workouts, travel, stress, alcohol, supplements, routines, experiments, and anything else that might explain why a night felt different. Phibo turns those tagged nights into honest, readable comparisons without sending health data anywhere.

## Install

Phibo runs in Chrome and other Chromium browsers. No build step is needed:

1. Download the `phibo-<version>-chrome.zip` file from the
   [latest release](https://github.com/KotvicCodes/Phibo/releases/latest) and
   unzip it into a folder you will keep. The browser loads Phibo from that folder.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.
4. Click the Phibo icon in the toolbar, then **Open Dashboard**.

To update, replace the files in that same folder and reload Phibo on
`chrome://extensions`. Loading it from a different folder starts with an empty
database, and removing the extension deletes its data.

To build Phibo from source instead, see [Development](#development).

## Try It Without Health Data

Use the [synthetic Oura dataset and short import walkthrough](docs/demo/README.md)
to explore Phibo without an Oura account or API key. The downloadable ZIP contains
six months of entirely invented scores, sleep metrics, and clearly labelled Demo
tags. Import it in a separate browser profile to keep it apart from personal data.

![Phibo Insights with the synthetic Oura dataset](docs/demo/insights.png)

## What It Does

- Imports Oura personal data exports directly on your computer, no account or upload.
- Keeps Oura scores, tags, dates, and any optional API key in local browser storage.
- Says in plain words, on the Summary page, which three things most likely help your sleep, how sure that is, and what it cannot tell. It also works without tags, from your bedtimes, steps, and workouts.
- Tells what really changed in your week, and what was only the usual ups and downs.
- Runs a personal experiment on one change, with the nights drawn by chance and an honest result at the end.
- Highlights rewarding and concerning tags, ranked and confidence-labelled, in the Insights view.
- Estimates each tag's adjusted effect with a ridge regression that holds your other tags, the day of week, annual seasonality, and the long-term trend constant, so a tag is not credited for something a co-occurring habit or the season caused.
- Models next-day carry-over: a tag's effect on the following day is estimated alongside its same-day effect, and the two combine into a steady-state effect for a repeated routine.
- Puts a confidence badge (low, medium, high) on every effect, derived from its standard error or p-value together with how many nights back it.
- Corrects for multiple comparisons with a Benjamini-Hochberg false-discovery-rate step, so the tag that happened to land farthest from zero is not promoted by chance.
- Suggests an Optimal day: the combination of your eligible tags that the model projects to the best score, bounded by your own best observed days.
- Lets you explore tag combinations against detailed Oura metrics, with score comparisons, a timeline, and impact bars.
- Filters untagged days from analysis by default, with a Settings toggle to include them.
- Shows matching nights with full dates so you can inspect the underlying sample.

## How The Analysis Works

Phibo runs two complementary passes over the same data.

**Observed contrasts.** For a tag, it compares the average score on tagged nights against other nights, and tests that difference with a permutation test (reshuffling the tag labels many times to see how often chance alone produces a gap that large). This is simple and assumption-light, and it drives the rewarding/concerning split.

**Adjusted effects (the model).** A ridge regression per score (sleep, readiness, activity) estimates each tag's effect while holding the other tags, weekday, seasonality, and trend constant. Ridge shrinks coefficients backed by little data instead of letting them swing wildly (the penalty acts on each tag's 0/1 scale, so a tag seen on few days is shrunk more than a common one), confidence badges test a nearly unpenalized fit of the same model so shrinkage cannot shift one tag's effect onto a co-occurring tag's badge, the penalty strength is chosen by blocked cross-validation that respects the day-to-day autocorrelation of health data, and the fit reports a full coefficient covariance so the effect of a tag *combination* gets an honest standard error rather than a naive sum. Next-day carry-over enters as a separate lag term.

**Confidence and correction.** Every displayed effect carries a badge. Strength comes from the effect relative to its standard error (or a p-value), and is then gated on sample size: broadly, medium needs at least 5 tagged and 10 comparison nights, high needs at least 10 and 20. Across a metric's fit, the tag family runs through a Benjamini-Hochberg FDR correction before badges are assigned.

**Data gates.** The model only fits with at least 60 modeled days, a tag only earns a column with at least 5 matching nights and 8 to contrast against, and the Optimal view only considers tags with at least 10 tagged and 8 untagged days. Below a gate, Phibo falls back to the observed numbers or says the data is not there yet, rather than showing a confident-looking estimate it cannot support.

The exact thresholds live in `src/lib/analysis/` (`tagEffects.ts`, `regression.ts`, `stats.ts`, `optimal.ts`) and are covered by the test suite.

## Privacy Model

Phibo is designed as a local-first tool. The recommended import flow reads your Oura export files in the extension and stores parsed records locally in IndexedDB.

Your Oura data is not uploaded by Phibo. Health metrics, tags, comments, dates, and tokens stay on your device. If you use the optional Oura API key sync, the key is saved locally in the browser extension storage so the extension can fetch your data from Oura. Error messages are kept privacy-safe: import errors use fixed messages plus counts (files parsed, unreadable files, unrecognized files, rows with invalid dates, notes without a tag, unreadable tag records). File names, paths, headers, parser or exception text, raw values, tag comments, tokens, and dates never appear in error messages, whether shown on screen or saved as the error of a local import history entry. A failed API sync records only the HTTP status as its error. Import history entries still store the date range they covered, locally on this device.

The desktop app goes further: it makes no network requests at all, so it has no API key sync. The page may not connect anywhere, a request filter blocks everything except the app's own files, WebRTC is cut off, and no address resolves for requests the browser engine makes for itself. The link to the Oura Membership Hub opens in your normal browser. The page has no access to files or programs beyond the files you choose to import.

Neither version encrypts its database, so protect it with your computer's disk encryption (FileVault, BitLocker, or LUKS).

## Desktop App

The desktop app has the same views as the extension. To move over:

1. In the extension, close any other Phibo tabs, then export a tag backup from **Settings**.
2. In the desktop app, restore that backup from **Settings** and import your Oura export ZIP, in any order. Your renamed tags and edited notes stay.

The two keep separate databases, and settings such as Optimal overrides do not move. The app has no automatic updates, because it never goes online: install a newer version over the old one and your data stays.

Installers for macOS, Windows, and Debian or Ubuntu are the `phibo-desktop-*` artifacts of the [CI runs on `main`](https://github.com/KotvicCodes/Phibo/actions/workflows/ci.yml?query=branch%3Amain). Install only those. Pull requests produce `untrusted-test-build-*` artifacts, which can contain code nobody has reviewed. The installers are not signed with a paid developer certificate yet, so the first launch takes an extra step:

- **macOS:** try to open Phibo, then choose **Open Anyway** in System Settings, Privacy & Security.
- **Windows:** in the SmartScreen warning, choose **More info**, then **Run anyway**.

Uninstalling keeps your data. To remove it too, use **Settings → Delete local data** first.

## Android App

The phone app replaces tagging in the Oura app: pick tags for a day, add a note, and get an optional daily reminder. It follows the phone between light and dark. It shows no scores. Your computer still needs your Oura export for those.

To bring the tags to your computer:

1. On the phone, open **Send and settings** and choose **Save file**.
2. Copy the file to your computer, by cable, Quick Share, or a cloud drive.
3. On the computer, open **Settings**, find **Tags from your phone**, enter the code the phone shows, and choose the file.

Repeat this whenever you like. Each file holds everything, so no tag arrives twice, and later note edits and removals on the phone follow. What you changed on the computer stays: renamed or deleted tags, and edited notes. A tag you remove on the phone goes from the computer too, unless it is the last one of a day whose note you edited there. Nothing travels back to the phone. If you tag during the day, set **Same-day tagging** in the computer's Settings.

How it protects your tags:

- The app has no internet permission, so Android itself keeps it offline. It is also left out of Android's cloud backups.
- Tags are stored encrypted with a key held in the phone's keystore.
- The file for your computer is encrypted (AES-256-GCM) and opens only with the 16-character code. Send the code separately from the file.

**The phone holds the only copy of tags you have not saved to a file yet.** Uninstalling the app deletes them. Keep the code with your passwords: **Restore from a file** needs it.

The APK, for Android 8 and later, is the `phibo-android` artifact of the [CI runs on `main`](https://github.com/KotvicCodes/Phibo/actions/workflows/ci.yml?query=branch%3Amain). Install only that one: `untrusted-test-build-android` comes from a pull request and can contain code nobody has reviewed. Copy it to the phone and open it; Android asks once to allow installs from that source. Until a release key is set up (see [Development](#development)), each build is signed with a different temporary key, so Android refuses to install a newer build over an older one. Save a file first, then uninstall, install, and restore.

## Supported Oura Imports

The main workflow is:

1. Open [Oura Membership Hub](https://membership.ouraring.com).
2. Request and download your personal data export.
3. Import the export ZIP into Phibo.

Phibo supports the export ZIP or selected CSV/JSON files. The imported export files are:

- `dailyactivity.csv`
- `dailyreadiness.csv`
- `dailysleep.csv`
- `dailyspo2.csv`
- `dailystress.csv`
- `dailyresilience.csv`
- `dailycardiovascularage.csv` and `dailysmoothedcardiovascularage.csv`
- `sleepmodel.csv`
- `workout.csv`
- `vo2max.csv`
- `enhancedtag.csv`

Tags come from `enhancedtag.csv`; the other files contribute daily metrics. You can import exports in any order: values from an older export only fill gaps. Oura exports can mix delimiters, and Phibo detects the delimiter per file.

Other export files (raw heart rate and temperature time series, intraday stress, device data, location, recommendations, and files that are empty in current exports) are intentionally not imported and are listed in `knownIgnoredOuraFilePrefixes` in `src/lib/oura/import.ts`. To start importing one of them later (for example `restmodeperiod.csv` or `session.csv`), it must also be removed from that ignore list, or it will keep being skipped silently.

## Main Views

**Summary** is the first page. It lists up to three things that most likely help your sleep score, each with its size, its likely range, how often findings like it held up in tests with made-up data, and what it cannot tell. Below are the things that seem to make little difference and those Phibo cannot judge yet. It uses your tags and four things Oura records by itself: an early bedtime, a steady bedtime, many steps, and a workout. **I cannot change this** takes something off the list, such as an illness.

**Your week** compares the newest 7 nights with the 12 weeks before them and says what was clearly different, what maybe was, and what was just your usual ups and downs. **Earlier** goes back week by week.

An **experiment** on the same page tests one change, for example no caffeine after 14:00. Phibo draws by chance on which nights you make the change and on which you do as usual, tells you what tonight is, and shows the result only after the last night. Both kinds of nights come from the same weeks, so a season, a trend, or one good week does not look like an effect, as it can when you compare before and after. Experiments stay on your device and are part of the tag backup.

**Insights** shows high-level score cards and ranks rewarding tags, concerning tags, and new or neglected tags. The detail panel for a selected tag compares its tagged nights against nights without it for sleep, readiness, and activity, and shows the adjusted same-day effect, the next-day carry-over, and the combined steady-state effect, each with its confidence badge.

**Explore** lets you select one or more tags and inspect matching nights. It includes score comparisons, an adjusted-score prediction for the selected combination (with a confidence badge on the combination itself), a timeline plot, impact bars for detailed metrics, and the matching-night table.

**Optimal** projects the best achievable day for a chosen target (sleep, readiness, activity, night, or total) from your eligible tags, letting you force-include or exclude tags and never estimating past your own best observed days.

**Tags** lists your tags with per-tag day counts and lets you manage them. Each tag keeps its own note, a tag that lasts several days counts on all of them, and a renamed tag keeps its new name in later imports.

**Settings** controls the analysis sample. By default, Phibo excludes days with no tags, because an untagged day can mean either "nothing happened" or "the user forgot to tag it."

## Development

Use Node.js 26 LTS for development, tests, and builds. The project supports
the 26.x line, selected by `.nvmrc` and the `package.json` engine requirement.
If you use nvm, select it before installing dependencies:

```sh
nvm install
nvm use
```

Install dependencies:

```sh
npm ci
```

Start the extension dev build:

```sh
npm run dev
```

The unpacked Chrome extension output is generated under:

```text
build/chrome-mv3-dev
```

Load that folder in Chrome or another Chromium browser as an unpacked extension. The build is repeated on every code change; reload the unpacked extension in the browser to see it.

`scripts/build-extension.mjs` builds the extension with [Vite](https://vite.dev) and writes the Chrome manifest from `package.json`, where the `manifest` field holds the permissions. Keep the output folder where it is once you use the extension: Chrome ties the local database to that path.

Create a production build:

```sh
npm run build
```

Create an extension archive from the production build:

```sh
npm run package
```

Run the desktop app from source. It keeps its data in a separate `Phibo Development` folder, away from an installed copy:

```sh
npm run desktop
```

Build installers for the current system into `build/desktop-dist`:

```sh
npm run package:desktop
```

Build the Android app, which needs JDK 21 and an Android SDK named by `ANDROID_HOME`:

```sh
npm run package:android
```

The APKs land in `android/app/build/outputs/apk`. To sign with your own key, which updates need, set `PHIBO_ANDROID_KEYSTORE` to a keystore file, plus `PHIBO_ANDROID_KEYSTORE_PASSWORD` and `PHIBO_ANDROID_KEY_ALIAS`. Never commit the keystore, and keep a backup: without it, installed apps can no longer be updated.

## Verification

Before shipping code changes, run:

```sh
npm run typecheck
npm run audit:css
npm run build
```

`npm run audit:css` flags unused classes in `shared.css`, and any class in a component stylesheet that neither starts with its component's prefix nor comes from `shared.css`.

Run the test suite (the analysis math is heavily covered):

```sh
npm test
```

Test the built desktop app end to end. Each test uses a temporary empty profile, never your data:

```sh
npm run build:desktop
npm run test:desktop
```

Without a display, prefix the last command with `xvfb-run -a`. In a container that forbids Chromium's sandbox, also set `PHIBO_E2E_NO_SANDBOX=1`. To test a packaged app, set `PHIBO_PACKAGED_APP` to its executable.

Test the built APKs on a running emulator with root access (an image without
Google Play). They erase Phibo's data on it, and refuse to run on a real phone:

```sh
npm run test:android
```

GitHub Actions runs the entire test suite on Node.js 26 for every
pull request and push to `main`, and can also be started manually. A separate
Node.js 26 job runs the type check, CSS audit, production build, version
consistency check, and extension packaging. Its verified Chrome extension ZIP
is available as the `phibo-chrome-mv3` workflow artifact for seven days.
Desktop jobs on Linux, macOS, and Windows package the app, run the end-to-end
tests against it, and keep the installers for seven days.
Android jobs build the APK, check its permissions, and test it on Android 12
and 16 emulators.
All jobs select Node.js from `.nvmrc` to match local development.
Tests use synthetic fixtures, mocked API responses, and isolated IndexedDB;
CI does not need an Oura account, API key, or personal health data.

The loaded-extension scenarios in [TESTING.md](TESTING.md), including browser
download dialogs and extension reloads, still need manual verification.

For changes that need extension reload testing, also run `npm run dev` until it prints `built in`, then stop it with Ctrl+C.

## Project Structure

```text
src/ui/                              In-house view layer: h(), keyed DOM patching, component pattern
src/dashboard/dashboardPage.ts       Dashboard shell (nav, data loading, import, sync)
src/dashboard/*View.ts               Per-view components (Summary, Insights, Explore, ...)
src/dashboard/charts/                Explore timeline and scatter charts (SVG)
src/lib/analysis/                    Observed contrasts, ridge model, confidence, Optimal
src/lib/oura/                        Oura import, sync, and normalization
src/lib/db/                          IndexedDB layer, database schema, and types
src/desktop/                         Desktop app: Electron main process, security rules, page entry
src/mobile/                          Phone app page: tagging, notes, files for the computer
android/                             Phone app shell: storage, reminder, system dialogs (plain Java)
e2e/                                 End-to-end tests of the desktop and Android apps
src/popup/                           Extension popup page and entry point
src/tabs/                            Dashboard tab page and entry point
assets/                              Extension icons and mark
scripts/                             Extension build and packaging, checks, demo data
```

## Notes For Contributors

- Treat Oura data as sensitive. Do not log raw metric values, tag comments, tokens, or personal dates casually.
- Prefer the file-import flow over API-key sync.
- Keep the dashboard dense, practical, and analysis-first.
- The UI is plain TypeScript, DOM, and CSS with no framework. Each component is a function returning `{ update(props), render(), destroy() }`; `render()` describes the DOM with `h()` from `src/ui/dom.ts`, and every listener, observer, and timer a component adds is released in `destroy()`. Text reaches the DOM only as text nodes, so never use `innerHTML` or similar with any value.
- Each component's styles live in a `.css` file next to it. Every class in that file either starts with the prefix named in its header comment or comes from `src/dashboard/shared.css`, and every rule includes at least one prefixed class, so no rule styles another component. State modifiers are prefixed too (for example `.tags-chip.tags-crossed`).
- The analysis is the differentiating feature: when you change the math, add or update tests in `src/lib/analysis/` and confirm they fail against the old behavior first.
- Keep the desktop app offline and free of a page-to-system bridge (no preload script, no IPC). `src/desktop/policy.ts` holds the rules.
- Keep the Android app free of the INTERNET permission and of third-party libraries. `src/mobile/bridge.ts` lists everything its page may ask of the phone.
- For user-visible extension changes, bump the version in both `package.json` and `package-lock.json`.
```
