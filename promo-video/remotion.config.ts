import { Config } from '@remotion/cli/config';

// H.264 MP4 + AAC audio output, PNG stills for QA frames.
Config.setVideoImageFormat('png');
Config.setOverwriteOutput(true);
