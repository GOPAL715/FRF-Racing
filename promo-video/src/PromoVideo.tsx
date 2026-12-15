import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Easing,
  Img,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { SceneTiming, sceneById } from './timings';
import gameplayImg from '../../store-assets/screenshots/gameplay-landscape.png';
import menuLandscapeImg from '../../store-assets/screenshots/phone-menu-landscape.png';
import menuPortraitImg from '../../store-assets/screenshots/phone-menu-portrait.png';
import garageImg from '../../store-assets/screenshots/garage-portrait.png';
import editorImg from '../../store-assets/screenshots/editor-portrait.png';
import iconImg from '../../assets/icon.png';

const ORANGE = '#ff8c1a';
const GOLD = '#ffd23f';
const INK = '#0b1020';
const FONT = "'Arial Black', Arial, sans-serif";
const BODY_FONT = "Arial, Helvetica, sans-serif";

/** Full-bleed screenshot with a slow Ken Burns push/pan inside the 1080x1920 frame.
 *  useCurrentFrame() is sequence-relative inside a <Sequence>. */
const KenBurns: React.FC<{ src: string; duration: number; dim?: number; pan?: number }> = ({
  src,
  duration,
  dim = 1,
  pan = 1,
}) => {
  const frame = useCurrentFrame();
  const progress = interpolate(frame, [0, duration], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.out(Easing.ease),
  });
  const scale = 1.02 + progress * 0.12;
  const tx = (progress - 0.5) * 56 * pan;
  const ty = (0.5 - progress) * 40;
  return (
    <AbsoluteFill style={{ overflow: 'hidden', backgroundColor: INK }}>
      <Img
        src={src}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          transform: `scale(${scale}) translate(${tx}px, ${ty}px)`,
          filter: `brightness(${dim})`,
        }}
      />
      <AbsoluteFill
        style={{
          background:
            'linear-gradient(180deg, rgba(11,16,32,0.55) 0%, rgba(11,16,32,0.05) 30%, rgba(11,16,32,0.05) 62%, rgba(11,16,32,0.82) 100%)',
        }}
      />
    </AbsoluteFill>
  );
};

/** Bottom safe-zone subtitle pill; phrase halves swap mid-scene with a quick fade. */
const Subtitle: React.FC<{ scene: SceneTiming }> = ({ scene }) => {
  const frame = useCurrentFrame();
  const local = frame; // sequence-relative
  const mid = Math.floor(scene.duration * 0.55);
  const fadeOut = interpolate(local, [mid - 6, mid], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const fadeIn = interpolate(local, [mid, mid + 6], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const opacity = local < mid ? fadeOut : fadeIn;
  const rise = spring({ frame: local, fps: 30, config: { damping: 200 } });
  return (
    <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 190, pointerEvents: 'none' }}>
      <div
        style={{
          backgroundColor: 'rgba(5,8,20,0.72)',
          border: '1px solid rgba(255,255,255,0.22)',
          borderRadius: 999,
          padding: '16px 34px',
          maxWidth: 920,
          textAlign: 'center',
          opacity,
          transform: `translateY(${(1 - rise) * 24}px)`,
        }}
      >
        <span style={{ fontFamily: BODY_FONT, fontSize: 40, fontWeight: 700, color: '#ffffff', lineHeight: 1.25 }}>
          {local < mid ? scene.subtitleA : scene.subtitleB}
        </span>
      </div>
    </AbsoluteFill>
  );
};

const CheckerStrip: React.FC<{ height?: number }> = ({ height = 26 }) => {
  const frame = useCurrentFrame();
  return (
    <div
      style={{
        height,
        backgroundImage: 'repeating-conic-gradient(#ffffff 0% 25%, #16100a 0% 50%)',
        backgroundSize: '26px 26px',
        backgroundPositionX: (frame * 2) % 26,
        opacity: 0.9,
      }}
    />
  );
};

