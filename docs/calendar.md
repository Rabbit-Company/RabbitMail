# Calendar and CalDAV

RabbitMail includes a calendar in the web client and desktop app. It has month, week and day views. Phones show the month and day views.

## Events

Choose New event, or click an empty time in the week or day view. In the month view, click a day to see its events and click it again to add one. Click an event to see its details, edit it or delete it.

Events can repeat every day, every weekday, every week, every two weeks, every month or every year, with an optional last day. When you change or delete a repeating event, choose whether it applies to that one date or to the whole series. RabbitMail also shows and keeps other schedules made in another calendar app, such as the last Friday of each month. A few rare schedules it cannot calculate, such as hourly repeats, show only their first date.

Times follow the time zone of your device. An event created in another time zone keeps its own zone, so it stays correct when the clocks change.

## Calendars

Every calendar has its own colour. Click a calendar in the sidebar to hide or show its events. The choice is remembered in that browser.

To connect an existing calendar, choose the plus button beside Calendars and enter its CalDAV address, user name and password. Use the address of the calendar itself, which the provider shows in its settings. It must use public HTTPS. RabbitMail syncs the calendar when you connect it, when you press the sync button, and about every ten minutes while the server is running. Changes you make in RabbitMail are saved to the connected calendar. Events that RabbitMail cannot read are skipped, and the sync button reports how many.

## Other calendar apps

Each account has a RabbitMail calendar that other apps can use through CalDAV. Create an app password under Account and domain settings, then add a CalDAV account with the address shown there. The user name is the RabbitMail email address. App passwords and CalDAV access from other apps require a standard mailbox.

## Invitations

When an email contains an event, RabbitMail shows it above the message. Choose Add to calendar to save it. Adding the same invitation twice does not create a second event, and a newer version of the invitation updates the first one. RabbitMail does not send a reply to the organizer.

Only calendar data attached to the email is used. Dates in ordinary text are not turned into events.

## Privacy

Calendar events are stored in readable form on the RabbitMail server so that calendar apps can use them. This also applies to zero-access mailboxes, where mail itself stays encrypted. Passwords for connected calendars are encrypted on the server.
