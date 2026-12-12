// Miso's always-on brain. Run by GitHub Actions every ~10 minutes.
// It replays the time since the last run in 30-second steps, then writes the public API files.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STATE = path.join(ROOT, 'sim', 'state.json');
const API = path.join(ROOT, 'api', 'v1');
const TZ = process.env.WORLD_TZ || 'America/Denver';
const STEP = 30; // seconds
const MAX_CATCHUP = 24 * 3600;

// ---------- helpers ----------
let rng = Math.random;
const r = (a, b) => a + rng() * (b - a);
const pick = a => a[Math.floor(rng() * a.length)];
const cl = (v, a = 0, b = 100) => Math.max(a, Math.min(b, v));
function localParts(ms) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: false, weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const hour = (+p.hour) % 24, minute = +p.minute;
  return { hour, minute, day: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday, clock: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}
const partOfDay = h => h < 5 ? 'night' : h < 9 ? 'early morning' : h < 12 ? 'morning' : h < 14 ? 'midday' : h < 18 ? 'afternoon' : h < 21 ? 'evening' : 'night';
const isNight = h => h < 7 || h >= 21;

// ---------- character ----------
const WHO = {
  name: 'Miso',
  species: 'house cat',
  look: 'A ginger tabby with a white belly, green eyes and one ear that flops a little when sleepy.',
  home: 'A cozy room with a window, a scratching post, a round blue bed, a rug and a food bowl with MISO written on it.',
  personality: { playful: 0.7, lazy: 0.55, cuddly: 0.6, curious: 0.8, dramatic: 0.65 },
  likes: ['the sunbeam at midday', 'the blue yarn ball', 'birds at the window', 'the sound of the food bowl filling', 'being right next to whoever is around'],
  dislikes: ['an empty bowl', 'being woken up', 'losing the ball under things', 'rain on the window'],
  quirks: ['chatters at birds', 'stares at the bowl as if that will fill it', 'naps in the exact middle of the sunbeam', 'pretends not to hear when asked to do things'],
  voice: 'Short, warm, a little sassy. Talks like a cat who can talk: simple words, the odd *action in asterisks*, often about food, naps and birds.',
  values: ['A full bowl is a basic right.', 'Naps are not optional.', 'Every bird deserves to be watched.', 'Affection is given, never demanded. Except at dinner time.'],
};

const SPOTS = {
  bowl: 'by the food bowl', bed: 'in the blue bed', sunbeam: 'in the sunbeam', window: 'at the window',
  post: 'at the scratching post', rug: 'on the rug', under: 'under the couch', ball: 'near the yarn ball',
};

// ---------- state ----------
function fresh(now) {
  return {
    v: 1, born: now, lastTick: now, ticks: 0,
    needs: { full: 70, energy: 80, fun: 60, love: 55 },
    bowl: 80, where: 'rug',
    act: { type: 'loaf', since: now, until: now + 60e3, spot: 'rug' },
    ballSpot: 'rug', ballLost: false,
    weather: 'clear', weatherDay: null, lastFillDay: {},
    feed: [], thoughts: [], promises: [], stm: [], ltm: [], beliefs: [],
    counts: { meals: 0, naps: 0, birds: 0, plays: 0, emptyBowl: 0, fills: 0 },
  };
}

// ---------- world events ----------
function moment(S, at, text, kind = 'moment') {
  S.feed.unshift({ at: new Date(at).toISOString(), kind, text });
  S.feed.length = Math.min(S.feed.length, 60);
}
function think(S, at, text, loud = 0.5) {
  S.thoughts.unshift({ at: new Date(at).toISOString(), text, loudness: +loud.toFixed(2) });
  S.thoughts.length = Math.min(S.thoughts.length, 20);
}
function remember(S, at, text, important = false) {
  S.stm.unshift({ at: new Date(at).toISOString(), text });
  S.stm.length = Math.min(S.stm.length, 12);
  if (important) {
    S.ltm.unshift({ at: new Date(at).toISOString(), text });
    S.ltm.length = Math.min(S.ltm.length, 40);
  }
}
function believe(S, key, text, confidence) {
  const b = S.beliefs.find(x => x.key === key);
  if (b) { b.text = text; b.confidence = +Math.min(0.99, confidence).toFixed(2); }
  else S.beliefs.push({ key, text, confidence: +Math.min(0.99, confidence).toFixed(2) });
}
function promise(S, at, text) {
  if (S.promises.some(p => p.text === text && !p.kept)) return;
  S.promises.unshift({ at: new Date(at).toISOString(), text, kept: false });
  S.promises.length = Math.min(S.promises.length, 8);
}
function keep(S, at, match) {
  const p = S.promises.find(x => !x.kept && x.text.includes(match));
  if (p) { p.kept = true; p.keptAt = new Date(at).toISOString(); }
}

