# Running it on a server

One server and one copy of the app. The database is a file beside it and the sending queue lives in it, so never start two copies on the same data.

## 1. Settings

Copy `.env.example` to `.env`; it explains every setting. These matter most:

| Setting | Value |
|---|---|
| `NODE_ENV` | `production` |
| `BASE_URL` | `https://mail.example.com` |
| `APP_SECRET` | Random, at least 32 characters. Keep a copy with your backups: without it, unsubscribe links in old emails stop working |
| `TRUST_PROXY` | `1` behind Caddy or Nginx, so that sign-in limits see the visitor's address and not the proxy's |
| `ADMIN_EMAILS` | Who reviews senders and hears about disputes |

The app refuses to start with settings that would lose mail or money, and says which ones.

## 2. Start it

```bash
docker build -t dakbox .
docker run -d --name dakbox --restart unless-stopped --stop-timeout 30 --env-file .env -p 127.0.0.1:3000:3000 -v dakbox-data:/app/data dakbox
```

The 30 seconds let it finish the emails it is sending when it is stopped. In front of it goes a web server that handles https. With Caddy this is the whole configuration, certificate included:

```
mail.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

`https://mail.example.com/readyz` answers `ready` when the app and its database work.

Without Docker: Node 22.13 or newer, `npm ci --omit=dev`, and `npm start` kept running by systemd. `npm start` reads `.env` itself.

## 3. Email through Amazon SES

1. In the SES console, region `ap-south-1` (Mumbai), ask for production access. Until then SES only delivers to addresses you verified.
2. Add your own domain, the one in `NOTICE_FROM`, under **Identities**, and add the DNS records it shows.
3. Create an SNS topic. Put its ARN in `SNS_TOPIC_ARN` and restart the app.
4. Create a configuration set with an event destination that sends bounces and complaints to that topic, and put its name in `SES_CONFIGURATION_SET`.
5. Subscribe the topic to `https://<your domain>/webhooks/ses`, protocol HTTPS, raw message delivery off. The app confirms the subscription by itself and says so in the log. If it wasn't running then, have SNS send the confirmation again.
6. Create an access key that may only do `ses:SendEmail` and `ses:SendRawEmail`. Set the `AWS_` keys, `EMAIL_PROVIDER=ses` and, last of all, `SENDING_ENABLED=true`.

Without step 3 to 5 bad lists are not stopped, so the app doesn't start in production without them.

## 4. Each new sender

1. They apply; the admins get an email. **Review senders** shows warning signs and a sample of their contacts.
2. Add their domain in SES under **Identities**. It gives three DKIM records (`..._domainkey...`). Send them to the sender.
3. The sender adds those and the ownership, SPF and DMARC records shown in their **Settings**, enters the three DKIM selectors there and presses **Check DNS**.
4. Approve them.

## 5. Payments

`docs/dodo-setup.md` and `docs/razorpay-setup.md`.

## 6. Backups

Every night, with cron, while the app keeps running:

```
0 2 * * * docker exec dakbox node scripts/backup.js data/backups keep 14
```

Then copy `backups/` to another machine, and store `.env` safely too. The copies hold personal data, so encrypt them there. Try a restore once: stop the app, put the copy in place of `data/app.db`, delete `data/app.db-wal` and `data/app.db-shm`, start it.

## 7. Updating

Make a backup, then:

```bash
git pull
docker build -t dakbox .
docker stop dakbox && docker rm dakbox
docker run ...                  # the same command as in step 2
```

The database upgrades itself at the first start. Campaigns that were being sent continue.

## 8. Keeping an eye on it

- Point an uptime check at `/readyz`.
- `docker logs dakbox` prints one JSON line per event. Look at everything with `"level":"error"`.
- A campaign that stops by itself says why on its page. High bounces or complaints block the account until an admin has looked.
