import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from './Cover';
import { clock, type Film } from './film';

const TIME_MILLIS = 3_000;

/** The moving picture. It goes under the still, which hides it until there is something to see. */
export function Stage({ film }: { film: Film }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    void film.start(video.current!);
    const look = () => { if (document.hidden) film.video?.pause(); };
    document.addEventListener('visibilitychange', look);
    return () => { document.removeEventListener('visibilitychange', look); film.release(); };
  }, [film]);
  return <video ref={video} playsInline />;
}

/** Why nothing is moving yet, or why it won't; and the time, while a video is paused or was just skipped through. */
export function StageNotes({ film, timed }: { film: Film; timed: boolean }) {
  const { failure, downloaded, waiting, showing, playing, touched } = useSyncExternalStore(film.subscribe, () => film.state);
  const [recent, setRecent] = useState(false);
  useEffect(() => {
    if (!touched) return;
    setRecent(true);
    const timer = setTimeout(() => setRecent(false), TIME_MILLIS);
    return () => clearTimeout(timer);
  }, [touched]);
  if (failure) return <p className="note">{failure}</p>;
  return (
    <>
      {downloaded !== null ? <p className="note">Downloading… {Math.floor(downloaded * 100)}%</p> : waiting && <div className="spinner corner" />}
      {timed && showing && (recent || !playing) && <Time film={film} playing={playing} />}
    </>
  );
}

function Time({ film: { video }, playing }: { film: Film; playing: boolean }) {
  const [, tick] = useState(0);
  useEffect(() => { const timer = setInterval(() => tick((n) => n + 1), 200); return () => clearInterval(timer); }, []);
  if (!video) return null;
  return (
    <div className="time">
      <Icon name={playing ? 'play' : 'pause'} />
      <span>{clock(video.currentTime)}</span>
      <div className="bar"><div style={{ width: `${video.duration ? 100 * video.currentTime / video.duration : 0}%` }} /></div>
      <span>{clock(video.duration)}</span>
    </div>
  );
}