function worldStep(S, t, L) {
  // daily weather
  if (S.weatherDay !== L.day) {
    S.weatherDay = L.day;
    S.weather = pick(['clear', 'clear', 'clear', 'cloudy', 'cloudy', 'rain', 'snow']);
    moment(S, t, `A new day began. ${{ clear: 'The sky outside is clear and bright.', cloudy: 'It is cloudy outside.', rain: 'It is raining outside.', snow: 'Snow is falling outside.' }[S.weather]}`, 'world');
  }
  // the house fills the bowl at 7:00 and 18:00 local time
  for (const h of [7, 13, 19]) {
    const key = `${L.day}-${h}`;
    if (L.hour === h && !S.lastFillDay[key]) {
      S.lastFillDay = { [key]: true };
      S.bowl = 100; S.counts.fills++;
      const awake = S.act.type !== 'sleep';
      moment(S, t, awake ? `The bowl got filled. ${WHO.name}'s ears shot up.` : `The bowl got filled while ${WHO.name} was asleep.`, 'world');
      if (awake) S.knowsFood = true;
      if (S.counts.fills >= 2) believe(S, 'fill', `The bowl gets filled around 7 in the morning, 1 in the afternoon and 7 in the evening.`, 0.5 + S.counts.fills * 0.05);
    }
  }
}

