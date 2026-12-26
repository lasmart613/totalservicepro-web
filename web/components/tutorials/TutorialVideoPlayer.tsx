'use client';

import { useEffect, useState } from 'react';
import type { TutorialVideo } from '@/lib/tutorials';
import { isSafeTutorialMediaUrl } from '@/lib/tutorials';

const FALLBACK_POSTER = '/landing/schedule.webp';

async function mediaExists(url: string): Promise<boolean> {
  try {
    const head = await fetch(url, { method: 'HEAD' });
    if (head.ok) return true;
    if (head.status === 405 || head.status === 403) {
      const get = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' } });
      return get.ok || get.status === 206;
    }
    return false;
  } catch {
    return false;
  }
}

export function TutorialVideoPlayer({
  video,
  title,
  chapterHrefs = [],
}: {
  video: TutorialVideo;
  title: string;
  chapterHrefs?: string[];
}) {
  const fallbackPoster =
    video.poster && isSafeTutorialMediaUrl(video.poster) ? video.poster : FALLBACK_POSTER;
  const intendedSrc =
    (video.src && isSafeTutorialMediaUrl(video.src) && video.src) ||
    (video.media?.video && isSafeTutorialMediaUrl(video.media.video) ? video.media.video : null);
  const intendedCaptions =
    (video.captionsSrc && isSafeTutorialMediaUrl(video.captionsSrc) && video.captionsSrc) ||
    (video.media?.captions && isSafeTutorialMediaUrl(video.media.captions) ? video.media.captions : null);
  const intendedPoster =
    video.media?.poster && isSafeTutorialMediaUrl(video.media.poster) ? video.media.poster : null;

  const [liveSrc, setLiveSrc] = useState<string | null>(video.src && isSafeTutorialMediaUrl(video.src) ? video.src : null);
  const [liveCaptions, setLiveCaptions] = useState<string | null>(
    video.captionsSrc && isSafeTutorialMediaUrl(video.captionsSrc) ? video.captionsSrc : null,
  );
  const [poster, setPoster] = useState(fallbackPoster);

  useEffect(() => {
    let cancelled = false;
    async function probe() {
      if (video.src && isSafeTutorialMediaUrl(video.src)) {
        if (!cancelled) setLiveSrc(video.src);
        return;
      }
      if (!intendedSrc) return;
      const ready = await mediaExists(intendedSrc);
      if (cancelled || !ready) return;
      setLiveSrc(intendedSrc);
      if (intendedCaptions && (await mediaExists(intendedCaptions)) && !cancelled) {
        setLiveCaptions(intendedCaptions);
      }
      if (intendedPoster && (await mediaExists(intendedPoster)) && !cancelled) {
        setPoster(intendedPoster);
      }
    }
    void probe();
    return () => {
      cancelled = true;
    };
  }, [video.src, intendedSrc, intendedCaptions, intendedPoster]);

  return (
    <section className="tut-video" aria-labelledby="tut-video-heading">
      <h2 id="tut-video-heading">Video walkthrough</h2>
      <div className="tut-video-frame">
        {liveSrc ? (
          <video
            controls
            playsInline
            preload="metadata"
            poster={poster}
            aria-label={`${title} walkthrough`}
          >
            <source src={liveSrc} type={liveSrc.endsWith('.webm') ? 'video/webm' : 'video/mp4'} />
            {liveCaptions ? (
              <track kind="captions" src={liveCaptions} srcLang="en" label="English" default />
            ) : null}
          </video>
        ) : (
          <div className="tut-video-slot" role="img" aria-label={`${title} walkthrough video coming soon`}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={fallbackPoster} alt="" />
            <div className="tut-video-slot-overlay">
              <span className="tut-play" aria-hidden="true">
                ▶
              </span>
              <span className="tut-duration">{video.durationLabel}</span>
              <p>Walkthrough video coming soon — drop walkthrough.mp4 + captions.vtt into tutorial-media</p>
            </div>
          </div>
        )}
      </div>
      {video.chapters.length > 0 ? (
        <ol className="tut-chapters">
          {video.chapters.map((chapter, index) => {
            const href = chapterHrefs[index];
            const body = (
              <>
                <span>{chapter.time}</span>
                <strong>{chapter.title}</strong>
              </>
            );
            return (
              <li key={`${chapter.time}-${chapter.title}`}>
                {href ? <a href={href}>{body}</a> : body}
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
