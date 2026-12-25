# Setting up Gmail

You do this once per Gmail account, at the laptop. It takes about ten minutes.

## Which Google setup to use (M0 question 6)

**Question:** which publishing setup keeps a sign-in alive for longer than seven days?

**Answer:** any setup except "External" with the status "Testing". Google's documentation gives two that suit this project:

| You have | Use | Seven-day limit | Warning screen |
| --- | --- | --- | --- |
| One Gmail account | A **Personal** project | None. Google says Personal apps are "not subject to the OAuth user cap or 7-day test user token expiration" [1] | None [1] |
| Several Gmail accounts | One **Personal** project per account, or one **External** project with the status **In production** | Personal: none [1]. In production: Google lists the limit only for "Testing" [2] | In production: "unverified app", which you may click through as one of fewer than 100 users [3] |

Personal is the better choice, because Google states the exemption in writing and nobody else can sign in to the project. Its limits:

- Only the Google account that created the project can sign in to it, so a second Gmail account needs its own project [1].
- The choice is permanent. An existing External project cannot become Personal [1].
- For a Google Workspace account, the organisation's administrator may still have to allow the app [1].

**Not confirmed yet.** This answer comes from documentation only. Still to be tested with a real account:

1. Sign in, leave the system for **eight days**, then ask for a draft. It must work without signing in again.
2. Check that Personal mode grants both Gmail permissions without a further step.

**A sign-in can still end** for other reasons [2]: you remove the app's access, it is unused for six months, you **change your Google password**, or more than 100 sign-ins were made with the same client. The agent then says that the sign-in has expired. Run the sign-in command again.

## Step 1: Create the project and the client file

### Personal project (recommended)

1. In the browser, sign in with the Gmail account you want to connect.
2. Open <https://console.cloud.google.com/auth/overview/personal>.
3. Let it create a new project.
4. As application type, choose **Desktop app**.
5. Tick **Use this client for an AI-powered agent**. It is a declaration and gives no extra access [4].
6. Accept the terms and click **Continue**.
7. Click **Download JSON** before closing the window. Google shows the secret only once [4].

### External project (one project for several accounts)

1. Open <https://console.cloud.google.com> and create a project.
2. Go to **Google Auth platform > Branding** and click **Get started**. Enter a name and your email address, and choose **External**.
3. Go to **Data Access > Add or remove scopes**. Add `gmail.readonly` and `gmail.compose`, and nothing else.
4. Go to **Audience** and click **Publish app**. The status must read **In production**.
5. Go to **Clients > Create client**, choose **Desktop app**, tick the AI agent box, and download the JSON file.

When you sign in later, Google shows a warning that the app is not verified. Continue only if it shows the name you entered in step 2.

## Step 2: Switch on the Gmail API

In the same project, open <https://console.cloud.google.com/apis/library/gmail.googleapis.com> and click **Enable**.

## Step 3: Add the account to the configuration

In `config.json`, give each account a short name and its address:

```json
"gmailAccounts": [{ "alias": "work", "address": "<address>" }]
```

## Step 4: Sign in

Run this in the project folder, **from the Windows account that runs `control`**. Windows ties the stored key to that account, so a sign-in made from another account cannot be used.

```powershell
# Personal project: each account has its own client file
node packages/control/src/gmail-sign-in.ts work --client "<downloaded file>"

# External project: import the file once, then sign in to each account
node packages/control/src/gmail-sign-in.ts --client "<downloaded file>"
node packages/control/src/gmail-sign-in.ts work
```

1. The browser opens. If it does not, copy the address from the terminal into a browser on this laptop.
2. Choose the account and tick **both** permissions.
3. The terminal says `Signed in. "work" is ready.`
4. **Delete the downloaded file.** An encrypted copy is stored.

## What the permissions allow

Google has no permission for drafts only. `gmail.compose` also allows sending [5]. The project therefore blocks it itself: `packages/control/src/gmail-client.ts` refuses every request that is not on a short list, and `tests/security/gmail-no-send.test.ts` tries every function of Google's client against that list.

To take the access away, open <https://myaccount.google.com/connections> and remove the app.

## Sources

Read on 26 December 2026.

1. [Manage App Audience](https://support.google.com/cloud/answer/15549945) and [Get started with the Google Auth Platform](https://support.google.com/cloud/answer/15544987), Google Cloud Help
2. [Using OAuth 2.0 to access Google APIs: refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration), page dated 19 November 2026
3. [When is verification not needed](https://support.google.com/cloud/answer/13464323), Google Cloud Help
4. [Manage OAuth Clients](https://support.google.com/cloud/answer/15549257), Google Cloud Help
5. [Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
