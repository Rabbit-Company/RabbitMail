# Contacts and CardDAV

RabbitMail keeps an address book for each account. Choose Contacts in the sidebar to see it.

## Contacts

Choose New contact and enter a name, email addresses, phone numbers, a company and notes. Put each address and number on its own line. A contact needs at least a name, an email address, a phone number or a company. Search above the list finds contacts by any of these fields. The buttons on each contact write a message to its first address, edit it or delete it.

To save the sender of a message, open the message, choose More actions and then Add to contacts. If the sender is already saved, the same menu shows Edit contact.

When you type in the To, Cc and Bcc fields of a new message, saved contacts are suggested first, together with people you have written to or received mail from.

An address book holds up to 5,000 contacts.

## Mail servers without RabbitMail

When the Android or desktop app is connected straight to a mail server, Contacts shows the address books of the CardDAV server connected under Settings, Account, Calendars and contacts, as described in [calendar.md](calendar.md). New contacts are saved to the first address book, and edits keep the fields RabbitMail does not show. A change made on the server in the meantime is reloaded instead of overwritten.

## Other contacts apps

Phones and other apps can use the address book through CardDAV. Create an app password under Account and domain settings, then add a CardDAV account in the other app with the address shown there. The address has the form `https://mail.example.com/carddav/addressbooks/<account id>/default/`, and apps that look up the address on their own can start from `https://mail.example.com/.well-known/carddav`. The user name is the RabbitMail email address. App passwords and CardDAV access from other apps require a standard mailbox and HTTPS.

Changes made in another app show up in RabbitMail, and changes made in RabbitMail reach the other app at its next sync. RabbitMail shows and edits the name, email addresses, phone numbers, company and notes of a contact. Everything else another app stores in a contact, such as a birthday, a postal address or a photo, is kept when you edit the contact in RabbitMail.

## Privacy

Contacts are stored in readable form on the RabbitMail server so that contacts apps can use them. This also applies to zero-access mailboxes, where mail itself stays encrypted.
