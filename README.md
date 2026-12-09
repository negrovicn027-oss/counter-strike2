# Mini CS 2

Browser multiplayer FPS prototype built with Three.js, Express and Socket.IO.

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000. Node.js 18 or newer is required.

## Railway deployment

1. Connect this repository to a Railway service.
2. Select branch `feat/cs2-menu-accounts-admin` (or merge it into your deployment branch first).
3. Add these Railway variables:
   - `AUTH_SECRET`: a unique random secret of at least 32 characters. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` and paste the OUTPUT, not the command.
   - `ADMIN_USERNAME`: initial administrator username.
   - `ADMIN_PASSWORD`: initial administrator password (at least 8 characters).
   - `DATA_DIR`: `/data`.
4. Add a Railway Volume to the service with mount path `/data`.
5. Deploy. The start command is `npm start`; Railway supplies `PORT`.

The first administrator is bootstrapped from the environment variables when the account does not already exist. There is no public admin registration endpoint. Passwords are stored as salted scrypt hashes. Session cookies are HttpOnly and Secure in production.

## Account and inventory notes

Account records are stored in `accounts.json` inside `DATA_DIR`. The JSON-file store is intended for a single running server instance with a persistent volume; it is not a multi-instance database. Back up the volume before changing storage or redeploying.

Players can equip only skins already present in their account inventory. Administrators can grant/revoke catalog skins and add test money from the admin panel.

## Current gameplay scope

The current weapon roster includes Glock-18, USP-S, P250, AK-47, M4A1-S, AWP and Desert Eagle. Freeze time is 10 seconds. This remains a prototype: authoritative movement/physics, lag compensation, server-side hitbox/aim verification, and production-grade matchmaking still need further work.

## Security

Never commit `AUTH_SECRET` or `ADMIN_PASSWORD` to Git. Use Railway Variables. If a secret is exposed, rotate it; changing `AUTH_SECRET` invalidates existing sessions.