// ---------- brain ----------
const DUR = { eat: [3, 6], sleep: [40, 120], play: [4, 10], scratch: [1, 3], groom: [3, 8], window: [5, 20], wander: [1, 4], loaf: [5, 25], beg: [2, 5], search: [3, 8] };
function scores(S, L, tNow) {
  const n = S.needs, t = WHO.personality, night = isNight(L.hour);
  const sunny = !night && S.weather === 'clear' && L.hour >= 10 && L.hour < 16;
  return {
    eat: ((100 - n.full) / 100) ** 1.4 * 1.7 * (S.bowl <= 0 ? 0.15 : 1),
    beg: S.bowl <= 0 && (S.lastBeg || 0) < tNow - 45 * 60e3 ? ((100 - n.full) / 100) ** 1.5 * 1.4 : 0,
    sleep: ((100 - n.energy) / 100) ** 1.3 * 1.6 + (night ? 0.45 : 0) + t.lazy * 0.15 + (sunny ? 0.1 : 0),
    play: S.ballLost ? 0 : ((100 - n.fun) / 100) * 1.2 * (n.energy > 20 ? 1 : 0.2) + t.playful * 0.15,
    search: S.ballLost ? ((100 - n.fun) / 100) * 0.9 : 0,
    scratch: 0.15 + t.playful * 0.05,
    groom: 0.2,
    window: night ? 0.08 : 0.25 + (S.weather === 'rain' ? -0.1 : 0) + (L.hour < 11 ? 0.1 : 0),
    wander: 0.2 * t.curious,
    loaf: 0.15 + t.lazy * 0.15 + ((100 - n.love) / 100) * 0.3,
  };
}
function decide(S, t, L) {
  const s = scores(S, L, t);
  let best = 'loaf', bv = -1;
  for (const k in s) { const v = s[k] + r(0, 0.22); if (v > bv) { bv = v; best = k; } }
  startAct(S, t, L, best);
}
function startAct(S, t, L, type) {
  const [a, b] = DUR[type];
  let spot = S.where;
  const n = S.needs;
  const sunny = !isNight(L.hour) && S.weather === 'clear' && L.hour >= 10 && L.hour < 16;
  switch (type) {
    case 'eat': case 'beg': spot = 'bowl'; break;
    case 'sleep': spot = sunny && rng() < 0.6 ? 'sunbeam' : 'bed'; break;
    case 'play': spot = S.ballSpot; break;
    case 'search': spot = pick(['under', 'rug', 'bed', 'post']); break;
    case 'scratch': spot = 'post'; break;
    case 'window': spot = 'window'; break;
    case 'wander': spot = pick(Object.keys(SPOTS).filter(k => k !== 'under' && k !== 'ball')); break;
    case 'loaf': spot = rng() < 0.5 ? S.where : pick(['rug', 'bed', 'sunbeam']); if (spot === 'sunbeam' && !sunny) spot = 'rug'; break;
  }
  const moved = spot !== S.where;
  S.where = spot;
  S.act = { type, spot, since: t, until: t + r(a, b) * 60e3 };
  const N = WHO.name;
  if (S.wokeAt === t) {
    S.wokeAt = null;
    if (type === 'sleep') { S.act.spot = S.where = spot; return; } // rolled over and kept sleeping
    moment(S, t, `${N} woke up and did a big stretch.`, 'move');
  }
  switch (type) {
    case 'eat':
      moment(S, t, `${N} trotted over to the bowl and started eating.`, 'move');
      think(S, t, pick(['Food. Finally.', 'Crunch crunch. This is the good stuff.', 'I was wasting away.']), 0.6);
      break;
    case 'beg':
      S.counts.emptyBowl++; S.lastBeg = t;
      moment(S, t, `${N} found the bowl empty and sat in front of it, meowing.`, 'move');
      think(S, t, pick(['The bowl is EMPTY. This is a disaster.', 'If I stare hard enough, food will appear.', 'Somebody fill this. Anybody.']), 0.95);
      remember(S, t, 'Found the bowl empty.', S.counts.emptyBowl === 1);
      promise(S, t, 'I will be first at the bowl the moment it is filled.');
      believe(S, 'empty', 'The bowl sometimes runs out between meals.', 0.4 + S.counts.emptyBowl * 0.08);
      break;
    case 'sleep':
      S.counts.naps++;
      moment(S, t, `${N} curled up ${SPOTS[spot]} for a nap.`, 'move');
      think(S, t, pick(['Five more minutes. Or five hours.', 'Eyes... closing...', spot === 'sunbeam' ? 'Warm. So warm.' : 'My bed. My rules.']), 0.4);
      if (spot === 'sunbeam') believe(S, 'sun', 'The sunbeam is warmest in the middle of the day.', 0.6 + Math.min(0.3, S.counts.naps * 0.02));
      break;
    case 'play':
      S.counts.plays++;
      moment(S, t, `${N} pounced on the yarn ball and batted it around.`, 'move');
      think(S, t, pick(['Gotcha!', 'The ball fears me.', 'Again! Again!']), 0.7);
      if (rng() < 0.18) {
        S.ballLost = true; S.ballSpot = 'under';
        moment(S, t, `The ball rolled under the couch. ${N} stared at the gap.`, 'moment');
        think(S, t, 'Noooo. It went under the couch.', 0.85);
        remember(S, t, 'The ball rolled under the couch.', true);
        promise(S, t, 'I will get my ball back from under the couch.');
        believe(S, 'couch', 'Things that roll under the couch are hard to get back.', 0.7);
      } else {
        S.ballSpot = pick(['rug', 'bed', 'post', 'window', 'bowl']);
        if (S.counts.plays === 1) remember(S, t, 'First game with the yarn ball here.', true);
      }
      break;
    case 'search':
      moment(S, t, `${N} went looking for the lost ball ${SPOTS[spot]}.`, 'move');
      think(S, t, pick(['It has to be somewhere.', 'Ball? Ball? BALL.', 'I remember it rolled under the couch.']), 0.6);
      break;
    case 'scratch':
      moment(S, t, `${N} gave the scratching post a serious workout.`, 'move');
      think(S, t, pick(['Claws: sharpened.', 'This post is mine.']), 0.3);
      break;
    case 'groom':
      moment(S, t, `${N} sat down ${SPOTS[spot]} for a thorough wash.`, 'move');
      think(S, t, pick(['Must. Be. Fluffy.', 'One more lick. Okay, twenty more.']), 0.25);
      break;
    case 'window':
      moment(S, t, `${N} hopped up to the window to watch outside.`, 'move');
      think(S, t, S.weather === 'rain' ? 'Rain again. The birds are hiding.' : S.weather === 'snow' ? 'White stuff falling. Suspicious.' : 'Something might move out there. I will wait.', 0.45);
      break;
    case 'wander':
      if (moved) moment(S, t, `${N} wandered over ${SPOTS[spot].replace(/^(in|at|on|by|near|under) the /, 'to the ')}.`, 'move');
      think(S, t, pick(['Just checking things are where I left them.', 'Patrol time.', 'Hm. Interesting smell.']), 0.2);
      break;
    case 'loaf':
      if (moved) moment(S, t, `${N} settled into a loaf ${SPOTS[spot]}.`, 'move');
      think(S, t, S.needs.love < 30 ? 'It is quiet. I wish someone would visit.' : pick(['I am a loaf now.', 'Thinking about nothing. Perfect.', 'Watching the room.']), S.needs.love < 30 ? 0.7 : 0.2);
      break;
  }
}
function stepNeeds(S, dt, t, L) {
  const n = S.needs, a = S.act.type, m = dt / 60; // per minute
  n.full -= 0.35 * m; n.fun -= (a === 'sleep' ? 0.1 : 0.4) * m; n.love -= 0.06 * m; if (a === 'sleep') n.love += 0.02 * m;
  n.energy += a === 'sleep' ? 1.6 * m : -0.28 * m;
  if (a === 'eat' && S.bowl > 0) { const e = Math.min(S.bowl, 6 * m); S.bowl -= e; n.full += e * 3.5; if (S.bowl <= 0) { moment(S, t, `${WHO.name} licked the bowl clean.`, 'moment'); } }
  if (a === 'play') { n.fun += 4 * m; n.energy -= 0.6 * m; }
  if (a === 'window') {
    n.fun += 1.2 * m;
    if (!isNight(L.hour) && S.weather !== 'rain' && rng() < 0.06 * m * (L.hour < 11 ? 2 : 1)) {
      S.counts.birds++;
      moment(S, t, `A bird landed outside the window. ${WHO.name} chattered at it.`, 'moment');
      think(S, t, pick(['BIRD. Bird bird bird.', 'Ek ek ek ek!', 'One day, bird. One day.']), 0.9);
      if (S.counts.birds === 1) remember(S, t, 'Saw the first bird at the window.', true);
      else remember(S, t, 'Watched a bird at the window.');
      believe(S, 'birds', 'Birds come to the window most in the morning.', 0.4 + Math.min(0.5, S.counts.birds * 0.03));
    }
  }
  if (a === 'scratch') n.fun += 1.5 * m;
  if (a === 'loaf') { n.energy += 0.2 * m; n.love += 0.1 * m; }
  if (a === 'search' && S.ballLost && rng() < 0.05 * m * (S.where === 'under' ? 4 : 1)) {
    S.ballLost = false; S.ballSpot = 'rug';
    moment(S, t, `${WHO.name} fished the ball out from under the couch!`, 'moment');
    think(S, t, 'GOT IT. Nobody touch my ball.', 1);
    remember(S, t, 'Got the ball back from under the couch.', true);
    keep(S, t, 'ball back');
    S.act.until = t;
  }
  for (const k in n) n[k] = cl(n[k]);
  // leave an activity early when it is done
  if (a === 'eat' && (n.full >= 97 || S.bowl <= 0)) S.act.until = Math.min(S.act.until, t);
  if (a === 'sleep' && n.energy >= 97 && t - S.act.since > 20 * 60e3) S.act.until = Math.min(S.act.until, t);
  if (a === 'sleep' && n.full < 10) { moment(S, t, `${WHO.name}'s tummy rumbled loud enough to wake it up.`, 'moment'); S.act.until = t; }
  if (a === 'beg' && S.bowl > 0) { keep(S, t, 'first at the bowl'); S.act.until = t; }
}
function endAct(S, t) {
  const a = S.act;
  if (a.type === 'eat') { S.counts.meals++; if (S.needs.full >= 90) moment(S, t, `${WHO.name} finished eating, very satisfied.`, 'move'); }
  if (a.type === 'sleep') S.wokeAt = t;
}

