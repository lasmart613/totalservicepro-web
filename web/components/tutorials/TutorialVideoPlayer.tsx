import type { TutorialVideo } from '@/lib/tutorials';
import { isSafeTutorialMediaUrl } from '@/lib/tutorials';

const FALLBACK_POSTER = '/landing/schedule.webp';

export function TutorialVideoPlayer({
  video,
  title,
  chapterHrefs = [],
}: {
  video: TutorialVideo;
  title: string;
  chapterHrefs?: string[];
}) {
  const poster =
    video.poster && isSafeTutorialMediaUrl(video.poster) ? video.poster : FALLBACK_POSTER;
  const src = video.src && isSafeTutorialMediaUrl(video.src) ? video.src : null;
  const captions =
    video.captionsSrc && isSafeTutorialMediaUrl(video.captionsSrc) ? video.captionsSrc : null;

  return (
    <section className="tut-video" aria-labelledby="tut-video-heading">
      <h2 id="tut-video-heading">Video walkthrough</h2>
      <div className="tut-video-frame">
        {src ? (
          <video
            controls
            playsInline
            preload="metadata"
            poster={poster}
            aria-label={`${title} walkthrough`}
          >
            <source src={src} type={src.endsWith('.webm') ? 'video/webm' : 'video/mp4'} />
            {captions ? (
              <track kind="captions" src={captions} srcLang="en" label="English" default />
            ) : null}
          </video>
        ) : (
          <div className="tut-video-slot" role="img" aria-label={`${title} walkthrough video coming soon`}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={poster} alt="" />
            <div className="tut-video-slot-overlay">
              <span className="tut-play" aria-hidden="true">
                ▶
              </span>
              <span className="tut-duration">{video.durationLabel}</span>
              <p>Walkthrough video coming soon — drop MP4 + WebVTT into `tutorial-media`</p>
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
