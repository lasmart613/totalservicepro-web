import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { TutorialScreenshotFrame } from '@/components/tutorials/TutorialScreenshotFrame';
import { TutorialVideoPlayer } from '@/components/tutorials/TutorialVideoPlayer';
import {
  TUTORIAL_AUDIENCE_LABELS,
  getTutorial,
  publishedTutorials,
  tutorialCanonicalUrl,
  tutorialPath,
} from '@/lib/tutorials';

export const dynamic = 'force-static';
export const revalidate = 86400;
export const dynamicParams = true;

export function generateStaticParams() {
  return publishedTutorials().map((item) => ({ slug: item.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await Promise.resolve(params);
  const tutorial = getTutorial(slug);
  if (!tutorial) {
    return { robots: { index: false, follow: false }, title: 'Tutorials' };
  }
  const path = tutorialPath(tutorial.slug);
  const title = `${tutorial.title} · RepairPlanet Tutorials`;
  const canonical = tutorialCanonicalUrl(path);
  return {
    title: { absolute: title },
    description: tutorial.summary,
    alternates: { canonical },
    robots:
      tutorial.status === 'published'
        ? { index: true, follow: true }
        : { index: false, follow: true },
    openGraph: {
      type: 'article',
      siteName: 'RepairPlanet',
      title,
      description: tutorial.summary,
      url: canonical,
    },
  };
}

export default async function TutorialSlugPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await Promise.resolve(params);
  const tutorial = getTutorial(slug);
  if (!tutorial) notFound();

  if (tutorial.status !== 'published') {
    return (
      <article className="tutorial-article">
        <p className="content-crumbs">
          <Link href="/tutorials">Tutorials</Link>
          {' / '}
          {tutorial.title}
        </p>
        <p className="tut-badge">Coming soon</p>
        <h1>{tutorial.title}</h1>
        <p className="tutorial-lead">{tutorial.summary}</p>
        <ul className="tut-tags">
          {tutorial.audiences.map((id) => (
            <li key={id}>{TUTORIAL_AUDIENCE_LABELS[id]}</li>
          ))}
        </ul>
        <div className="tut-coming">
          <p>This walkthrough is still in production. You can open the live feature now.</p>
          <div className="tut-featured-actions">
            <Link href={tutorial.appPath} className="lp-btn lp-btn-primary">
              {tutorial.appCtaLabel}
            </Link>
            <Link href="/tutorials" className="lp-btn lp-btn-outline">
              Back to tutorials
            </Link>
          </div>
        </div>
      </article>
    );
  }

  const steps = tutorial.steps ?? [];
  const chapterHrefs = [
    '#open-service-schedule',
    '#read-calendar-views',
    '#create-service-call',
    '#open-ticket',
    '#check-in-and-report',
  ];

  return (
    <article className="tutorial-article">
      <p className="content-crumbs">
        <Link href="/tutorials">Tutorials</Link>
        {' / '}
        {tutorial.title}
      </p>
      <h1>{tutorial.title}</h1>
      <ul className="tut-tags">
        {tutorial.audiences.map((id) => (
          <li key={id}>{TUTORIAL_AUDIENCE_LABELS[id]}</li>
        ))}
      </ul>
      <p className="tut-meta">
        {tutorial.readMinutes} min read · {tutorial.watchLabel}
      </p>
      <p className="tutorial-lead">{tutorial.summary}</p>
      <p className="tut-featured-actions">
        <Link href={tutorial.appPath} className="lp-btn lp-btn-primary">
          {tutorial.appCtaLabel}
        </Link>
      </p>

      <div className="tutorial-layout">
        <div>
          {tutorial.video ? (
            <TutorialVideoPlayer
              video={tutorial.video}
              title={tutorial.title}
              chapterHrefs={chapterHrefs}
            />
          ) : null}

          {steps.map((step, index) => (
            <section key={step.id} id={step.id} className="tut-step">
              <h2>
                {index + 1}. {step.title}
              </h2>
              <p>{step.summary}</p>
              <ul>
                {step.bullets.map((bullet) => (
                  <li key={bullet}>{bullet}</li>
                ))}
              </ul>
              {step.tip ? <p className="tut-tip">{step.tip}</p> : null}
              {step.screenshot ? <TutorialScreenshotFrame shot={step.screenshot} /> : null}
            </section>
          ))}

          <div className="tut-cta-bar">
            <Link href={tutorial.appPath} className="lp-btn lp-btn-primary">
              {tutorial.appCtaLabel}
            </Link>
            <Link href="/tutorials" className="lp-btn lp-btn-outline">
              All tutorials
            </Link>
          </div>
        </div>

        <nav className="tut-toc" aria-label="On this page">
          <h2>On this page</h2>
          <ol>
            {tutorial.video ? (
              <li>
                <a href="#tut-video-heading">Video walkthrough</a>
              </li>
            ) : null}
            {steps.map((step) => (
              <li key={step.id}>
                <a href={`#${step.id}`}>{step.title}</a>
              </li>
            ))}
          </ol>
        </nav>
      </div>
    </article>
  );
}