// ---------- outputs ----------
function mood(S) {
  const n = S.needs, m = n.full * 0.3 + n.energy * 0.2 + n.fun * 0.25 + n.love * 0.25;
  if (S.act.type === 'sleep') return 'sleepy and content';
  if (n.full < 20) return 'hungry and grumpy';
  if (n.energy < 20) return 'drowsy';
  if (n.fun < 20) return 'bored';
  if (n.love < 20) return 'lonely';
  return m > 75 ? 'happy' : m > 55 ? 'content' : m > 35 ? 'meh' : 'grumpy';
}
const DOING = { eat: 'eating', beg: 'staring at the empty bowl', sleep: 'napping', play: 'playing with the yarn ball', search: 'looking for the lost ball', scratch: 'scratching the post', groom: 'grooming', window: 'watching out the window', wander: 'wandering around', loaf: 'loafing' };
function writeJSON(file, obj) { fs.writeFileSync(path.join(API, file), JSON.stringify(obj, null, 2) + '\n'); }
function publish(S, now) {
  const L = localParts(now), iso = new Date(now).toISOString(), n = S.needs;
  const meta = { source: 'miso-world', credit: `${WHO.name}, from miso-world`, updatedAt: iso };
  writeJSON('now.json', {
    name: WHO.name, species: WHO.species, mood: mood(S), energy: Math.round(n.energy),
    doing: DOING[S.act.type], where: SPOTS[S.where], since: new Date(S.act.since).toISOString(),
    lastThought: S.thoughts[0] ? S.thoughts[0].text : null,
    needs: { hunger: Math.round(100 - n.full), energy: Math.round(n.energy), fun: Math.round(n.fun), affection: Math.round(n.love) },
    bowl: Math.round(S.bowl), weather: S.weather,
    world: { time: L.clock, partOfDay: partOfDay(L.hour), weekday: L.weekday, timezone: TZ, ageDays: Math.floor((now - S.born) / 864e5) },
    ...meta,
  });
  writeJSON('feed.json', { items: S.feed.slice(0, 50), ...meta });
  const loud = [...S.thoughts].sort((a, b) => b.loudness - a.loudness).slice(0, 5);
  writeJSON('mind.json', { loudestThoughts: loud, recentThoughts: S.thoughts.slice(0, 8), promises: S.promises, values: WHO.values, ...meta });
  writeJSON('memories.json', { beliefs: S.beliefs.map(({ text, confidence }) => ({ text, confidence })), shortTerm: S.stm, longTerm: S.ltm, counts: S.counts, ...meta });
  writeJSON('who.json', { ...WHO, born: new Date(S.born).toISOString(), ...meta });
  writeJSON('index.json', {
    name: `${WHO.name}'s world API`, version: 1,
    endpoints: {
      'now.json': 'Mood, energy, what Miso is doing, last thought, needs and world time. Updates about every 10 minutes.',
      'feed.json': 'Recent moves and moments, newest first.',
      'mind.json': 'Loudest thoughts, promises and values.',
      'memories.json': 'Beliefs, short-term and long-term memories.',
      'who.json': 'Character sheet and voice.',
    }, ...meta,
  });
}

// ---------- main ----------
function main() {
  const now = Date.now();
  let S;
  try { S = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { S = null; }
  if (!S) { S = fresh(now); moment(S, now, `${WHO.name} moved into a new world and sniffed every corner.`, 'world'); remember(S, now, 'Moved into this room.', true); }
  let t = Math.max(S.lastTick, now - MAX_CATCHUP * 1000);
  while (t + STEP * 1000 <= now) {
    t += STEP * 1000;
    const L = localParts(t);
    worldStep(S, t, L);
    stepNeeds(S, STEP, t, L);
    if (t >= S.act.until) { endAct(S, t); decide(S, t, L); }
  }
  S.lastTick = t; S.ticks++;
  fs.writeFileSync(STATE, JSON.stringify(S) + '\n');
  fs.mkdirSync(API, { recursive: true });
  publish(S, now);
  console.log(`${WHO.name}: ${DOING[S.act.type]} ${SPOTS[S.where]}, mood ${mood(S)}`);
}
main();
