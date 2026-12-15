import React from 'react';
import { Composition } from 'remotion';
import { PromoVideo } from './PromoVideo';
import { FPS, TOTAL_FRAMES } from './timings';

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="PromoVideo"
      component={PromoVideo}
      durationInFrames={TOTAL_FRAMES}
      fps={FPS}
      width={1080}
      height={1920}
    />
  );
};
