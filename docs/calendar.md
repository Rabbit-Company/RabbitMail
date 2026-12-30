# Calendar and CalDAV

RabbitMail includes a calendar in the web client and desktop app. It has month, week and day views. Phones show the month and day views.

## Events

Choose New event, or click an empty time in the week or day view. In the month view, click a day to see its events and click it again to add one. Click an event to see its details, edit it or delete it.

Events can repeat every day, every weekday, every week, every two weeks, every month or every year, with an optional last day. When you change or delete a repeating event, choose whether it applies to that one date or to the whole series. RabbitMail also shows and keeps other schedules made in another calendar app, such as the last Friday of each month. A few rare schedules it cannot calculate, such as hourly repeats, show only their first date.

Times follow the time zone of your device. An event created in another time zone keeps its own zone, so it stays correct when the clocks change.

### Guests

Type email addresses under Guests to invite people to an event. When you save, RabbitMail emails every guest an invitation that Gmail, Outlook, Apple Mail, Thunderbird and other mail apps with a calendar understand. The mail is sent from the address of your mailbox and a copy is kept in Sent. An event can have up to 100 guests.

Guests hear about later changes by email as well. A new title, place or note sends an updated invitation and keeps the answers you already have. A new time or repeat schedule asks every guest to answer again. A guest you remove is told that the event is cancelled, and deleting the event or one date of a repeating event tells everybody. Deleting one date keeps the answers for the other dates. Nothing is mailed for an event that is already over.

The event and the mail belong together. If the mail cannot be sent, a new event is not saved and a change or deletion is undone, so your calendar never shows something the guests were not told.

Answers come back as email. When you open one, RabbitMail marks it on the event, and the event lists every guest as Accepted, Maybe, Declined or No answer yet. An answer is recorded only when it was sent from the address of a guest of that event, belongs to its current time and is newer than the answer already recorded. An answer from another address offers Record answer, so you decide. An answer that failed the sender checks of the mail server is handled the same way.

Guests are offered on the calendars of your mailbox, and in the Android and desktop apps on the calendars of the account you connected. On a calendar of another server RabbitMail marks the guests as already invited, so that the server does not mail them a second time. Only the organizer can change the guest list, and a single date of a repeating event cannot have guests of its own. Shared mailboxes and mailboxes that cannot send mail have no Guests field.

## Calendars

Every calendar has its own colour. Click a calendar in the sidebar to hide or show its events. The choice is remembered in that browser.

To connect an existing calendar, choose the plus button beside Calendars and enter its CalDAV address, user name and password. Use the address of the calendar itself, which the provider shows in its settings. It must use public HTTPS. RabbitMail syncs the calendar when you connect it, when you press the sync button, and about every ten minutes while the server is running. Changes you make in RabbitMail are saved to the connected calendar. Events that RabbitMail cannot read are skipped, and the sync button reports how many.

## Mail servers without RabbitMail

When the Android or desktop app is connected straight to a mail server, as described in [mailboxes.md](mailboxes.md), Calendar shows the calendars of a CalDAV server instead. Connect it under Settings, Account, Calendars and contacts, or with the plus button beside Calendars. RabbitMail looks for the calendar and contacts addresses on the mail server on its own, through `/.well-known/caldav` and `/.well-known/carddav`, and knows Fastmail, iCloud and mailbox.org. Enter the server address from the provider's settings when that fails. The password can stay empty to reuse the mail password, which the app sends only to the mail server itself and to the calendar servers of those known providers. Other calendar servers need their own password. Google and Microsoft accounts do not offer CalDAV with their sign-in.

Every calendar on the server appears in the sidebar, and calendars that hold only tasks are left out. RabbitMail syncs them when Calendar opens and every two minutes while it stays open, and fetches only events whose version changed. Events are edited on the server right away. When an event changed on the server in the meantime, RabbitMail reloads it instead of overwriting it. The copy on the device is encrypted like the mail cache. The cross beside a calendar hides it on this device, and Disconnect under Settings forgets the server.

An account that uses JMAP needs no calendar server when its mail server offers calendars over JMAP, as RabbitMail and Stalwart do. Calendar then shows the calendars of the account as soon as it is signed in, with the default calendar first, and Settings names JMAP as the source. A new event goes to the calendar chosen in the event window. An edit changes only what was edited, so guests, reminders, attachments and everything else on the event stay as they were. Changes made elsewhere show up within a second while Calendar is open. The app keeps an encrypted copy on the device, which opens the calendar without a connection and lets a later look ask the server only for what changed. A CalDAV server connected in Settings takes the place of the JMAP calendars while it is connected.

