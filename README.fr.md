# NELVIS POSTE

Un petit service d'envoi d'e-mails pour ton propre serveur, avec la même API que Resend. Un seul fichier Node.js, SQLite, pas de tableau de bord.

[English version](README.md)

Ton code l'appelle, il garde les e-mails en file, et le relais SMTP de ton choix (Amazon SES, ton hébergeur, ton propre Postfix) les livre.

- **Même API que Resend** pour l'envoi : un e-mail, un lot, un envoi programmé, l'annulation, le statut. Le client officiel Resend pour Node.js fait partie des essais.
- **Nouveaux essais** après un refus temporaire, et arrêt des envois vers les adresses inexistantes.
- **Contacts, segments et campagnes** personnalisées, avec désinscription en un clic.
- **Réception** facultative : les e-mails de tes domaines sont gardés, transférés et envoyés à ton webhook, signés.

Il existe des projets plus complets, avec tableau de bord et équipes : useSend, Plunk, Postal, FreeResend. Celui-ci se lit en entier en une fois.

```sh
git clone https://github.com/elvisjunior73-rgb/nelvis-poste && cd nelvis-poste
./install.sh https://api-mail.exemple.com email-smtp.eu-west-1.amazonaws.com
```

Il faut Docker, un relais SMTP, et un serveur HTTPS devant (Caddy ou nginx). Les routes et les différences avec Resend sont dans la [version anglaise](README.md).

N'écris qu'à des personnes qui ont donné leur accord.

Licence [AGPL-3.0](LICENSE). [Gratuit et payant](COMMERCIAL.md).