const Chip: React.FC<{ label: string; delay: number; accent?: boolean }> = ({ label, delay, accent }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: frame - delay, fps, config: { damping: 18, stiffness: 120 } });
  return (
    <div
      style={{
        transform: `scale(${0.6 + s * 0.4})`,
        opacity: interpolate(s, [0, 1], [0, 1]),
        backgroundColor: accent ? ORANGE : 'rgba(255,255,255,0.14)',
        border: accent ? 'none' : '2px solid rgba(255,255,255,0.35)',
        color: accent ? '#14100a' : '#ffffff',
        fontFamily: BODY_FONT,
        fontWeight: 800,
        fontSize: 38,
        padding: '14px 30px',
        borderRadius: 999,
      }}
    >
      {label}
    </div>
  );
};

const FeatureCard: React.FC<{
  delay: number;
  emoji: string;
  title: string;
  chips: string[];
  accentChip?: string;
}> = ({ delay, emoji, title, chips, accentChip }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: frame - delay, fps, config: { damping: 22, stiffness: 90 } });
  return (
    <div
      style={{
        transform: `translateY(${(1 - s) * 90}px)`,
        opacity: interpolate(s, [0, 1], [0, 1]),
        backgroundColor: 'rgba(8,12,28,0.85)',
        border: '1px solid rgba(255,255,255,0.18)',
        borderRadius: 28,
        padding: '42px 44px',
        margin: '0 72px',
        textAlign: 'center',
      }}
    >
      <div style={{ fontSize: 92, lineHeight: 1 }}>{emoji}</div>
      <div
        style={{
          fontFamily: FONT,
          fontStyle: 'italic',
          fontSize: 58,
          color: '#ffffff',
          lineHeight: 1.12,
          marginTop: 18,
          marginBottom: 30,
        }}
      >
        {title}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, justifyContent: 'center' }}>
        {chips.map((c, i) => (
          <Chip key={c} label={c} delay={delay + 10 + i * 7} accent={c === accentChip} />
        ))}
      </div>
    </div>
  );
};

const SceneShell: React.FC<{ scene: SceneTiming; children: React.ReactNode }> = ({ scene, children }) => (
  <>
    {children}
    <Subtitle scene={scene} />
  </>
);

const HookScene: React.FC = () => {
  const scene = sceneById('hook');
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame, fps, config: { damping: 16, stiffness: 110 } });
  const barW = interpolate(frame, [14, 34], [0, 760], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.out(Easing.ease) });
  return (
    <SceneShell scene={scene}>
      <KenBurns src={gameplayImg} duration={scene.duration} dim={0.92} />
      <AbsoluteFill style={{ justifyContent: 'flex-start', alignItems: 'center', paddingTop: 300 }}>
        <div
          style={{
            transform: `scale(${0.7 + s * 0.3}) rotate(-2deg)`,
            opacity: interpolate(s, [0, 1], [0, 1]),
            fontFamily: FONT,
            fontStyle: 'italic',
            fontSize: 168,
            lineHeight: 1,
            letterSpacing: 1,
            textShadow: '0 10px 0 rgba(0,0,0,0.45)',
          }}
        >
          <span style={{ color: '#ffffff' }}>FRF </span>
          <span style={{ color: ORANGE }}>RACE</span>
        </div>
        <div style={{ width: barW, height: 18, backgroundColor: GOLD, borderRadius: 9, marginTop: 26 }} />
        <div
          style={{
            marginTop: 30,
            fontFamily: BODY_FONT,
            fontWeight: 700,
            fontSize: 44,
            color: '#dbe4ff',
            textAlign: 'center',
            padding: '0 90px',
            lineHeight: 1.3,
          }}
        >
          Same car. Same track.
          <br />
          <span style={{ color: GOLD }}>Skill decides everything.</span>
        </div>
      </AbsoluteFill>
    </SceneShell>
  );
};

