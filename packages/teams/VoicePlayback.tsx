import { useLayoutEffect, useRef, type AudioHTMLAttributes, type RefObject } from 'react';
import { browserAudio } from './audio-interaction.js';

/** Browser-native controls can start playback without a React button click. */
export function VoicePlayback({ element, ...props }: AudioHTMLAttributes<HTMLAudioElement> & {
  element?: RefObject<HTMLAudioElement>;
}) {
  const local = useRef<HTMLAudioElement>(null);
  const ref = element ?? local;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let release: (() => void) | undefined;
    const stop = () => { release?.(); release = undefined; };
    const interrupt = () => { node.pause(); stop(); };
    const play = () => {
      if (node.paused) return;
      if (document.hidden) { interrupt(); return; }
      release ??= browserAudio.playPreview(interrupt);
      if (!release) node.pause();
    };
    const pause = () => { if (node.paused) stop(); };
    const hide = () => { if (document.hidden) interrupt(); };
    node.addEventListener('play', play);
    node.addEventListener('pause', pause);
    node.addEventListener('ended', stop);
    node.addEventListener('error', stop);
    document.addEventListener('visibilitychange', hide);
    return () => {
      node.removeEventListener('play', play);
      node.removeEventListener('pause', pause);
      node.removeEventListener('ended', stop);
      node.removeEventListener('error', stop);
      document.removeEventListener('visibilitychange', hide);
      node.pause();
      stop();
    };
  }, [ref, props.src]);
  return <audio ref={ref} {...props} />;
}
