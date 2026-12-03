# Iron Route AI server: setup

This folder is a small Cloudflare Worker. It sits between the app and the Claude API so the API key never goes on your phone or into this repo. Without it the app works fine and the AI features say **Offline**.

What it powers:

- **Food text lookup.** Search for something that isn't saved, then tap **Look up**.
- **Food photo lookup.** Take a photo of the food or its label, then tap **Read this photo**.
- **The coach.** On the Progress tab, ask about your own logs and plan. It can read your data. It can't change anything.
- **"How did today land?"** on the Fuel tab.

Plan on about 30 minutes. You'll set up two accounts (Anthropic for the AI, Cloudflare for the server) and keep two secrets:

| Secret | What it is | Where it goes |
|---|---|---|
| **Claude API key** | Starts with `sk-ant-`. Lets the server use Claude, billed to your Anthropic account. | **Only** in Cloudflare, as `ANTHROPIC_API_KEY`. Never in the app, GitHub, a chat or an email. |
| **Access code** | A long passphrase you make up. Proves a request comes from your app. | In Cloudflare as `APP_ACCESS_CODE`, **and** typed into the app once. |

Keep both in a password manager. The repo is public, so neither one ever goes in a file here.

> **Before you start:** merge the pull request that adds this `worker/` folder, so it exists on `main`. Cloudflare builds from `main`.

---

## Part A: Get a Claude API key (about 10 minutes)

1. Go to **https://platform.claude.com** and sign up or sign in. It's the Claude Console; the old console.anthropic.com address sends you there too.
2. **Add credit.** Go to **Settings → Billing** and buy prepaid credit. $10 goes a long way for one person (see the costs section below).
3. **Set a spending limit.** Go to **Settings → Limits** and set a monthly limit you're comfortable with, such as $10. This is your safety net: even if something went wrong, spending can't go past it.
4. **Create the key.** Go to **Settings → API keys → Create key**. Name it `iron-route-worker`. Copy it right away, because it's only shown once. Paste it into your password manager.

## Part B: Create a Cloudflare account (about 5 minutes)

1. Go to **https://dash.cloudflare.com/sign-up** and create a free account. Confirm your email.
2. The free Workers plan is enough: it allows 100,000 requests a day, far more than you'll use. You don't need a domain.
3. The first time you open **Workers & Pages**, Cloudflare asks you to pick a **workers.dev subdomain**, such as `marcus-lifts`. It becomes part of your server's address, so pick something you're happy to see.

## Part C: Create the Worker from GitHub (about 10 minutes)

This way Cloudflare builds the server straight from this repo, and you don't install anything. Any later change to `worker/` on `main` redeploys it automatically.

