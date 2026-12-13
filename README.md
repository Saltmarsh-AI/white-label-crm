# CRM

A small, self-hosted CRM for a services business: target accounts, leads and their pipeline stage, notes and calls, file uploads, contracts, invoices, payments, and sales commissions. It runs on Cloudflare's free tier, has no build step, and keeps every record in your own Cloudflare account.

**To set up your own copy, follow [SETUP.md](SETUP.md).** It takes about 30 minutes.

## Getting help

- **Questions and bugs:** open an [issue](https://github.com/Saltmarsh-AI/white-label-crm/issues). It's free, and answered as time allows.
- **Want it set up for you,** or changed to fit how your team sells? [Saltmarsh AI](https://saltmarshai.com/#contact) does that as paid work.
- **Updates:** choose **Watch > Custom > Releases** on [the original repo](https://github.com/Saltmarsh-AI/white-label-crm) to get an email when a new version comes out.

## What it does

- **Pipeline:** every open lead by stage, what's coming up next, and anything past due. Admins can filter by salesperson.
- **Leads:** search and filter. Open a lead to change its stage, log a note or call, upload a file, set the next step and date, or assign it.
- **Accounts:** the companies you sell to, each in one of your two lanes (target markets). Holds its people (contacts), its leads, and account-level files.
- **Money (admins):** contracts, billing milestones, invoices (branded PDFs built in the browser), payments, and commissions that are figured automatically when a payment comes in.
- **Calendar (admins):** invoices to send, payments due, and commissions to pay, with a calendar file export.
- **Team (admins):** add a salesperson by name and sign-in email, switch someone between salesperson and admin, or turn off access.
- **Branding (admins):** name your two lanes, pick your main and accent colors, and upload a logo. No code changes needed.
- **Intro emails (optional):** send templated intro emails (a set for each lane) from each person's own Outlook mailbox, with automatic follow-ups that stop when someone replies, and a morning summary email.
- **Quick update (optional, admins):** type what happened in plain words ("Met with Dana from Acme, no work right now") and Claude proposes the changes: notes, stages, next steps, contacts, and new companies. You see each change with its before and after and save only the ones you keep checked.
- **My profile:** everyone fills in their own title, phone, LinkedIn, location, and focus.

## Who sees what

- Everyone signs in through Cloudflare Access with a one-time code sent to their email. The app also checks the Team list, so an email that isn't on it gets nothing.
- **Admins** see and change everything.
- **Salespeople** see only the leads assigned to them, the accounts those leads are on (plus accounts they added), and the notes and files on those. They can add accounts and leads (assigned to themselves), log notes, and upload files. They can't reassign leads or delete anything but their own notes and files.

## How it's built

- `public/index.html`: the whole app. No build step.
- `src/worker.js`: the `/api` endpoints, sign-in check, and the who-sees-what rules.
- `migrations/`: the database tables. Apply new ones with `npm run db:migrate`.
- `wrangler.jsonc`: your name, time zone, storage IDs, and sign-in settings.

Records live in a Cloudflare D1 database (binding `DB`). Uploaded files live in a Cloudflare KV namespace (binding `FILES`), up to 20 MB each. No business data is ever stored in the code.

## Running it locally

```
npm ci
cp .dev.vars.example .dev.vars    # then put your email in it
npm run db:migrate:local
npm run dev
```

`DEV_EMAIL` skips the sign-in check, and only on localhost. Never set it in Cloudflare.

## License

MIT. See [LICENSE](LICENSE). Made by [Saltmarsh AI](https://saltmarshai.com). The bundled fonts are under the SIL Open Font License; see `public/brand/FONTS.txt`.
