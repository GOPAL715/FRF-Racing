// Scene timing synced to the measured voiceover (30.19s, en-US-GuyNeural +30%).
// Boundaries are proportional to per-scene word counts of the final script:
// hook 7w, problem 8w, feature1 11w, feature2 9w, feature3 6w, cta 6w (47 total).
export const FPS = 30;
export const VOICEOVER_SEC = 30.19;
export const TOTAL_FRAMES = 912; // 30.4s: VOICEOVER_SEC * FPS (906) + 6-frame tail pad

export interface SceneTiming {
  id: string;
  from: number;
  duration: number;
  subtitleA: string;
  subtitleB: string;
}

const totalSpeechFrames = Math.round(VOICEOVER_SEC * FPS); // 906

const weights: Array<[string, number, string, string]> = [
  ['hook', 7, 'Same car. Same track.', 'Skill decides everything.'],
  ['problem', 8, 'Tired of racers that reward wallets,', 'not drivers?'],
  ['feature1', 11, 'Six circuits. Eight modes.', 'Drift. Pursuit. Survival. Versus five ruthless bots.'],
  ['feature2', 9, 'Register free. Race friends online.', 'Private rooms, parties, clubs.'],
  ['feature3', 6, 'No ads. No pay-to-win.', 'Identical cars.'],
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
