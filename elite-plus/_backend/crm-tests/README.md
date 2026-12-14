# CRM browser tests

Seven Playwright suites (186 checks) that drive the real `crm/` app in Chromium with every Supabase call
mocked (`mock.mjs` + per-suite handlers), so no real data is read or written.

    elite-plus/_backend/crm-tests/run-all.sh          # all suites
    elite-plus/_backend/crm-tests/run-all.sh 05 07    # some suites

Needs Node 18+, Python 3 (local web server) and Playwright with Chromium reachable through `NODE_PATH`.
Logs and screenshots go to `out/` (git-ignored). Run them before every CRM deploy.

| Suite | Covers |
|---|---|
| 01-core | login, tabs, overview KPIs, board, drawer, outcome + booking, calendar, campaigns, team, settings, phone layout |
| 02-photos-doctor | photo library, upload, gallery, compare, doctor role |
| 03-import | Excel / CSV import, column mapping, duplicates, undo |
| 04-password-recovery | forgot password, recovery link |
| 05-schedule-booking | doctor schedule blocks, booking by kind/branch/slot, reschedule, access flags |
| 06-client-review-previous | client profile, doctor approval, 90-day window, previous clients, quick add |
| 07-loss-attendance-postop | close requests (doctor decides), attendance / no-show, 6-month post-op follow-up |
