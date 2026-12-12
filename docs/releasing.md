# Releasing

Users get updates automatically: Chrome, Edge and Firefox update extensions
from their store on their own, usually within a few hours. Our job is only to
get a new version into the stores, and `.github/workflows/release.yml` does that.

## Make a release

```sh
npm run release -- patch     # 0.1.0 -> 0.1.1   (or minor, major, 1.2.3)
```

The script raises the version in `apps/extension/package.json`, commits,
tags `v0.1.1` and pushes. The tag starts the Release workflow, which:

1. runs the tests and the type check,
2. builds the zips for Chrome, Firefox and Edge,
3. makes a GitHub Release with those zips (handy for developers and testers),
4. uploads the version to each store that has secrets set, and submits it for review.

A tag with a dash (`v0.2.0-beta.1`) becomes a pre-release on GitHub.

Want to test the store logins first? Run the workflow by hand
(Actions → Release → Run workflow) with "dry run" on: it logs in to each
store but uploads nothing.

## One-time setup per store

The first version of each store has to be uploaded by hand on the store's
website (that creates the listing and its ID). After that the workflow takes over.
Add the values below under GitHub → Settings → Secrets and variables → Actions.
A store without secrets is simply skipped.

### Firefox Add-ons (free)
1. Log in on <https://addons.mozilla.org/developers/>.
2. Upload the first `*-firefox.zip` (and the `*-sources.zip` when asked).
3. Tools → Manage API Keys → generate credentials.
4. Secrets: `FIREFOX_JWT_ISSUER` (the "JWT issuer") and `FIREFOX_JWT_SECRET`.

Optional: set the repository *variable* `FIREFOX_CHANNEL` to `unlisted` to
have Mozilla sign each version without a public store page.

### Microsoft Edge Add-ons (free)
1. Register at <https://partner.microsoft.com/dashboard/microsoftedge/>.
2. Upload the first `*-edge.zip`.
3. Publish API → create API credentials.
4. Secrets: `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, `EDGE_API_KEY`.

### Chrome Web Store ($5, once)
1. Register at <https://chrome.google.com/webstore/devconsole>.
2. Upload the first `*-chrome.zip`. The item ID is in its URL.
3. In Google Cloud: enable the "Chrome Web Store API", create a service
   account with a JSON key, and add the service account's email to your
   publisher under Account → Service accounts in the developer console.
4. Secrets: `CHROME_EXTENSION_ID`, `CHROME_PUBLISHER_ID`,
   `CHROME_SERVICE_ACCOUNT_CLIENT_EMAIL`, `CHROME_SERVICE_ACCOUNT_PRIVATE_KEY`
   (the `private_key` value from the JSON key).

## Updates during a jam

When the browser has downloaded a new version, the extension waits until
no jam is active before it restarts itself (`onUpdateAvailable` in
`entrypoints/background.ts`), so an update never cuts a jam short.
