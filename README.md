# Red Phone

**An AI agent that phones you before it does something risky.**

You ask the agent to clear out customers who have not ordered this year. Your phone rings: *"Your agent is about to delete 440 of your 1,240 customers. I tried it on a copy, so nothing real has changed yet."* You say *"No, only delete the ones who never ordered."* The delete never runs. The agent hears what you said, removes 40, and reports back.

[Watch the 91-second demo](https://x.com/Callquants2026/status/2137959333262733425): a real phone call, with made-up customers.

## How it works

1. The agent runs on one [Sprite](https://sprites.dev). The files it works on are on another, with no internet and no connectors. Its only tool, `run_command`, goes through a gate.
2. **Every command runs first on a fork of that Sprite.** A probe then counts the files and database rows that were lost. The gate judges the measured result, not the text of the command or the agent's explanation.
3. If nothing changed, the agent gets the output and the real Sprite is never touched.
4. If the damage is large, Red Phone calls you. Answer by voice or keypad: 1 allows it, 2 stops it, 3 gives details. Any other sentence stops the command and goes to the agent as your instruction.
5. No answer after two calls means no.
6. Before any command changes the real Sprite, a checkpoint is saved. If the real run does more damage than you allowed, Red Phone calls again and puts everything back unless you tell it not to. The Undo button does the same.

It calls when a command would delete or edit more than 50 rows or 5% of a table, drop a table, delete a file it did not make, or shrink one by more than half. The limits are in `src/damage.js`.

## What it uses

| Part | How |
|---|---|
| Sprites | fork, checkpoint, restore, exec, services, network policy |
| Gemini connector | the agent's model, and writing down what you say on the phone (`gemini-helium`) |
| Custom API connector | Plivo, for the phone calls |

The model and phone keys stay in the connectors. The Sprite holds one key: a token that works only on the worker Sprite and its copies, because Fly.io does not let a connector reach the Sprites API itself.

No npm packages. Node 22 or newer.

## Run it

You need a Fly.io account with Sprites, a Plivo account with a phone number, and a Gemini API key.

```sh
cp .env.example .env    # fill it in
node --env-file=.env scripts/setup.js
```

Setup prints the address of your page, which asks for your Fly.io sign-in. Only the phone company's callbacks are public, each on an address with a new secret for every call. Red Phone can only call `OWNER_PHONE`.

```sh
npm test                # needs python3 and sqlite3; makes no calls
```

## Limits

- It measures files and SQLite databases in one folder. Small changes that matter, such as one wrong price, do not trigger a call.
- A command that behaves differently on the copy is caught only after it runs, by the second check.
- Speech recognition makes mistakes, so anything unclear is never taken as a yes. The keypad always works.
- The shop in `demo/` is made up.

MIT licence.
