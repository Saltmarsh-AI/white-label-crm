# Setting up your own CRM

This guide takes you from a copy of this code to a working CRM that your team signs into. It takes about 30 minutes. Everything runs on Cloudflare, and the free plan is enough for a small team.

You'll need:

- A **Cloudflare account** (free): [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up)
- **Node.js 20 or newer**: [nodejs.org](https://nodejs.org)
- **Git**, and a terminal you're comfortable typing commands into

Optional, for the extras:

- An **Anthropic API key** for the Quick update assistant: [console.anthropic.com](https://console.anthropic.com)
- A **Microsoft 365** business account with admin access, for sending intro emails from Outlook

Throughout this guide, commands go in a terminal opened in the project folder.

---

## 1. Get your own copy of the code

On GitHub, click **Use this template** (or **Fork**) on this repository, then clone your copy:

```
git clone https://github.com/YOUR-NAME/YOUR-REPO.git crm
cd crm
npm ci
```

If you'd rather not use GitHub, download the ZIP, unzip it, and run `npm ci` in the folder.

## 2. Sign in to Cloudflare from the terminal

```
npx wrangler login
```

A browser window opens. Approve it, then come back to the terminal.

## 3. Create the database and file storage

Create the database:

```
npx wrangler d1 create crm
```

It prints a block with a `database_id`. Copy that ID into `wrangler.jsonc`, replacing `CHANGE-ME-d1-database-id`.

Create the file storage:

```
npx wrangler kv namespace create crm-files
```

It prints an `id`. Copy it into `wrangler.jsonc`, replacing `CHANGE-ME-kv-namespace-id`.

Then create the tables:

```
npm run db:migrate
```

Answer `y` when it asks to apply the migrations.

## 4. Put in your details

Open `wrangler.jsonc` and change the values under `vars`:

| Setting | What to put |
|---|---|
| `APP_NAME` | What the app is called in the header and emails, like `Acme CRM`. |
| `COMPANY_NAME` | Your business name. Used on invoices and by the AI assistant. |
| `TIMEZONE` | Your time zone, like `America/Chicago` or `Europe/London` ([full list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones)). |
| `ADMIN_EMAILS` | Your email address. Anyone listed here becomes an admin the first time they sign in. Separate several with commas. |

Leave `APP_URL`, `ACCESS_TEAM_DOMAIN`, and `ACCESS_AUD` for now. You'll fill them in over the next two steps.

You can also change `"name": "crm"` at the top. It becomes part of your web address.

## 5. Deploy it

```
npm run deploy
```

At the end it prints your address, something like `https://crm.your-subdomain.workers.dev`. Copy it into `APP_URL` in `wrangler.jsonc` (no slash at the end).

If you open that address now, the page loads but says sign-in isn't set up. That's expected.

## 6. Turn on sign-in (Cloudflare Access)

Cloudflare Access puts a sign-in screen in front of the whole CRM. People type their email and get a one-time code. Nobody needs a password.

1. In the Cloudflare dashboard, open **Zero Trust**. If it's your first time, pick a **team name** and the **Free** plan. Your team domain is `https://<team-name>.cloudflareaccess.com`. Put it in `ACCESS_TEAM_DOMAIN`.
2. Go to **Workers & Pages**, open your `crm` Worker, then **Settings > Domains & Routes**. Next to the `workers.dev` address, choose **Enable Cloudflare Access**. This creates an Access application for it.
3. In **Zero Trust > Access > Applications**, open the new application:
   - Under **Policies**, make sure there is an **Allow** policy. The simplest rule is **Emails** with each team member's address listed. Or use **Emails ending in** with `@yourcompany.com`.
   - Under **Login methods**, make sure **One-time PIN** is on.
   - Copy the **Application Audience (AUD) Tag** into `ACCESS_AUD` in `wrangler.jsonc`.
4. Deploy again:

   ```
   npm run deploy
   ```

Open your address. You'll see the Cloudflare sign-in screen. Enter the email you put in `ADMIN_EMAILS`, type the code from your inbox, and you're in as an admin.

> **Using your own domain instead?** The domain has to be on your Cloudflare account. Uncomment the `routes` line in `wrangler.jsonc`, put your address in it (like `crm.yourcompany.com`), set `"workers_dev": false`, and deploy. Then in **Zero Trust > Access > Applications**, add a **Self-hosted** application for that address, set up the policy as above, and use its AUD tag. Update `APP_URL` to match.

## 7. Set up the app

Once you're signed in:

1. **My profile:** add your name, title, and phone.
2. **Team > Branding:**
   - **Lanes:** name your two target markets, like "Manufacturers" and "Clinics". Every account belongs to one lane, and each lane gets its own intro emails. You can rename a lane later and its accounts move with it.
   - **Colors:** pick a main color (top bar, headings, invoice header) and an accent color (buttons, links). They preview as you pick. Text on them switches between white and dark on its own so it stays readable.
   - **Logo:** upload a PNG or JPG under 1 MB. A square image works best. It shows in the top bar, as the browser tab icon, and on invoices.
3. **Team:** add each salesperson by name and sign-in email. Make sure their email is also allowed by your Access policy (step 6).
4. **Money > Invoice settings:** your business name, billing email, website, mailing address, and how clients should pay. These print on every invoice.
5. **Team > Email templates** (if you'll send intro emails): rewrite the starter emails for each lane in your own words. `{first_name}`, `{company}`, `{bookings_link}`, and `{address}` are filled in for each person.

You now have a working CRM. Everything below is optional.

---

## Optional: Quick update (AI assistant)

Lets admins type what happened ("Met with Dana from Acme, they want a proposal next month") and review the changes Claude suggests before anything saves.

1. Create an API key at [console.anthropic.com](https://console.anthropic.com). Usage is billed to your Anthropic account.
2. Add it as a Worker secret:

   ```
   npx wrangler secret put ANTHROPIC_API_KEY
   ```

   Paste the key when it asks.

The **Quick update** button appears at the bottom right for admins. Each update sends your list of accounts, leads, and contacts to the Anthropic API so Claude can match names.

## Optional: Send intro emails from Outlook

Lets each person connect their own Microsoft 365 mailbox, send templated intro emails from the CRM, get automatic follow-ups that stop when someone replies, and receive a 6:30 AM summary email. You need admin access to your Microsoft 365 organization.

1. Go to the [Microsoft Entra admin center](https://entra.microsoft.com) > **App registrations** > **New registration**.
   - **Name:** anything, like `CRM`.
   - **Supported account types:** accounts in this organizational directory only.
   - **Redirect URI:** platform **Web**, address `<your APP_URL>/api/outlook/callback`.
2. On the app's **Overview** page, copy the **Application (client) ID** into `MS_CLIENT_ID` and the **Directory (tenant) ID** into `MS_TENANT_ID` in `wrangler.jsonc`.
3. **API permissions > Add a permission > Microsoft Graph > Delegated permissions:** add `Mail.Send`, `Mail.ReadWrite`, `User.Read`, `offline_access`, `openid`, and `email`. Then choose **Grant admin consent**.
4. **Certificates & secrets > New client secret.** Copy the secret's **Value** (not its ID), then:

   ```
   npx wrangler secret put MS_CLIENT_SECRET
   ```

5. Deploy: `npm run deploy`

Each person then opens **My profile**, chooses **Connect Outlook**, and pastes their email signature there. Client secrets expire (the longest option is 24 months), so set a reminder to make a new one.

## Optional: Website contact form

If your public website also runs on Cloudflare Workers, its contact form can create leads directly. Add a service binding to your website's Worker that points at this one with the entrypoint `Inbound`, then call `env.CRM.submit({ name, email, company, message })` from the form handler. Add `lane: 2` to put the new account in your second lane; otherwise it goes in the first. New messages become a lead assigned to the first admin, and that admin gets an email if their Outlook is connected.

## Optional: Fonts

Headings use Young Serif and body text uses Figtree. To change them, edit the Google Fonts link and the `--serif` and `--sans` variables near the top of `public/index.html`. Invoices embed the font files in `public/brand/`; replace those files (keeping the names) to change the invoice fonts too.

---

## Running it on your computer

For trying changes before you deploy:

```
cp .dev.vars.example .dev.vars
```

Put your email in `.dev.vars`, then:

```
npm run db:migrate:local
npm run dev
```

Open the address it prints. `DEV_EMAIL` skips sign-in, and only on localhost. Never add it in Cloudflare.

## Keeping it up to date

When you change the code, run `npm run deploy`. When a new file appears in `migrations/`, run `npm run db:migrate` before deploying.

## Something's wrong

| What you see | What to check |
|---|---|
| "Sign-in is not set up yet" | `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`, then deploy again. |
| "Not signed in (bad aud)" or "(bad iss)" | `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN` doesn't match the Access application in front of the address you opened. |
| "...isn't on the team list" | An admin needs to add that email on the Team page, or add it to `ADMIN_EMAILS`. |
| "The database is not connected yet" | The `database_id` in `wrangler.jsonc`. |
| Links in emails don't work | `APP_URL` in `wrangler.jsonc`. |
| Dates or the morning email are off by a few hours | `TIMEZONE` in `wrangler.jsonc`. |
| Outlook connect fails | The redirect URI in Entra must match `<APP_URL>/api/outlook/callback` exactly, and admin consent must be granted. |

To see the Worker's error log live: `npx wrangler tail`
