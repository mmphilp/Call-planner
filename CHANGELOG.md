# Changelog

## Unreleased

- **Occasional cover per service.** The surgeon form has two lists. **Their services** are the ones the optimizer schedules them in, and their call share is worked out from them. **Occasional cover** lists the services you can put them on by hand when needed. The optimizer never schedules them in those, and Optimize and Clear leave those shifts alone. A service can be in one list or the other, not both. A surgeon can have both kinds, for example their own Colorectal services plus occasional Specialty Coverage. With no services of their own, they have no call share, as before. Surgeons previously marked "Occasional cover only" have all their services moved to Occasional cover automatically. In the schedule dropdowns, occasional-cover surgeons are listed under **Occasional cover**. Routine weekday days are only for a surgeon's own services.

## 1.3.0

- **App: "Next up" only for final call.** The red **Next up** card on My Call shows only when your next shift is published. While a schedule is out for review, its shifts are listed normally, marked Proposed.
- **Views are remembered.** Each schedule remembers which tab you were on. On the Schedule tab it also remembers the Calendar, Weekdays or Weekends view, the month, what Optimize is set to, and who's highlighted. The Requests list filter, the requests calendar month and service, and the Fairness view are remembered too. Switching tabs, going to another page or reloading brings you back to the same view. This is per browser.
- **Release part of a schedule.** The Overview tab has a new **Release part of this schedule** card. Pick a date (e.g. May 1) and January–June becomes two schedules, January–April and May–June, so you can review and publish January–April on its own while you keep working on May–June. Shifts, assignments, flags, swaps and change-log entries go with the part they're in. A request that crosses the date goes into both. Review status and approvals carry over: an approval that was current stays current in both parts. For fairness, May–June counts January–April as earlier in the year.
- **Weekend hours per service.** On the Services page, a weekend service has **Fri** start and **Mon** end times, for example 6 PM Friday to 6 AM Monday. Unpublished schedules update straight away. A holiday that stretches a weekend still starts or ends it at 7 AM, and other services keep 5 PM–7 AM.
- **CSV export fixed.** Names and dashes no longer turn into gibberish in Excel (the file now has a byte-order mark). The list has Date, Day, Service, Call (with holiday names), Starts, Ends and Surgeon, with unfilled shifts marked "(open)". A new **Export CSV by date** gives one row per day and a column per service and call, with weekends on Saturday and Sunday too.
- Shift building looks a week before a schedule starts, so a long weekend that crosses into it isn't covered twice.

## 1.2.0

