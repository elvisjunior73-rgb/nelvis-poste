# NELVIS POSTE

A small e-mail sending service for your own server, with the same API as Resend. One Node.js file, SQLite, no Redis, no admin panel.

[Version française](README.fr.md)

Your code calls it, it keeps the e-mails in a queue, and an SMTP relay you choose (Amazon SES, your provider, your own Postfix) delivers them.

## What it does

- **Same API as Resend** for sending: one e-mail, a batch, a scheduled e-mail, cancel, read the status. The official Resend client for Node.js is part of the tests.
- **Retries** after a temporary refusal, and stops writing to addresses that do not exist.
- **Contacts, segments and broadcasts**, personalised, with a one-click unsubscribe link in each e-mail.
- **Receiving** (optional): mail for your domains is stored, forwarded, and sent to your webhook with a signature.

## Is it for you?

Yes if you want something you can read in one sitting. Several larger projects exist, with dashboards, teams and templates: useSend, Plunk, Postal, FreeResend. Choose them if you need that.

## Install

You need Docker and an SMTP relay.

```sh
git clone https://github.com/elvisjunior73-rgb/nelvis-poste && cd nelvis-poste
./install.sh https://mail-api.example.com email-smtp.eu-west-1.amazonaws.com
```

The script prints your API key and listens on `127.0.0.1:3025`. Put an HTTPS reverse proxy in front.

## Use

With the Resend client, change the address and nothing else:

```sh
export RESEND_BASE_URL=https://mail-api.example.com RESEND_API_KEY=poste_...
```

```js
const { data, error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
  from: 'Shop <shop@example.com>', to: 'ana@example.com', subject: 'Your order is ready', html: '<p>See you soon.</p>',
});
```

| Route | |
| --- | --- |
| `POST /emails`, `POST /emails/batch` | Send. `Idempotency-Key` avoids sending twice |
| `GET /emails`, `GET /emails/:id`, `POST /emails/:id/cancel` | Follow, cancel |
| `/contacts`, `/contacts/import`, `/segments`, `/broadcasts` | Lists and broadcasts |
| `/suppressions` | Addresses never written to again |
| `/received`, `/received/:id` | Received mail |
| `/stats`, `/health` | Counters, state |

Webhooks carry `X-Poste-Signature`: the HMAC-SHA256 of the body, in hexadecimal, with your first API key.

## Differences from Resend

- `last_event` is `sent` once the relay has accepted the e-mail. Delivery, opens and clicks are not tracked.
- Attachments: send the file in `content`. `path` is refused, because it would make the server read files for the caller.
- Domains, templates and audiences of the Resend API do not exist here. Contacts and broadcasts have their own, simpler routes.
- Every key has full access.

This project is not affiliated with Resend and contains none of its code.

## Good manners

Write only to people who agreed. Your relay will close your account otherwise, and the law of many countries requires it.

Licence: [AGPL-3.0](LICENSE). [Free and paid](COMMERCIAL.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
