# Manual test checklist

Run the automated suite with `npm test` on Node.js 26 before this checklist.
See [Verification](README.md#verification) for the remaining automated checks.

Scenarios to verify by hand in the loaded extension (`build/chrome-mv3-dev`).
Check items off as they pass.

Scope rule: only list behavior that cannot be spotted by looking at the page
after an update. Invisible backend guarantees, persistence across reloads and
re-imports, cross-view side effects, and error paths belong here; layout,
colors, and anything a normal click immediately shows do not.

Highest value first: the backup round-trip and delete-local-data tests
guard against silent data loss. Run those before the rest.

## Tag backup
- [ ] Export tags from Settings and confirm the downloaded
      `phibo-tags-YYYY-MM-DD.json` contains your entries and deletions.
- [ ] Export, delete all local data in Settings, restore the file, and confirm
      the counts message and that a previously deleted tag stays deleted.
      Restored deletions do not show crossed-out chips; those only mark
      deletions made during the current session.
- [ ] Restore the same backup a second time and confirm it reports 0 restored
      and changes nothing.
- [ ] With every tag entry deleted so only deletion tombstones remain,
      confirm the export button still works and the file round-trips.
- [ ] Start an experiment on the Summary page, download a backup, delete local
      data, restore the backup, and confirm the experiment is back
- [ ] Try restoring a non-backup JSON file and confirm the error message is
      generic (no tag names or dates in it).

## Tag rename side effects
- [ ] Rename a tag that has an Optimal include or exclude override and
      confirm the override follows the new name on the Optimal view.
- [ ] Rename a tag that is selected in the daily log filter and confirm the
      stale filter selection is dropped.
- [ ] Delete a tag (so its crossed chip shows), rename that tag in Settings,
      and confirm the crossed chip carries the new name and the old name
      stays out of the picker and filter lists.
- [ ] Do a case-only rename (for example "sick" to "Sick") and confirm the
      new casing is kept verbatim, while typing another tag's name in any
      casing ("SICK" when "Sick" exists) changes nothing until you click
      **Merge**.

## Add tags popup rules
- [ ] Type an existing tag with different casing (for example "Sick") and
      confirm it adopts the existing label instead of creating a duplicate.
- [ ] Delete the only instance of an imported Oura tag anywhere, reopen the
      popup, and confirm the label is still listed and can be re-added;
      delete the only instance of a user-created tag and confirm its label
      is gone from the list.

## Re-import keeps local edits
- [ ] Rename an imported tag and edit its day note, re-import the same
      export, and confirm both the new label and the edited note stay.

## Day note
- [ ] Type a day note and confirm it survives a reload.
- [ ] On a day whose tags have different notes, edit one of them, reload, and
      confirm the other notes are unchanged.
- [ ] Write a day note, then add another tag to that day and confirm the new
      tag's entry carries the note too (export a tag backup and check the
      new entry's comment field matches the day's other entries).

## Failures and long sessions
- [ ] Open the import dialog, press Escape, and confirm it closes, the focus
      returns to **Import data**, and a tag search behind it is unchanged.
- [ ] Leave Tags open past midnight and confirm the new day is listed and
      selected, unless you picked another day.
- [ ] Block site storage for the dashboard, reload, and confirm it says the
      saved data could not be read and offers **Retry**, not an empty page.

## View-switch persistence
- [ ] On Explore, select a calendar day and expand an impact group; switch
      to another view and back and confirm the selected day and expanded
      groups are still there.
- [ ] On Insights, click an insight, switch views, and confirm the same
      insight is still selected on return.
- [ ] Trigger a Settings message (for example export a backup), switch views,
      and confirm stale messages do not linger incorrectly on return.

## Delete local data scope
- [ ] Set an Optimal include or exclude override, select Explore tags, and
      set a daily log filter; delete local data in Settings and confirm all
      of those are gone too, then re-import and confirm none of them
      silently re-apply.
- [ ] Confirm a saved Oura API key still survives the wipe.

## Duplicate tag cleanup
- [ ] Choose the backup path with the browser set to ask where to save
      files, cancel the Save As prompt, and confirm the message only says a
      download started and that Undo still restores every removed entry.
- [ ] Make a user-created tag a duplicate of an Oura tag on the same day,
      run the cleanup, reload, and confirm Undo restores the user-created
      entry with its note.
