'use client';

import { useState } from 'react';
import type { TutorialScreenshot } from '@/lib/tutorials';
import { isSafeTutorialMediaUrl } from '@/lib/tutorials';

export function TutorialScreenshotFrame({ shot }: { shot: TutorialScreenshot }) {
  const wired = shot.src && isSafeTutorialMediaUrl(shot.src) ? shot.src : null;
  const [failed, setFailed] = useState(false);
  const src = wired && !failed ? wired : null;

  return (
    <figure className="tut-shot">
      <div className="tut-shot-frame">
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt={shot.alt} onError={() => setFailed(true)} />
        ) : (
          <div className="tut-shot-placeholder" role="img" aria-label={shot.alt}>
            <span>Screenshot slot</span>
            <code>{shot.slotFilename}</code>
            <p>{shot.alt}</p>
          </div>
        )}
      </div>
      <figcaption>{shot.caption}</figcaption>
    </figure>
  );
}
