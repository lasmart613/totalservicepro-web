'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  TUTORIALS,
  TUTORIAL_AUDIENCE_IDS,
  TUTORIAL_AUDIENCE_LABELS,
  filterTutorials,
  tutorialPath,
  type Tutorial,
  type TutorialAudienceId,
} from '@/lib/tutorials';

const FILTERS: Array<{ id: TutorialAudienceId | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  ...TUTORIAL_AUDIENCE_IDS.map((id) => ({ id, label: TUTORIAL_AUDIENCE_LABELS[id] })),
];

function AudienceTags({ tutorial }: { tutorial: Tutorial }) {
  return (
    <ul className="tut-tags">
      {tutorial.audiences.map((id) => (
        <li key={id}>{TUTORIAL_AUDIENCE_LABELS[id]}</li>
      ))}
    </ul>
  );
}

export function TutorialsHubClient() {
  const [audience, setAudience] = useState<TutorialAudienceId | 'all'>('all');
  const [query, setQuery] = useState('');

  const visible = useMemo(
    () => filterTutorials({ audience, query, tutorials: TUTORIALS }),
    [audience, query],
  );
  const featured = visible.find((item) => item.status === 'published') ?? null;
  const planned = visible.filter((item) => item.status !== 'published');

  return (
    <div className="tutorials-page">
      <header className="tut-hero">
        <p className="tut-kicker">RepairPlanet · Total Service Pro</p>
        <h1>RepairPlanet & Total Service Pro Tutorials</h1>
        <p>
          Short walkthroughs for the signed-in app. Start with the live Service Schedule & Tickets
          guide, then open the matching screen in Total Service Pro.
        </p>
      </header>

      <div className="tut-toolbar">
        <div className="tut-pills" role="tablist" aria-label="Audience">
          {FILTERS.map((filter) => {
            const active = audience === filter.id;
            return (
              <button
                key={filter.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={active ? 'is-active' : undefined}
                onClick={() => setAudience(filter.id)}
              >
                {filter.label}
              </button>
            );
          })}
        </div>
        <label className="tut-search">
          <span>Filter tutorials</span>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by title, feature, or audience"
          />
        </label>
      </div>

      {featured ? (
        <article className="tut-featured">
          <p className="tut-badge is-live">Live guide</p>
          <h2>
            <Link href={tutorialPath(featured.slug)}>{featured.title}</Link>
          </h2>
          <p>{featured.summary}</p>
          <AudienceTags tutorial={featured} />
          <p className="tut-meta">
            {featured.readMinutes} min read · {featured.watchLabel}
          </p>
          <div className="tut-featured-actions">
            <Link href={tutorialPath(featured.slug)} className="lp-btn lp-btn-primary">
              Read the guide
            </Link>
            <Link href={featured.appPath} className="lp-btn lp-btn-outline">
              {featured.appCtaLabel}
            </Link>
          </div>
        </article>
      ) : null}

      {planned.length > 0 ? (
        <section aria-labelledby="tut-planned-heading">
          <h2 id="tut-planned-heading">More tutorials</h2>
          <ul className="tut-grid">
            {planned.map((item) => (
              <li key={item.slug}>
                <article className="tut-card">
                  <p className="tut-badge">Coming soon</p>
                  <h3>
                    <Link href={tutorialPath(item.slug)}>{item.title}</Link>
                  </h3>
                  <p>{item.summary}</p>
                  <AudienceTags tutorial={item} />
                  <Link href={item.appPath} className="tut-app-link">
                    {item.appCtaLabel}
                  </Link>
                </article>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {visible.length === 0 ? (
        <p className="tut-empty">No tutorials match that audience or keyword.</p>
      ) : null}
    </div>
  );
}