- [ ] After a removal, the Undo button restores the removed duplicates even
      though the same tag is still active on those days.
- [ ] After a removal, reload the dashboard and confirm the Undo button is
      still offered in Settings and still restores the removed duplicates.

## Tag filter
- [ ] The daily log filter offers every known label, including an Oura tag
      whose entries were all deleted; selecting it filters the days it was
      deleted from during this session, and after a reload those days no
      longer match (the crossed chips are gone).

## Analysis confidence and adjusted effects
- [ ] Note a few confidence labels and adjusted effect values on Insights,
      reload the extension, and confirm they are identical with unchanged
      data (the shuffle test and model are seeded and deterministic; the
      math itself is covered by the vitest suite, this checks the real
      extension wiring). The same reload check applies to Explore's impact
      row badges and adjusted score rows for a fixed tag selection, and to
      Optimal's estimates, tag order, and row badges for a fixed target.
- [ ] Toggle "exclude untagged days" in Settings, then reopen Insights: a
      tag's observed delta changes but its adjusted effect does not, since
      the model always fits on your full history regardless of the setting.
      The same holds for Explore's adjusted score rows.
- [ ] Re-import your data or rename a tag, then reopen Insights and confirm
      the adjusted effects reflect the change rather than the pre-change
      values. The model cache is keyed on the loaded data, so it must refit
      instead of serving stale numbers.
- [ ] On Insights with fewer than 60 days of tagged history, confirm a tag's
      Adjusted and Next day rows read "n/a" while its observed delta and
      confidence label still render, and that Explore's badges fall back to
      Low rather than disappearing.
- [ ] On Optimal with fewer than 60 days of data (or a category with mostly
      null scores, like activity without wear), confirm the observed-averages
      note names the affected categories and the estimates still render from
      the naive fallback rather than showing n/a.
- [ ] Set an Optimal include or exclude override and pick a non-default
      target, reload the extension, and confirm both survive and the
      "vs optimal" line still reflects the override.
- [ ] Switch Tag timing in Settings and confirm Explore's activity metrics
      still compare a tag with the day it was about: the day before the
      matching night in both modes.
- [ ] Sign-guard check (v0.4.20): find a tag with a strongly negative
      observed effect (like Beer was) and confirm it never appears as
      rewarding on Insights, is never selected into Optimal's tag set, and
      Explore's adjusted row shows n/a with the disagree note rather than
      a positive number. The detail panel should carry the conflict note
      when the observed effect leads.
- [ ] Multi-tag Explore badge (v0.4.24): select two or more tags whose
      adjusted score rows show a number, and confirm each row now carries a
      confidence badge. Before the coefficient covariance existed, only
      single-tag selections could be badged, so a silent regression here
      would look like the badge simply not rendering.
- [ ] Model badge on Insights cards (v0.4.24): confirm a card whose number
      came from the model shows a second, dashed-border badge next to the
      observed one, and that a card showing an observed effect (the conflict
      or fallback cases) shows only the observed badge.

- [ ] Heavy-tagger model (v0.4.30): if you log something every single day,
      confirm Insights still produces adjusted effects rather than falling
      back to naive numbers everywhere. The model no longer needs days with
      no tags at all, only days without the particular tag being estimated,
      and the old gate failed silently with nothing on screen to explain it.

## Data edge states
- [ ] With metrics deleted but tags present, confirm the Tags view still
      lists the tags.

## Desktop app
- [ ] Install a newer build over an older one and confirm the imported data
      and settings are still there.
- [ ] Export a tag backup, cancel the save dialog, and confirm the app keeps
      working and a second export saves normally.
- [ ] Drop a file outside the import panel and confirm the dashboard stays.
- [ ] Right-click in the day note and confirm cut, copy, and paste work.
- [ ] Open the app twice and confirm the first window comes to the front.
- [ ] On macOS, close the window, click the Dock icon, and confirm the
      dashboard reopens with its data.

## Android app
- [ ] On a real phone, save a file with **Quick Share** or a cable, import it on
      the computer, and confirm tags and notes match.
- [ ] Turn on the reminder and confirm it arrives within about ten minutes of
      the set time, also after restarting the phone.
- [ ] Install a newer build signed with the same key over an older one and
      confirm the tags are still there.
- [ ] Turn on TalkBack and add, remove, and save a tag.
