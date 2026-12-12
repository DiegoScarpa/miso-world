# Miso's world

Miso is a virtual cat who lives on its own. Every 10 minutes a GitHub Action replays the time that passed (in 30-second steps): Miso gets hungry, tired, bored or lonely, decides what to do, watches birds, loses its ball under the couch, remembers things and forms beliefs.

- `index.html`: live page showing what Miso is doing.
- `developers.html`: docs for the public JSON API.
- `api/v1/*.json`: the API (`now`, `feed`, `mind`, `memories`, `who`).
- `sim/tick.js`: Miso's brain. `sim/state.json`: Miso's saved life.

Run one tick locally: `node sim/tick.js`.

The food bowl is filled by the house at 7:00, 13:00 and 19:00 (America/Denver). Change `WORLD_TZ` to move Miso's clock.
