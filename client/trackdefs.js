// Shared client data extracted from game.js (V3 audit, Phase 2 lite).
// TRACK_DEFS layouts MUST match server/track.js TRACK_DEFS — the authoritative
// race server simulates these exact circuits. Points are [x,z] metres.

export const CAR_COLORS = [0xff8c1a, 0x2e7bff, 0xff2e4d, 0x2ee66b, 0xffd23f, 0xb44dff, 0x22d3ee, 0xf5f5f5, 0x15171f, 0xff6ec7];
export const BOT_NAMES = ['Vex', 'Nova', 'Blaze', 'Riko', 'Talon']; // 5 bots fill a solo race; multiplayer races have no bots

export const TRACK_DEFS = [
  { id: 'coast', name: 'Coast Circuit', palette: { sky: 0x8ec9ee, fog: [140, 420], ground: 0x5da244, sun: 0xfff2d9, sunI: 2.4, hemiI: 0.95 }, points: [[0, 120], [55, 95], [95, 70], [110, 15], [85, -35], [95, -85], [45, -115], [-10, -95], [-55, -120], [-100, -80], [-85, -20], [-110, 40], [-70, 95], [-30, 115]] },
  { id: 'canyon', name: 'Canyon GP', palette: { sky: 0xf2b879, fog: [120, 380], ground: 0xb0854f, sun: 0xffd9a0, sunI: 2.6, hemiI: 0.85 }, points: [[0, 120], [45, 105], [80, 115], [95, 75], [60, 55], [85, 20], [95, -25], [55, -40], [75, -80], [40, -70], [45, -110], [-5, -95], [-40, -115], [-75, -85], [-55, -45], [-85, -15], [-60, 25], [-90, 60], [-55, 95], [-20, 110]] },
  { id: 'forest', name: 'Forest Ring', palette: { sky: 0x7fb2d9, fog: [90, 320], ground: 0x3f7a34, sun: 0xe8f4d8, sunI: 2.0, hemiI: 0.8 }, points: [[0, 125], [35, 105], [70, 118], [95, 85], [70, 60], [100, 35], [75, 5], [95, -30], [60, -55], [80, -90], [35, -105], [45, -125], [-5, -110], [-35, -125], [-70, -95], [-45, -70], [-80, -45], [-55, -10], [-85, 20], [-60, 55], [-80, 95], [-35, 115]] },
  { id: 'harbor', name: 'Harbor GP', palette: { sky: 0x35406e, fog: [80, 300], ground: 0x4a6b4f, sun: 0xffb37a, sunI: 1.5, hemiI: 0.65 }, points: [[0, 125], [70, 125], [115, 90], [115, 30], [70, 0], [115, -30], [115, -90], [60, -120], [0, -95], [-60, -120], [-115, -90], [-115, -30], [-70, 0], [-115, 30], [-115, 90], [-70, 125]] },
  { id: 'ice', name: 'Glacier GP', grip: 0.62, apron: 0xcfe0ea, road: 0x39434e, palette: { sky: 0xbfe0f2, fog: [70, 260], ground: 0xe8f1f5, sun: 0xeaf4ff, sunI: 1.7, hemiI: 0.85 }, points: [[0, 120], [70, 100], [115, 45], [95, -25], [110, -85], [40, -115], [-30, -100], [-85, -115], [-115, -60], [-80, -5], [-115, 55], [-70, 105], [-25, 118]] },
  { id: 'city', name: 'City GP', apron: 0x565d68, road: 0x2f333b, palette: { sky: 0x2e3a5c, fog: [70, 260], ground: 0x3a3f4a, sun: 0xffc98a, sunI: 1.3, hemiI: 0.55 }, points: [[0, 125], [80, 125], [120, 80], [120, 20], [80, -20], [120, -70], [70, -120], [0, -95], [-70, -120], [-120, -70], [-80, -20], [-120, 20], [-120, 80], [-80, 125]] },
];
