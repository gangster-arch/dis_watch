# District sale watcher

Checks District event pages every 10 seconds, searches for match links that are not up yet, and sends each alert to Telegram as a new message.

## 1. Test on your PC

Needs Node 20.12 or newer.

1. `npm run check` asks District once and prints the sales it sees. Nothing is sent to Telegram.
2. `npm run demo` sends six sample messages to Telegram. On Railway, set `SEND_SAMPLES_ON_START=true` for the same thing.
3. `npm start` runs the watcher.

There is nothing to install: the app has no dependencies.

## 2. Put it on Railway

1. Push these files to a **private** GitHub repo: the bot token is inside `index.js`. `package.json` must be at the top level. In Railway choose **New Project > Deploy from GitHub repo**. Or run `railway init` and `railway up` from this folder.
2. No variables are needed. Add one under **Variables** only to change a setting.
3. Under **Settings**, pick the Singapore region (closest to India) and keep it at 1 replica.
4. Deploy. "Sale watcher started" arrives in Telegram, then the first status of each page.

Optional: attach a volume. The app finds it by itself and then does not repeat old alerts after a redeploy.

## 3. Check that District answers Railway

Look at the Railway logs for the first minute.

| You see | Meaning |
| --- | --- |
| `... new -> coming_soon` or `new -> sold_out` | Working |
| `District refused the request (HTTP 403)` | District does not accept Railway's servers. Run the same app on your PC with `npm start`. |
| `District wants a sign-in token` | The guest token changed. Copy the new `x-guest-token` from the browser's Network tab into `GUEST_TOKEN`. |

If District stops answering for 3 minutes, you also get a Telegram warning, and another message when it is back.

## Messages

| Message | When |
| --- | --- |
| 🟢 Sale is live | Any sale title. The status becomes `live`, also after a sold-out |
| 🟡 Sale coming soon | Any sale title. A new `coming_soon` sale. Time `0` shows as "not announced yet" |
| ⏰ Sale time announced / changed / withdrawn | The time goes from `0` to a date, moves, or goes back to `0` |
| 🚨 Sale opens in 10m | 10 minutes before opening, or at once if the new time is closer than that |
| 🚨 Sale time reached | The time has come but District still says `coming_soon` |
| 🎯 Match link found | The 2nd ODI or 3rd ODI page is up. It is then checked every 10 seconds |
| 🕐 Hourly status | One message per page and per match still being searched, delivered without sound |

`sold_out` and finished sales never send an alert.

The log prints every message in full, then `delivered to Telegram` once Telegram has accepted it.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | in `index.js` | Set this if you change the bot. It overrides the one in the code |
| `TELEGRAM_CHAT_ID` | `-1002094766619` | Chat that gets the alerts |
| `WATCH_SLUGS` | 3rd T20I Pune | Links or slugs, separated by commas |
| `FIND_MATCHES` | 2nd ODI Hyderabad, 3rd ODI Mumbai | `series\|team A\|team B\|match\|format\|city/other name`, separated by `;` |
| `SALE_TITLES` | `*` | Titles that alert. `*` means all, or a list like `Additional Sale, General Sale` |
| `IGNORE_STATUSES` | `sold_out, ended, expired, closed, completed, past, over` | Statuses that never alert |
| `SEND_SAMPLES_ON_START` | `false` | `true` sends six sample messages at every start |
| `CHECK_EVERY_SEC` | `10` | Seconds between checks of each page |
| `STATUS_EVERY_MIN` | `60` | Minutes between status messages |
| `REMIND_BEFORE_MIN` | `10` | Minutes of warning before a sale opens |
| `SEARCH_GAP_SEC` | `1` | Seconds between link guesses after the first full sweep. The first sweep does not wait |
| `VERBOSE` | `false` | `true` logs every link guess |

If a match page goes up under an unusual name, the search may miss it. Paste its link into `WATCH_SLUGS`.

## How it avoids 429s and timeouts

- Link search and sale checks share one queue, and sale checks always go first.
- Up to about 120 requests a minute in the first three minutes while every link spelling is tried once, then about 75.
- On 429, 403 or 503 everything pauses (as long as District asks, otherwise 10 to 30 seconds and doubling up to 5 minutes). It then restarts slower. Sale checks return to normal speed first; the link search stays slower for at least 30 minutes.
- Every request is cut off after 8 seconds, and one slow page does not hold up the others.
