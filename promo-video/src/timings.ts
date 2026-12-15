// v3 45-second cut: scene timing synced to the measured voiceover
// (45.43s, en-IN-NeerjaNeural +27%). Boundaries are proportional to
// per-scene word counts of the final script (76 words total):
// hook 7, problem 4, tracks 4, modes 8, solo 9, onlineSocial 13,
// career 10, world 9, fair 6, cta 6.
export const FPS = 30;
export const VOICEOVER_SEC = 45.43;
export const TOTAL_FRAMES = 1371; // 45.7s: VOICEOVER_SEC * FPS (1363) + 8-frame tail pad

export interface SceneTiming {
  id: string;
  from: number;
  duration: number;
  subtitleA: string;
  subtitleB: string;
}

const totalSpeechFrames = Math.round(VOICEOVER_SEC * FPS); // 1363

const weights: Array<[string, number, string, string]> = [
  ['hook', 7, 'Same car. Same track.', 'Skill decides everything.'],
  ['problem', 4, 'Wallet-based racers?', 'Not here.'],
  ['tracks', 4, 'Six circuits to master.', 'Coast · Canyon · Forest · Harbor · Ice · City.'],
  ['modes', 8, 'Eight modes, from Circuit', 'to Time Trial ghosts.'],
  ['solo', 9, 'Solo against five ruthless bots,', 'or beat your ghost.'],
  ['onlineSocial', 13, 'Register free. Private room codes.', 'Race friends — parties, clubs, leaderboards.'],
  ['career', 10, 'XP, ranks, achievements,', 'a second car, decals in the garage.'],
  ['world', 9, 'Build tracks. Rain, dusk, night.', 'Five cameras, driver view.'],
  ['fair', 6, 'No ads. No pay-to-win.', 'Identical cars.'],
  ['cta', 6, 'Play free at frf-race.vercel.app.', 'FRF Race.'],
];

const totalWords = weights.reduce((s, w) => s + w[1], 0);
let cursor = 0;
export const SCENES: SceneTiming[] = weights.map(([id, words, subtitleA, subtitleB], i) => {
  const isLast = i === weights.length - 1;
  const duration = isLast
    ? totalSpeechFrames - cursor
    : Math.round((words / totalWords) * totalSpeechFrames);
  const scene: SceneTiming = { id, from: cursor, duration, subtitleA, subtitleB };
  cursor += duration;
  return scene;
});

export const sceneById = (id: string): SceneTiming =>
  SCENES.find((s) => s.id === id) as SceneTiming;