- **App: filter My Call by kind of call.** Under Upcoming / Past / Calendar there are **Days**, **Nights** and **Weekends** tick boxes. Untick any to hide that kind of call from the list, the past list and the calendar.
- **Sort requests by surgeon or dates.** Click the **Surgeon** or **Dates** heading in the Requests list, and click again to reverse. Surgeons sort by last name, with each surgeon's requests in date order. Your choice is remembered.
- **Edit time-off requests.** Each request in the Requests tab (list and calendar) has an **Edit** link. You can change the type, dates, which call it covers and the note, and approved or denied requests keep their decision. Surgeons can also change their own requests while they're pending.
- **Requests can start partway through the first day.** Set a "from" time, or click **5 PM**, so a Friday-to-Sunday request means off from 5 PM Friday. The Friday day shift can still be scheduled, but night, weekend and specialty call from 5 PM on can't. In the app, surgeons pick **Whole day** or **From 5 PM** for the first day. Lists show it as "Friday, January 8 (from 5pm) – Sunday, January 10".
- **Optimize all weekdays at once.** The dropdown next to Optimize has a new **All weekdays (no weekends)** choice. It fills every service's weekday day and night call together, including shared night pools, and leaves the weekend schedule as it is. Locked shifts are still kept, and Clear unlocked works on the same choice.
- **Compare 3 options is for weekend call only.** The button is now **Compare 3 weekend options**. It shows only when Everything or Weekends only is picked, never for a weekday team, and it always works out weekend schedules. When the options are ready, the Weekends view opens.
- **Views never hide every service.** If the remembered "Show:" filter would leave the weekend or weekday table (or the Calendar) with no services, all of them show, and the filter row appears whenever something is hidden, even with only one service. This brings back the surgeon dropdowns in the weekend table.
- The optimize summary is only red when shifts couldn't be filled; leftover rule problems show as a yellow note.
- **Delete a whole schedule** at any stage, from the bottom of its Overview tab. Everything in it goes: shifts, assignments, requests, flags, approvals and the change log. Beyond an empty draft, you type **yes** to confirm. A published schedule also disappears from surgeons' apps and calendars.
- **Weekends by surgeon** above the weekend table: each surgeon's weekend count, dates and closest gap (back-to-back in red), sorted by last name. It shows the saved schedule, or the option you're previewing.
- **Change a previewed option by hand** before using it. Edits go into that option (marked "N changes by hand"), and **Use this one** saves it with your changes.
- **Surgeons are listed by last name** everywhere (console and app): "Dr. Avery Chen" sorts under C. Titles like Dr. and letters like MD are ignored. **Services are listed alphabetically**, weekend services included.
- **Deleting a service** works again. Its empty shift slots in unpublished schedules are removed with it. If people are on some of its shifts, it says how many and in which schedules, and asks again. A service in a published schedule can't be deleted; untick its coverage to leave it out of new schedules.
- **Weekends spread out.** The optimizer now spaces each surgeon's weekends as evenly as it can over the schedule, instead of only avoiding back-to-back weekends. That includes the gap from their last weekend in the previous schedule. Time-off requests still come first. (Demo half-year: the shortest gap for anyone went from 2 weeks to 9.)
- **Compare 3 options.** Next to Optimize on the Schedule tab. It works out several schedules and shows the three best side by side: time-off requests kept, the closest two weekends anyone gets, the average gap, weekend balance, and the longest run on one team's weekday call. **Show weekends** lists each surgeon's weekends. Nothing changes until you click **Use this one**.
- **Balanced over the calendar year.** When you optimize July–December, each surgeon's fair share is adjusted by how far over or under they ended January–June. Only shifts that were actually filled count. The Fairness tab shows it under the share, e.g. "−1 year".
- **Small teams take turns.** On a team's weekday call, the same surgeon on two working days in a row (Friday → Monday counts) or two weeks in a row now costs extra, so a two-person team alternates. Back-to-back still happens around time off. Days fixed on the Weekday call page stay as they are.
- New priorities on the Rules tab: **Spread weekends** and **Take turns**.
- **Preview an option** before using it: the Schedule tab's calendar, weekday grid and weekend table show that option (read-only). The surgeon list above the weekend table shows each surgeon's weekend count and closest gap, alphabetically.
- Option numbers fixed. "Left open" no longer counts shifts that cross-cover fills. "In a row" leaves out one-person teams, and week-long teams are counted in weeks.
- **Send each service for review on its own.** On the Review & sign-off tab every service has its own **Send for review** button. Its surgeons see that service as proposed in the app, can flag it and approve it, while the rest stays hidden until you send it. **Send all for review** (later **Send the other N for review**) sends what's left. Each service shows who has approved it. Once all its surgeons have, **Publish [service]**. **Withdraw** takes one service back. A surgeon's approval now counts per service: approving Colorectal and later getting the weekend service to check only asks them to look again at the weekend. The schedule shows as "Partly in review" meanwhile.
- **Publishing everything** from the Review tab: **Publish all** once everyone has approved, or **Publish all anyway**. The scheduler "Approve" link is gone. The Overview tab now links to the Review tab instead.
- **Occasional cover.** Tick *Occasional cover only* for a surgeon on the Surgeons page. You can put them on shifts by hand, but the optimizer never schedules them, gives them no fair share, and Optimize and Clear leave their shifts alone. They only need to approve a schedule they're on, and they don't count in the requests calendar's availability.

## 1.1.0