## Other calendar apps

Each account has a RabbitMail calendar that other apps can use through CalDAV. Create an app password under Account and domain settings, then add a CalDAV account with the address shown there. The user name is the RabbitMail email address. App passwords and CalDAV access from other apps require a standard mailbox.

### JMAP

Apps that speak JMAP reach the calendars at `https://mail.example.com/.well-known/jmap` with the same email address and app password, when the administrator has turned JMAP on. RabbitMail follows the JMAP calendars draft of the IETF with JSCalendar 2.0 events. The draft is not finished, so an app written for an older version of it may need an update.

A JMAP app can add calendars beside the one every mailbox starts with, up to 100 for a mailbox. They show up in the web client, and CalDAV apps find each of them in the calendar list of the account. The first calendar cannot be removed. An event belongs to one calendar, and a mailbox holds one event for each event id, so adding the same invitation twice is refused. A single event can take up to 1 MB with its attachments, and a search that expands repeating events can cover up to 366 days.

Events are stored as iCalendar, the form CalDAV apps read. An event written over JMAP is converted by the rules of the JSCalendar to iCalendar draft, and details that iCalendar has no place for are kept beside it, so the event reads back over JMAP as it was written. An event from a CalDAV app is left as that app wrote it, including its own fields.

### Reminders

A reminder on an event, whether a JMAP app or a CalDAV app set it, is acted on by the server. A reminder that asks for an email arrives in the inbox of the mailbox with the title, time and place of the event. Every reminder is also announced to JMAP apps that listen for it, so they can show a notice at the right moment. A calendar can carry its own reminders for events that ask for the default ones. Dismissed reminders and reminders of cancelled events stay quiet, and so does a reminder that is more than an hour late because the server was not running. Reminders of calendars the mailbox is not subscribed to are skipped.

### Invitations from other apps

A JMAP app can ask RabbitMail to tell the other people about a change. For an event of the mailbox it then mails an invitation to every guest when the event is created or stops being a draft, an update when its time, place or guest list changes, and a cancellation to a guest who was removed and to everybody when the event or one of its dates is deleted. Changes that only concern the owner, such as the colour or a reminder, are not mailed. When guests are hidden from each other, each guest receives a copy that names only that guest. For an invitation from somebody else it mails the answer to the organizer when the mailbox accepts, declines or answers maybe, and a decline when an accepted event is deleted. These messages are sent like any other mail of the mailbox, so they are signed, queued and counted against the send allowance, and they need `RABBITMAIL_SMTP_OUTBOUND_ENABLED=true`. An event with a guest who has no email address is refused when the app asked for mail, and nothing is saved when the server cannot send.

## Invitations

When an email invites you to an event, RabbitMail shows the event above the message with Accept, Maybe and Decline. Accept and Maybe save the event to your calendar and email your answer to the organizer. Decline emails the answer and removes the event if it was in your calendar. You can change your answer later from the same email or from the event in the calendar, under Your answer. Deleting an accepted event tells the organizer that you declined. If the answer cannot be mailed, your calendar stays as it was.

When the organizer moves the event, the new invitation asks you to answer again. When only details such as the title or the place changed, choose Update calendar to take them over and keep your answer. When the organizer cancels the event or one of its dates, the email says so and Remove from calendar deletes it. An invitation or a cancellation never changes your calendar by itself. An older invitation cannot overwrite a newer version in your calendar, a cancellation is accepted only from the organizer named on your event, and an invitation that reuses the id of an event from a different organizer is refused. A message that failed the sender checks of the mail server says so next to the button.

An email with an event that does not name you as a guest shows Add to calendar. Adding the same event twice does not create a second one. The same goes for shared mailboxes and mailboxes that cannot send mail, where an answer could not be delivered.

Only calendar data attached to the email is used. Dates in ordinary text are not turned into events.

## Privacy

Invitations, updates, cancellations and answers are ordinary mail, because the calendar apps of the other people have to read them. They are not encrypted with OpenPGP or S/MIME, even when you have a key for the recipient.

Calendar events are stored in readable form on the RabbitMail server so that calendar apps can use them. This also applies to zero-access mailboxes, where mail itself stays encrypted. Passwords for connected calendars are encrypted on the server.