1. In the Cloudflare dashboard, open **Workers & Pages** from the left sidebar (it's under **Compute** in newer layouts). Click **Create**.
2. On the **Workers** tab, choose **Import a repository**.
3. Click **Connect GitHub** (or **Add account**). GitHub asks you to install the Cloudflare app. Choose **Only select repositories**, pick **Iron-Route**, and approve.
4. Back in Cloudflare, select the **Iron-Route** repository and fill in:
   - **Project name:** `iron-route-ai`. This must match `name` in `wrangler.toml`.
   - **Production branch:** `main`
   - **Root directory** (sometimes under *Advanced settings* or *Build settings*): `worker`
   - **Build command:** leave it empty
   - **Deploy command:** leave the default, `npx wrangler deploy`
5. Click **Create and deploy** (or **Save and deploy**). The first build takes a minute or two. Wait for **Success** in the build log.
6. Open the Worker's page and copy its address. It looks like `https://iron-route-ai.marcus-lifts.workers.dev`.
7. Check it's alive by opening that address in a browser with `/v1/health` on the end. You should see:
   ```
   {"error":"not_configured"}
   ```
   That's correct for now. The server is up but doesn't have its secrets yet.

## Part D: Add the secrets (about 5 minutes)

On the Worker's page, open **Settings → Variables and Secrets**. Click **Add** for each one:

1. **The Claude API key**
   - **Type:** Secret
   - **Variable name:** `ANTHROPIC_API_KEY`
   - **Value:** paste the `sk-ant-…` key from Part A
2. **The access code**
   - **Type:** Secret
   - **Variable name:** `APP_ACCESS_CODE`
   - **Value:** make up a long passphrase of 4 or 5 random words, like `gravel-tundra-pocket-maple-31`. A password manager's generator is ideal. Save it in your password manager, because you'll type it into the app.
3. **Optional but recommended: lock the server to your app's web address**
   - **Type:** Text
   - **Variable name:** `ALLOWED_ORIGINS`
   - **Value:** the address your app is served from, with no path and no trailing slash. For example, if the app is at `https://marcusthrash1212.github.io/Iron-Route/`, enter `https://marcusthrash1212.github.io`. To allow more than one address, separate them with commas.

Click **Deploy** (or **Save**) after adding them. Secrets survive every future deploy. `ALLOWED_ORIGINS` does too, because `wrangler.toml` has `keep_vars = true`.

Open `…workers.dev/v1/health` again. It should now say:

```
{"error":"access_code"}
```

That means the server is set up and locked: it won't answer without your code.

## Part E: Connect the app (about 2 minutes)

1. Open Iron Route on your phone and go to the **Plan** tab.
2. Scroll to **AI connection**.
3. **Server address:** paste the `https://iron-route-ai….workers.dev` address.
4. **Access code:** type the passphrase from Part D.
5. Tap **Save & test**. You should see **Connected. AI features are on.**

Then try each feature:

- **Fuel:** search for something not on your list, such as `pilot breakfast bowl`, and tap **Look up**. The name and numbers fill in under *Enter it yourself*. Check them, then tap **Log & save** or **Log once**.
- **Fuel:** take a photo of a nutrition label and tap **Read this photo**.
- **Progress:** ask the coach *"How did this week go?"*

The address and code are stored only on that phone. They're left out of **Copy all my data**, so after restoring a backup or switching phones, type them in again.

---

## What it costs

Food lookups use Claude Haiku 5.5, a fast, low-cost model ($0.10 per million input tokens and $0.50 per million output tokens). The coach and "How did today land?" use Claude Opus 5.5 ($4 and $20 per million). Rough costs per use:

| Use | Roughly |
|---|---|
| Food text lookup | well under 1 cent (about a tenth of a cent) |
| Photo lookup | well under 1 cent |
| Coach question | 5 to 15 cents (it reads up to 12 weeks of logs each time) |
| "How did today land?" | 5 to 15 cents (same data as the coach) |

Lookups cost next to nothing; nearly all the spend is coach questions. A few lookups a day plus a couple of coach questions a week comes to a dollar or two a month. Cloudflare is free at this size. Usage is listed in the Claude Console under **Usage**.

## If something's wrong

| The app says | Fix |
|---|---|
| **Offline: AI isn't connected** | Do Part E. |
| **Offline: No connection to your AI server** | The phone is offline, or the address is wrong. The app retries a minute later. |
| **Can't reach that address** | Check the address: it starts with `https://` and ends in `.workers.dev`. Open `/v1/health` on it in the phone's browser. |
| **The access code doesn't match** | The code in the app differs from `APP_ACCESS_CODE` in Cloudflare. It's case-sensitive, and watch for spaces. |
| **…missing its API key or access code** | A secret is missing or misspelled in Part D. |
| **…Claude API key isn't working** | The key was revoked, has a typo, or the account is out of credit. Make a new key (Part A) and replace the secret. |
| **…doesn't accept this app's address** | `ALLOWED_ORIGINS` doesn't match where the app runs. Fix the value, or delete the variable. |
| **The AI is busy** | Claude is overloaded or rate-limited. Try again in a minute. |

The Worker's **Logs** tab in Cloudflare shows a line for each failed upstream call. It never logs your food, logs or questions.

## Changing a secret

- **New access code:** edit `APP_ACCESS_CODE` in Cloudflare, then update it in the app under Plan → AI connection.
- **Key leaked or lost:** delete the key in the Claude Console (**Settings → API keys**), create a new one, and replace `ANTHROPIC_API_KEY` in Cloudflare. Nothing changes in the app.

## Doing it from a terminal instead

If you'd rather use the command line (needs Node 20 or later):

```bash
cd worker
npm ci
npx wrangler login                          # opens a browser to sign in to Cloudflare
npx wrangler secret put ANTHROPIC_API_KEY   # paste the key when asked
npx wrangler secret put APP_ACCESS_CODE     # paste the passphrase when asked
npx wrangler deploy                         # prints the workers.dev address
```

## For developers

- `src/index.js` is the whole server. The endpoints, limits and prompts are all at the top of the file.
- `npm test` runs the Worker against the real Anthropic SDK with its network calls intercepted. It needs no key or network.
- To run it locally: `npx wrangler dev --var ANTHROPIC_API_KEY:sk-… --var APP_ACCESS_CODE:test`. The app accepts `http://localhost` or `http://127.0.0.1` addresses for testing.
- Official docs: Workers Builds (Git deploys) at https://developers.cloudflare.com/workers/ci-cd/builds/ and secrets at https://developers.cloudflare.com/workers/configuration/secrets/.
