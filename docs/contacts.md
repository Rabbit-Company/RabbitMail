# Contacts and CardDAV

RabbitMail keeps an address book for each account. Choose Contacts in the sidebar to see it.

## Contacts

Choose New contact and enter a name, email addresses, phone numbers, a company and notes. Put each address and number on its own line. A contact needs at least a name, an email address, a phone number or a company. Search above the list finds contacts by any of these fields. The buttons on each contact write a message to its first address, edit it or delete it.

To save the sender of a message, open the message, choose More actions and then Add to contacts. If the sender is already saved, the same menu shows Edit contact.

When you type in the To, Cc and Bcc fields of a new message, saved contacts are suggested first, together with people you have written to or received mail from.

An address book holds up to 5,000 contacts.

## Mail servers without RabbitMail

When the Android or desktop app is connected straight to a mail server, Contacts shows the address books of the CardDAV server connected under Settings, Account, Calendars and contacts, as described in [calendar.md](calendar.md). New contacts are saved to the first address book, and edits keep the fields RabbitMail does not show. A change made on the server in the meantime is reloaded instead of overwritten.

An account that uses JMAP needs no contacts server when its mail server offers contacts over JMAP, as RabbitMail, Stalwart and Fastmail do. Contacts then shows the address book of the account as soon as it is signed in, and Settings names JMAP as the source. New contacts are saved to the default address book. An edit changes only the fields that were edited, so labels, postal addresses, pictures and everything else on the contact stay as they were. The app keeps an encrypted copy on the device, which opens the address book without a connection and lets a later look ask the server only for what changed. A CardDAV server connected in Settings takes the place of the JMAP address book while it is connected.

## Other contacts apps

Phones and other apps can use the address book through CardDAV. Create an app password under Account and domain settings, then add a CardDAV account in the other app with the address shown there. The address has the form `https://mail.example.com/carddav/addressbooks/<account id>/default/`, and apps that look up the address on their own can start from `https://mail.example.com/.well-known/carddav`. The user name is the RabbitMail email address. App passwords and CardDAV access from other apps require a standard mailbox and HTTPS.

Apps that speak JMAP reach the same address book at `https://mail.example.com/.well-known/jmap` with the same email address and app password, when the administrator has turned JMAP on. [mailboxes.md](mailboxes.md) describes it.

Changes made in another app show up in RabbitMail, and changes made in RabbitMail reach the other app at its next sync. RabbitMail shows and edits the name, email addresses, phone numbers, company and notes of a contact. Everything else another app stores in a contact, such as a birthday, a postal address or a photo, is kept when you edit the contact in RabbitMail.

Contacts are stored as vCard 3.0, the form that contacts apps on phones read best. A contact written over JMAP is converted by the rules of RFC 9555, and details that vCard has no place for are kept beside it, so the contact reads back over JMAP exactly as it was written. A contact from a CardDAV app is left as that app wrote it, including its own labels and fields.

## Privacy

Contacts are stored in readable form on the RabbitMail server so that contacts apps can use them. This also applies to zero-access mailboxes, where mail itself stays encrypted.
