# Security

Please do not open a public issue for a vulnerability. Write to contact@nelvis-france.com with the steps to reproduce it.

What the project defends against: open relaying, files of the server read through the API, header injection, forged unsubscribe links, unsigned webhooks.

What is up to you: HTTPS in front of the service, secret keys, the SPF, DKIM and DMARC records of your domain, and a relay you trust.
