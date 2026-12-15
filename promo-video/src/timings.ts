// v2 extended cut: scene timing synced to the measured voiceover
// (60.62s, en-IN-NeerjaNeural +18%). Boundaries are proportional to
// per-scene word counts of the final script (99 words total):
// hook 7, problem 8, tracks 9, modes 11, solo 10, onlineSocial 17,
// career 10, world 12, fair 9, cta 6.
export const FPS = 30;
export const VOICEOVER_SEC = 60.62;
export const TOTAL_FRAMES = 1827; // 60.9s: VOICEOVER_SEC * FPS (1819) + 8-frame tail pad

export interface SceneTiming {
  id: string;
  from: number;
  duration: number;
  subtitleA: string;
  subtitleB: string;
}

const totalSpeechFrames = Math.round(VOICEOVER_SEC * FPS); // 1819

const weights: Array<[string, number, string, string]> = [
  ['hook', 7, 'Same car. Same track.', 'Skill decides everything.'],
  ['problem', 8, 'Tired of racers that reward wallets,', 'not drivers?'],
  ['tracks', 9, 'Six circuits.', 'Coast · Canyon · Forest · Harbor · Ice · City.'],
  ['modes', 11, 'Eight modes: Circuit, Sprint, Stunt,', 'Survival, Elimination, Drift, Pursuit, Time Trial.'],
  ['solo', 10, 'Solo against five ruthless bots,', 'or chase your best time.'],
  ['onlineSocial', 17, 'Register free — private room code, race friends.', 'Parties, clubs, leaderboards, daily challenges.'],
  ['career', 10, 'XP ranks. Achievements. Second car.', 'Colours and decals in the garage.'],
  ['world', 12, 'Build your own tracks.', 'Rain, dusk, night. Five cameras incl. driver view.'],
  ['fair', 9, 'No ads. No pay-to-win.', 'Identical cars. Only skill wins.'],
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