- **Requests you add for a surgeon start as pending**, like requests from the app, so you can check coverage before approving.
- **Requests calendar.** The Requests tab has List · Calendar views. The calendar shows each request on the days it covers (red unavailable, amber prefer off, green would like call; outlined pending, filled approved), how many surgeons are still available each day (for everyone or one service's team), flags days below a level you choose, and lets you approve or deny by clicking a name.
- **Multiple hospitals.** Add hospitals on the Services page and tick which ones each service covers (none = all). Different surgeons at each hospital: a service per hospital; one surgeon covering several: one service ticked for all of them. Surgeons who rotate tick each under *Can cover*; fair share stays combined.
- **Weekends per hospital.** A weekend service takes over Friday nights and observed holidays only at the hospitals it covers; a hospital with no weekend service keeps its weekday teams' Friday night and holiday call. Several weekend services can split the hospitals between them.
- **Hospital filter** on the console's calendar and grids, and in the app's Schedule tab.
- **Fairness tab: Total · By service · By hospital.** See each surgeon's call on each service and at each hospital (shift counts with days/nights/weekends), with row and column totals.
- **Test copy support**: run a second copy on the same server (`INSTANCE`, `HOST_PORT` in `.env`), with a banner on every page (`INSTANCE_LABEL`, e.g. "Test copy") so it can't be mistaken for the real site. See README → A test copy.
- **Copy live data** (test copy only, with `LIVE_URL` set): the admin console's sidebar gets a page that replaces the test copy's data with a fresh copy of the live site's, using the live admin's email and password once. Nothing on the live site changes.

## 1.0.3

- **View-only accounts use the app only**: no admin console, and no access to drafts, requests, reports or the roster. They see published (and in-review) schedules in the app.
- **Delete people** from the Surgeons page (Edit → Delete). If they're still on shifts it says how many and asks again; those shifts are left unfilled, and changes to published schedules are logged.
- **Call share** is a number box (any %), not a fixed list.
- **Weekday call page**: no Friday-night routine box when a service covers weekends (Friday night is part of the weekend block).

## 1.0.2

- **Automatic daily backups** of the database, made while the app runs, in `/data/backups` (next to the database), keeping the newest 14 (`BACKUP_KEEP`; `0` turns them off; `BACKUP_DIR` to put them elsewhere).
- **Download backup** in the admin console sidebar (overall admin): a full copy of the database to keep somewhere safe.
- README: backing up off the server, and restoring.

## 1.0.1

- **Password changes at first sign-in.** Accounts created in the console start with a temporary password: the person must choose their own the first time they sign in (app or console). The same applies when the admin resets someone's password.
- **Require a password change** for one person (checkbox when editing them on the Surgeons page) or for everyone except yourself (**Require everyone to change password**). Enforced by the server: until it's changed, nothing else works.
- **Change password** for everyone: Profile in the app, and the sidebar in the console.

## 1.0.0 — first production release

Call scheduling for a multi-specialty surgical group: a web/phone app for surgeons and an admin console, served from one address.

- **Schedules** by half-year (January–June, July–December): weekday day (7am–5pm) and night (5pm–7am) call per service, and weekend blocks (Friday 5pm – Monday 7am).
- **Requests**: time off, preferences and call wanted, for date ranges or separate days; approved in the console.
- **Optimizer**: fair share per FTE within each team (weekends across the group), honours requests, rest and spacing rules, routine days, week-long teams, cross-cover from a backup service, locums, and holiday rotation.
- **Holidays**: New Year's Day, Memorial Day, Juneteenth, Fourth of July, Labor Day, Thanksgiving, Christmas Eve and Christmas, with the hospital's observed day per schedule. Observed weekday holidays go to the weekend service only; Thanksgiving runs through the Friday after; Christmas Eve and Christmas count as one holiday.
- **Review and sign-off**: send a proposed schedule for review; surgeons flag problems and approve their own call; service schedulers sign off and can publish their service on its own; publish all when ready.
- **After publishing**: swaps and giveaways between surgeons, single-shift edits marked as changed, and an admin-only change log.
- **Roles**: overall admin, team admins (weekday call for their services), surgeons, and view-only.
- **App**: My Call (upcoming, past, calendar), group schedule filtered to your services, requests, swaps, flags, and calendar subscription.
