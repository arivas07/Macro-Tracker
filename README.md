# MacTrack

A home-screen calorie tracker built for travel: estimate meals from a photo or a
description (with follow-up questions when it matters), log steps and workouts,
and see whether you're in a deficit or surplus each day. MacTrack calibrates
your maintenance calories against your real weight trend and predicts where
your weight is heading.

## How it works

- **Intake**: photo or description → Claude estimates each item's calories and
  macros, asks up to 3 quick questions when the answer would move the number a
  lot, and gives a likely range. Everything is editable before you log it.
  Manual entry and one-tap "recent foods" too.
- **Burn**: resting burn (Mifflin-St Jeor, or Katch-McArdle with body fat %) ×
  1.2, plus steps above a sedentary baseline, plus workouts (net METs: weights,
  incline walk via the ACSM walking equation, stairmaster, tennis match /
  training, and more). Steps during walks, stairs and tennis aren't counted twice.
- **Calibration**: over the last ~4 weeks it fits a line through your
  weigh-ins and compares the weight change the formula predicted with what
  actually happened (7,700 kcal ≈ 1 kg), then scales your maintenance up or
  down. Confidence grows with logged days. Days you mark "didn't log
  everything" and the day in progress are left out.
- **Trends**: weight trend (smoothed) + forecast, daily balance, eaten vs
  burned, and a goal date.
- **Apple Health**: an iPhone Shortcut posts steps (and optional weight) to
  `POST /api/sync` with a per-user key from the Me tab.
- Works offline for logging; entries sync when you're back online.

## Stack

Cloudflare Worker (`src/worker.js`) + static assets (`public/`) + D1
(`mactrack-db`). Vanilla JS PWA, no build step.

## Setup

1. Cloudflare → Workers & Pages → the `mactrack` Worker is deployed from this
   repo by Workers Builds on every push to `main`. Build settings: branch
   `main`, root directory empty (repo root), build command empty, deploy
   command `npx wrangler deploy`. If a build log says "Could not detect a
   directory containing static files", it built a commit without
   `wrangler.jsonc` (such as the first README-only commit) or the root
   directory points somewhere else.
2. Add the secret **ANTHROPIC_API_KEY** (Worker → Settings → Variables and
   Secrets → Add → type *Secret*). Without it, everything but AI estimates works.
3. Open the site, create your account. The first account is the owner; sign-ups
   then close (set a variable `ALLOW_SIGNUPS=true` to reopen them).

## Local development

```bash
npm install
npm run db:init:local
echo "ANTHROPIC_API_KEY=sk-ant-..." > .dev.vars
npm run dev
npm test
```