const ProblemScene: React.FC = () => {
  const scene = sceneById('problem');
  const frame = useCurrentFrame(); // sequence-relative
  const { fps } = useVideoConfig();
  const local = frame;
  const s1 = spring({ frame: local - 8, fps, config: { damping: 20, stiffness: 120 } });
  const s2 = spring({ frame: local - 34, fps, config: { damping: 18, stiffness: 120 } });
  const strikeW = interpolate(local, [30, 52], [0, 100], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: Easing.out(Easing.ease) });
  return (
    <SceneShell scene={scene}>
      <KenBurns src={menuLandscapeImg} duration={scene.duration} dim={0.42} pan={-1} />
      <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: '0 70px' }}>
        <div style={{ transform: `scale(${0.7 + s1 * 0.3})`, opacity: interpolate(s1, [0, 1], [0, 1]), textAlign: 'center' }}>
          <div style={{ position: 'relative', display: 'inline-block' }}>
            <span style={{ fontFamily: FONT, fontStyle: 'italic', fontSize: 104, color: '#ffffff', lineHeight: 1.05 }}>
              PAY-TO-WIN?
            </span>
            <div
              style={{
                position: 'absolute',
                left: '-4%',
                top: '52%',
                height: 14,
                width: `${strikeW}%`,
                backgroundColor: '#ff4040',
                borderRadius: 7,
                transform: 'rotate(-3deg)',
              }}
            />
          </div>
        </div>
        <div
          style={{
            transform: `translateY(${(1 - s2) * 50}px)`,
            opacity: interpolate(s2, [0, 1], [0, 1]),
            marginTop: 26,
            fontFamily: FONT,
            fontStyle: 'italic',
            fontSize: 104,
            color: GOLD,
            lineHeight: 1.05,
            textShadow: '0 8px 0 rgba(0,0,0,0.45)',
          }}
        >
          NOT HERE.
        </div>
      </AbsoluteFill>
    </SceneShell>
  );
};

const CardScene: React.FC<{
  sceneId: string;
  src: string;
  dim?: number;
  pan?: number;
  emoji: string;
  title: string;
  chips: string[];
  accentChip?: string;
}> = ({ sceneId, src, dim = 0.85, pan = 1, emoji, title, chips, accentChip }) => {
  const scene = sceneById(sceneId);
  return (
    <SceneShell scene={scene}>
      <KenBurns src={src} duration={scene.duration} dim={dim} pan={pan} />
      <AbsoluteFill style={{ justifyContent: 'center' }}>
        <FeatureCard delay={10} emoji={emoji} title={title} chips={chips} accentChip={accentChip} />
      </AbsoluteFill>
    </SceneShell>
  );
};

const OnlineSocialScene: React.FC = () => {
  const scene = sceneById('onlineSocial');
  const frame = useCurrentFrame(); // sequence-relative
  const swapAt = Math.floor(scene.duration * 0.52);
  return (
    <SceneShell scene={scene}>
      <KenBurns src={menuPortraitImg} duration={scene.duration} dim={0.8} />
      <AbsoluteFill style={{ justifyContent: 'center' }}>
        {frame < swapAt ? (
          <FeatureCard
            delay={10}
            emoji="👥"
            title="RACE FRIENDS ONLINE"
            chips={['Free Account', 'Private Rooms', 'Party Codes']}
            accentChip="Private Rooms"
          />
        ) : (
          <FeatureCard
            delay={swapAt}
            emoji="🏆"
            title="CLIMB TOGETHER"
            chips={['Clubs', 'Live Leaderboards', 'Daily Challenge']}
            accentChip="Live Leaderboards"
          />
        )}
      </AbsoluteFill>
    </SceneShell>
  );
};

const FairScene: React.FC = () => {
  const scene = sceneById('fair');
  const frame = useCurrentFrame(); // sequence-relative
  const { fps } = useVideoConfig();
  const s = spring({ frame: frame - 6, fps, config: { damping: 15, stiffness: 100 } });
  return (
    <SceneShell scene={scene}>
      <KenBurns src={menuPortraitImg} duration={scene.duration} dim={0.35} pan={-1} />
      <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: '0 64px' }}>
        <Img
          src={iconImg}
          style={{
            width: 420,
            height: 420,
            borderRadius: 72,
            transform: `scale(${0.6 + s * 0.4})`,
            opacity: interpolate(s, [0, 1], [0, 1]),
          }}
        />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, justifyContent: 'center', marginTop: 56 }}>
          <Chip label="🚫 NO ADS" delay={22} />
          <Chip label="⚖️ NO PAY-TO-WIN" delay={32} />
          <Chip label="🏎️ IDENTICAL CARS" delay={42} accent />
        </div>
      </AbsoluteFill>
    </SceneShell>
  );
};

