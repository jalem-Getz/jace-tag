# Jace Tag 🏃💨

A real-time, multiplayer tag game you host on **Cloudflare**. One person hosts and
gets a 4-letter code; friends open the same website, type the code, and join.
Works on phones (touch joystick) and computers (WASD / arrow keys). Up to **8 players**.

Built as a sibling to *Jace Cart Grand Prix* — same chunky arcade look.

## Game modes (the host picks before each round)
- **Classic** – One player is IT. Tag someone to pass it on. Win by spending the *least* time as IT.
- **Freeze** – Taggers freeze runners on touch. A free runner can unfreeze a frozen friend. Survive the timer.
- **Zombie** – One zombie starts; tagged players turn into zombies. Be the last human standing.

## Power-ups (grab them on the field)
- **» Boost** – run faster (~3.5s)
- **◎ Ghost** – nearly invisible to everyone else (~4.5s)
- **✦ Shield** – can't be tagged/frozen/infected (~5s)

---

## Deploy it to Cloudflare (free)

Durable Objects with the SQLite backend run on the **free Workers plan**, so this can
be public at no cost within generous limits (~100K requests/day).

You'll need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and
[Node.js](https://nodejs.org) 18+.

```bash
# from inside this folder
npm install

# log in (opens a browser window for you to authorize)
npx wrangler login

# try it locally first — open the printed http://localhost:8787
npm run dev

# publish it to the world
npm run deploy
```

After `deploy`, Wrangler prints your live URL, e.g.
`https://jace-tag.<your-subdomain>.workers.dev`. Share that link — that's where
everyone hosts and joins. (Open it, set name/color/character, then **Host a new game**
to get the code.)

> First deploy only: if Wrangler asks to enable Durable Objects / create the
> namespace, say yes. That's the `GameRoom` migration in `wrangler.jsonc`.

### Want a custom domain (like jacetag.com)?
Buy/transfer the domain into Cloudflare, then add a route in the dashboard
(Workers & Pages → your Worker → Settings → Domains & Routes). Optional — the free
`workers.dev` link works fine.

---

## Files
- `public/index.html` – the whole game client (setup, lobby, gameplay, results).
- `src/index.js` – the Worker + the `GameRoom` Durable Object (authoritative game server).
- `wrangler.jsonc` – Cloudflare config (assets + Durable Object binding + migration).

## Tuning (easy knobs)
All in `src/index.js` near the top:
- `MAX_PLAYERS` – player cap (default 8).
- `BASE_SPEED` – how fast everyone moves.
- `TAG_DIST` – how close you must be to tag.
- `TAGBACK_MS` – no-instant-tag-back window in Classic.
- `POWERUP_DUR` / `POWERUP_RESPAWN_MS` – power-up timing.
- `OBSTACLES` / `SPAWN_POINTS` – arena layout.

Add a new avatar shape: extend the `shape` switch in `drawAvatar()` in
`public/index.html` and bump `AVATAR_NAMES`.
