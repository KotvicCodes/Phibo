# Todo

Open items from the review that have not been fixed yet. Delete an item once
it is done rather than checking it off.

1. Verify Oura API sync against a live account. Personal access tokens
   stopped working in December 2025 (the cause of the failed 2026-07-16
   test); sync now uses OAuth2 with the user's own Oura application, but
   it has only been tested against mocked responses so far. Run the
   "Oura API sync" section of TESTING.md.

2. Run the unchecked manual TESTING.md backlog once against the real
   extension, especially the backup round-trip and delete-local-data items
   that automated tests cannot reach.

3. Rewrite the project as a webapp instead of a browser extension. The
   extension form factor adds no value for a local-first dashboard.
