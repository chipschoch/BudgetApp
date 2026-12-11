# Envelope Budget (Angular front end)

Angular 20 front end for the envelope budgeting API (Node, Express, PostgreSQL),
built with Angular Material (Material 3 theme, light/dark follows the OS).
Standalone components, signals, and the built-in control flow (`@if`, `@for`).

## Run it

```bash
npm install
npm start          # http://localhost:4300
```

The dev server proxies `/api` to `http://localhost:3000` (see `proxy.conf.json`),
so start the backend first:

```bash
DATABASE_URL=postgres://user:pass@localhost:5432/budget npx tsx src/index.ts
```

To point at a different backend, edit `proxy.conf.json`. For a production
build (`npm run build`), serve `dist/budget-app/browser` from the same origin
as the API, or put a reverse proxy in front of both.

## Where things are

```
src/app/
  core/
    api.service.ts            ALL backend calls live here (one class, grouped by resource)
    api.models.ts             TypeScript types for every request and response
    api-error.interceptor.ts  turns HTTP failures into ApiError with the server's message
    ui.service.ts             snackbar messages and confirm dialogs (wraps Material)
    money.ts                  cents <-> dollars (no floating-point math on money)
    dates.ts                  month and date helpers
  shared/
    add-transaction.ts        the add form: purchase/refund (with splits), deposit, transfer
    confirm-dialog.ts         the "Are you sure?" dialog used for deletes
  pages/
    transactions/             "Add transaction" page: pick an account, then add
    budget/                   month view: funding progress, envelope moves
    plan/                     edit a month's plan (budgets, Misc, apply forward)
    accounts/                 list, create, rename, close/reopen
    register/                 an account's transactions, with the add form above the list
    categories/               list, create, rename, activate/deactivate
```

Components never use `HttpClient`. To add or change an endpoint, edit
`api.service.ts` and `api.models.ts`.

## Theme and fonts

The Material theme is in `src/styles.scss` (`mat.theme`); change the `primary` and
`tertiary` palettes there to recolor the app. Roboto and the Material Icons font are
loaded from Google Fonts in `src/index.html`, so the first load needs internet access.
To self-host them instead, install `@fontsource/roboto` and `material-icons` and import
them in `styles.scss`.

## Notes

- Money is integer cents end to end; amounts are typed as dollars in forms and
  converted with `parseDollars`.
- `strictTemplates` is off in `tsconfig.json`. Turn it on once you've done a
  first build if you want template type checking.
- `ApiService` already has methods for editing purchases, deposits, transfers
  and envelope moves (`update*`); the screens don't use them yet.