const CtaScene: React.FC = () => {
  const scene = sceneById('cta');
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame, fps, config: { damping: 16, stiffness: 110 } });
  const pulse = 1 + Math.sin((frame / fps) * Math.PI * 2 * 1.4) * 0.03;
  return (
    <SceneShell scene={scene}>
      <AbsoluteFill style={{ backgroundColor: INK, justifyContent: 'center', alignItems: 'center' }}>
        <div style={{ position: 'absolute', top: 0, left: 0, right: 0 }}>
          <CheckerStrip />
        </div>
        <Img
          src={iconImg}
          style={{
            width: 360,
            height: 360,
            borderRadius: 64,
            transform: `scale(${(0.6 + s * 0.4) * pulse})`,
          }}
        />
        <div
          style={{
            marginTop: 44,
            fontFamily: FONT,
            fontStyle: 'italic',
            fontSize: 120,
            lineHeight: 1,
            textShadow: '0 8px 0 rgba(0,0,0,0.45)',
          }}
        >
          <span style={{ color: '#ffffff' }}>FRF </span>
          <span style={{ color: ORANGE }}>RACE</span>
        </div>
        <div
          style={{
            marginTop: 54,
            backgroundColor: ORANGE,
            color: '#14100a',
            fontFamily: BODY_FONT,
            fontWeight: 900,
            fontSize: 52,
            padding: '24px 64px',
            borderRadius: 999,
            letterSpacing: 2,
            transform: `scale(${pulse})`,
          }}
        >
          ▶ PLAY FREE
        </div>
        <div
          style={{
            marginTop: 34,
            fontFamily: BODY_FONT,
            fontWeight: 700,
            fontSize: 46,
            color: GOLD,
            letterSpacing: 1,
          }}
        >
          frf-race.vercel.app
        </div>
        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0 }}>
          <CheckerStrip />
        </div>
      </AbsoluteFill>
    </SceneShell>
  );
};

export const PromoVideo: React.FC = () => {
  const seq = (id: string, node: React.ReactNode) => (
    <Sequence key={id} from={sceneById(id).from} durationInFrames={sceneById(id).duration}>
      {node}
    </Sequence>
  );
  return (
    <AbsoluteFill style={{ backgroundColor: INK }}>
      <Audio src={staticFile('voiceover.mp3')} />
      {seq('hook', <HookScene />)}
      {seq('problem', <ProblemScene />)}
      {seq('tracks', <CardScene sceneId="tracks" src={gameplayImg} emoji="🏎️" title="SIX CIRCUITS" chips={['Coast Circuit', 'Canyon GP', 'Forest Ring', 'Harbor GP', 'Glacier GP', 'City GP']} accentChip="City GP" />)}
      {seq('modes', <CardScene sceneId="modes" src={gameplayImg} dim={0.85} pan={-1} emoji="🎮" title="EIGHT MODES" chips={['Circuit', 'Sprint', 'Stunt Show', 'Survival', 'Elimination', 'Drift King', 'Pursuit', 'Time Trial']} accentChip="Time Trial" />)}
      {seq('solo', <CardScene sceneId="solo" src={menuPortraitImg} dim={0.8} emoji="🤖" title="SOLO VS BOTS" chips={['5 Ruthless Bots', 'Time Trial Ghost', 'Beat Your Best']} accentChip="5 Ruthless Bots" />)}
      {seq('onlineSocial', <OnlineSocialScene />)}
      {seq('career', <CardScene sceneId="career" src={garageImg} dim={0.55} emoji="🔧" title="LEVEL UP YOUR GARAGE" chips={['XP Ranks', 'Achievements', '2nd Car Body', 'Colours + Decals']} accentChip="2nd Car Body" />)}
      {seq('world', <CardScene sceneId="world" src={editorImg} dim={0.5} pan={-1} emoji="🌦️" title="CREATE. DRIVE. ANYWHERE." chips={['Track Builder', 'Rain · Dusk · Night', '5 Cameras', 'Driver View', 'Touch / Keyboard / Gamepad']} accentChip="Track Builder" />)}
      {seq('fair', <FairScene />)}
      <Sequence from={sceneById('cta').from} durationInFrames={sceneById('cta').duration + 24}>
        <CtaScene />
      </Sequence>
    </AbsoluteFill>
  );
};
